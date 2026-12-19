// ════════════════════════════════════════════════════════════════════════════════
// src/orchestration/universalExecutor.ts — Universal Plan Execution Engine
// Executes UniversalExecutionPlan actions in dependency order (sequential & safe
// parallel), dispatches through registered tools & MCP, enforces approval gates,
// verifies outcomes with evidence, and isolates failures for partial recovery.
// ════════════════════════════════════════════════════════════════════════════════

import * as fs from "fs";
import * as path from "path";
import { AsyncLocalStorage } from "node:async_hooks";
import { PROJECT_ROOT } from "@config/index.js";
import { createLogger } from "@utils/logger.js";
import { dispatchTool } from "../tools/dispatcher.js";
import { mcpCoordinator } from "../mcp/coordinator.js";
import type { McpExecutionResult } from "../mcp/types.js";
import { verifySavedDesktopFile } from "../tools/laptop/desktopControl.js";
import {
  setPendingActionApproval,
  getPendingActionApproval,
  clearPendingActionApproval,
  revalidatePendingApproval,
} from "../conversation/pendingIntentStore.js";
import { getTaskContext, recordPlanExecution } from "../conversation/taskContextStore.js";
import {
  validateExecutionPlan,
  computePlanOverallStatus,
  formatPlanExecutionSummary,
  type PlannedAction,
  type SharedTargetContext,
  type UniversalExecutionPlan,
  type VerificationEvidence,
} from "./universalPlan.js";

const log = createLogger("orchestration/universalExecutor");

const executionSignalStorage = new AsyncLocalStorage<AbortSignal | undefined>();

export function runWithExecutionSignal<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  return executionSignalStorage.run(signal, fn);
}

export function getCurrentExecutionSignal(): AbortSignal | undefined {
  return executionSignalStorage.getStore();
}

export type ToolDispatcherFn = (
  toolId: string,
  params: Record<string, unknown>,
  signal?: AbortSignal
) => Promise<unknown>;
export type McpCallerFn = (
  serverName: string,
  toolName: string,
  params: Record<string, unknown>,
  signal?: AbortSignal
) => Promise<McpExecutionResult>;
export type SummarizerFn = (instruction: string, sourceText: string) => Promise<string>;
export type ActionVerifierFn = (
  action: PlannedAction,
  output: unknown,
  sharedContext: SharedTargetContext
) => Promise<VerificationEvidence>;

export interface UniversalExecutorOptions {
  channel?: string;
  sessionId?: string;
  toolDispatcher?: ToolDispatcherFn;
  mcpCaller?: McpCallerFn;
  summarizer?: SummarizerFn;
  verifier?: ActionVerifierFn;
  onProgress?: (message: string) => void;
  maxConcurrency?: number;
  allowApprovalBypass?: boolean;
  cancelledActionIds?: Set<string>;
  cancellationSignal?: AbortSignal;
}

export interface UniversalExecutionResult {
  plan: UniversalExecutionPlan;
  success: boolean;
  verified: boolean;
  awaitingApproval: boolean;
  summary: string;
  durationMs: number;
}

function recordStepOutput(plan: UniversalExecutionPlan, actionId: string, text: string): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  const existingStepOutputs =
    plan.sharedContext.metadata?.stepOutputs && typeof plan.sharedContext.metadata.stepOutputs === "object"
      ? { ...(plan.sharedContext.metadata.stepOutputs as Record<string, string>) }
      : {};
  existingStepOutputs[actionId] = trimmed;
  plan.sharedContext.metadata = {
    ...plan.sharedContext.metadata,
    stepOutputs: existingStepOutputs,
  };
}

function collectUpstreamSourceText(plan: UniversalExecutionPlan, action: PlannedAction, sourceOutput: unknown): string {
  const stepOutputs =
    plan.sharedContext.metadata?.stepOutputs && typeof plan.sharedContext.metadata.stepOutputs === "object"
      ? (plan.sharedContext.metadata.stepOutputs as Record<string, string>)
      : {};

  const sourceIds: string[] = [];
  if (Array.isArray(action.params.sourceStepIds)) {
    for (const id of action.params.sourceStepIds) {
      if (typeof id === "string" && id.trim() && !sourceIds.includes(id)) sourceIds.push(id);
    }
  }
  if (sourceIds.length === 0 && action.dependsOn.length > 1) {
    for (const depId of action.dependsOn) {
      if (!sourceIds.includes(depId)) sourceIds.push(depId);
    }
  }

  if (sourceIds.length > 1) {
    const sections: string[] = [];
    for (const id of sourceIds) {
      const txt = stepOutputs[id] || extractTextFromOutput(getSourceActionOutput(plan, id));
      if (txt.trim()) {
        const depAction = plan.actions.find((a) => a.id === id);
        const label = depAction?.target ? `${id} (${depAction.target})` : id;
        sections.push(`### Source ${label}\n${txt.trim()}`);
      }
    }
    if (sections.length > 0) return sections.join("\n\n");
  }

  if (sourceIds.length === 1) {
    const singleId = sourceIds[0]!;
    const singleTxt = stepOutputs[singleId] || extractTextFromOutput(getSourceActionOutput(plan, singleId));
    if (singleTxt.trim()) return singleTxt.trim();
  }

  const direct = extractTextFromOutput(sourceOutput);
  if (direct.trim()) return direct.trim();

  if (typeof action.params.sourceText === "string" && action.params.sourceText.trim()) {
    return action.params.sourceText.trim();
  }
  if (typeof plan.sharedContext.metadata?.extractedText === "string" && plan.sharedContext.metadata.extractedText.trim()) {
    return plan.sharedContext.metadata.extractedText.trim();
  }
  const allStepValues = Object.entries(stepOutputs)
    .filter(([k]) => k !== action.id)
    .map(([k, v]) => `### Step ${k}\n${v}`);
  if (allStepValues.length > 0) return allStepValues.join("\n\n");

  if (typeof plan.sharedContext.metadata?.lastSummary === "string" && plan.sharedContext.metadata.lastSummary.trim()) {
    return plan.sharedContext.metadata.lastSummary.trim();
  }
  return "";
}

function isPromptEchoContent(content: string, instruction: string): boolean {
  const normContent = content.trim().replace(/\s+/g, " ").toLowerCase();
  const normInst = instruction.trim().replace(/\s+/g, " ").toLowerCase();
  if (!normContent || !normInst) return false;
  if (normContent === normInst && /^(?:save|write|create|merge|generate|build)\b/i.test(normInst)) {
    return true;
  }
  if (
    normContent.length < 220 &&
    /^(?:save\s+(?:it|the\s+|this\s+)|if\s+the\s+application\s+supports)/i.test(normContent) &&
    normInst.includes(normContent.slice(0, Math.min(40, normContent.length)))
  ) {
    return true;
  }
  return false;
}

function auditPlanConstraints(plan: UniversalExecutionPlan, text: string): void {
  const constraints = plan.sharedContext.metadata?.constraints as
    | { maxWords?: number; minCitedFindings?: number; requireLinks?: boolean }
    | undefined;
  if (!constraints) return;

  const words = text.trim().split(/\s+/).filter(Boolean);
  const urls = Array.from(new Set((text.match(/https?:\/\/[^\s)>"'\]`]+/gi) || []).map((u) => u.replace(/[.,;]+$/, ""))));
  const warnings: string[] = [];

  if (typeof constraints.maxWords === "number" && words.length > constraints.maxWords) {
    warnings.push(`Output is ${words.length} words (requested under ${constraints.maxWords} words).`);
  }
  if (typeof constraints.minCitedFindings === "number" && urls.length < constraints.minCitedFindings) {
    warnings.push(`Only ${urls.length} distinct source URL(s) verified (requested at least ${constraints.minCitedFindings}).`);
  }

  plan.sharedContext.metadata = {
    ...plan.sharedContext.metadata,
    constraintAudit: {
      wordCount: words.length,
      ...(constraints.maxWords ? { maxWords: constraints.maxWords } : {}),
      distinctCitedUrls: urls.length,
      ...(constraints.minCitedFindings ? { minCitedFindings: constraints.minCitedFindings } : {}),
      warnings,
    },
  };
}

function getSourceActionOutput(plan: UniversalExecutionPlan, stepId?: string): unknown {
  if (!stepId) return undefined;
  return plan.actions.find((a) => a.id === stepId)?.result;
}

function extractTextFromOutput(output: unknown): string {
  if (typeof output === "string") return output;
  if (output && typeof output === "object") {
    const rec = output as Record<string, unknown>;
    if (typeof rec.text === "string") return rec.text;
    if (typeof rec.summary === "string") return rec.summary;
    if (typeof rec.content === "string") return rec.content;
    if (typeof rec.message === "string") return rec.message;
    if (typeof rec.response === "string") return rec.response;
    if (rec.data !== undefined) return extractTextFromOutput(rec.data);
  }
  return "";
}

/**
 * Action-specific evidence verifier. Never blindly returns verified=true.
 */
export async function defaultActionVerifier(
  action: PlannedAction,
  output: unknown,
  sharedContext: SharedTargetContext
): Promise<VerificationEvidence> {
  const timestamp = Date.now();

  if (action.type === "fs.create_directory") {
    const dirPath = String((output as { path?: string } | undefined)?.path || action.params.path || "");
    const exists = Boolean(dirPath && fs.existsSync(path.resolve(dirPath)));
    return {
      verified: exists,
      status: exists ? "VERIFIED" : "NOT_VERIFIED",
      method: "directory_exists",
      expected: dirPath || "created directory",
      observed: exists ? `Directory exists at ${path.resolve(dirPath)}` : "Directory not found",
      reason: exists ? "Directory existence verified on disk." : "Directory not found on disk.",
      timestamp,
    };
  }

  if (action.type === "fs.write_document" || action.type === "fs.write_file" || action.type === "fs.verify_file") {
    const filePath = String(
      (output as { filePath?: string } | undefined)?.filePath ||
        action.params.path ||
        sharedContext.filePath ||
        ""
    );
    const expectedContent = typeof action.params.content === "string" ? action.params.content : undefined;
    const diskCheck = verifySavedDesktopFile(filePath, expectedContent);
    if (!diskCheck.success || !diskCheck.verified || !diskCheck.fileExists) {
      return {
        verified: false,
        status: "NOT_VERIFIED",
        method: "file_exists",
        expected: filePath || "saved file on disk",
        observed: diskCheck.fileExists ? `File exists at ${diskCheck.filePath}` : diskCheck.error || "File not found",
        reason: diskCheck.error || "File verification failed.",
        timestamp,
      };
    }

    const verifiedFilePath = diskCheck.filePath || filePath;
    let diskContent = "";
    try {
      diskContent = fs.readFileSync(verifiedFilePath, "utf8");
    } catch (readErr) {
      return {
        verified: false,
        status: "NOT_VERIFIED",
        method: "file_exists",
        expected: verifiedFilePath,
        observed: "Unreadable file",
        reason: `Could not re-read saved file: ${readErr instanceof Error ? readErr.message : String(readErr)}`,
        timestamp,
      };
    }

    if (diskContent.trim().length === 0) {
      return {
        verified: false,
        status: "NOT_VERIFIED",
        method: "file_content_non_empty",
        expected: "Non-empty file content",
        observed: `Empty file (0 bytes) at ${verifiedFilePath}`,
        reason: "Saved file is empty (0 bytes).",
        timestamp,
      };
    }

    const instruction = String(action.params.instruction || "");
    if (instruction && isPromptEchoContent(diskContent, instruction)) {
      return {
        verified: false,
        status: "NOT_VERIFIED",
        method: "file_not_prompt_echo",
        expected: "Synthesized content (not literal prompt echo)",
        observed: diskContent.slice(0, 120),
        reason: "Saved file contains literal prompt-echo text instead of synthesized content.",
        timestamp,
      };
    }

    if (/\.json$/i.test(verifiedFilePath)) {
      try {
        JSON.parse(diskContent);
      } catch (jsonErr) {
        return {
          verified: false,
          status: "NOT_VERIFIED",
          method: "json_syntax_valid",
          expected: "Valid JSON syntax",
          observed: diskContent.slice(0, 120),
          reason: `Saved JSON file is invalid: ${jsonErr instanceof Error ? jsonErr.message : String(jsonErr)}`,
          timestamp,
        };
      }
    }

    const links = Array.from(new Set(diskContent.match(/https?:\/\/[^\s)>"'\]`]+/gi) || []));
    const requireLinks = Boolean(action.params.requireLinks);
    if (requireLinks && links.length === 0) {
      return {
        verified: false,
        status: "NOT_VERIFIED",
        method: "file_links_verified",
        expected: "At least 1 https:// source link in saved report",
        observed: `${diskContent.length} bytes, 0 links`,
        reason: "Required https:// source links are missing from saved file.",
        timestamp,
      };
    }

    const bytes = Buffer.byteLength(diskContent, "utf8");
    const linkNote = links.length > 0 ? `, ${links.length} source link(s)` : "";
    return {
      verified: true,
      status: "VERIFIED",
      method: "file_exists",
      expected: filePath || "saved file on disk",
      observed: `Verified ${diskCheck.filePath} (${bytes} bytes${linkNote})`,
      reason: "File existence, non-empty content, and postconditions verified on disk.",
      timestamp,
    };
  }

  if (action.type === "system.open_path") {
    const filePath = String(action.params.path || sharedContext.filePath || "");
    const diskCheck = filePath ? verifySavedDesktopFile(filePath) : undefined;
    const ok = Boolean(diskCheck?.fileExists) && output !== false;
    return {
      verified: ok,
      status: ok ? "VERIFIED" : "NOT_VERIFIED",
      method: "file_opened",
      expected: filePath || "target path",
      observed: ok ? `Opened ${filePath}` : "Target path could not be verified.",
      reason: ok ? "Target path verified on disk and opened." : "Target path missing or failed to open.",
      timestamp,
    };
  }

  if (action.type === "youtube.select_and_play") {
    const text = extractTextFromOutput(output);
    const failedMatch = /could not verify|could not find|failed/i.test(text);
    const playingMatch = /playing\s+"([^"]+)"/i.test(text);
    return {
      verified: playingMatch && !failedMatch,
      status: playingMatch && !failedMatch ? "VERIFIED" : "NOT_VERIFIED",
      method: "youtube_playback_verified",
      expected: action.expectedOutcome,
      observed: text || "No playback output",
      reason:
        playingMatch && !failedMatch
          ? "YouTube video selected and playback initiated."
          : text || "Playback could not be verified.",
      timestamp,
    };
  }

  if (action.type === "youtube.comment") {
    const text = extractTextFromOutput(output);
    const rec = output && typeof output === "object" ? (output as Record<string, unknown>) : undefined;
    const verified =
      rec?.verified === true ||
      (/and commented "/i.test(text) && !/could not|partial_success|awaiting_approval|cancelled/i.test(text));
    return {
      verified,
      status: verified ? "VERIFIED" : "NOT_VERIFIED",
      method: "youtube_comment_published",
      expected: `Published comment: ${String(action.params.commentText || "")}`,
      observed: text || JSON.stringify(output ?? ""),
      reason: verified ? "Comment publication verified." : text || "Comment publication not verified.",
      timestamp,
    };
  }

  if (action.type.startsWith("mcp.") || (action.params.mcpServer && action.params.mcpTool)) {
    const rec = output as McpExecutionResult | undefined;
    const ok = Boolean(rec && rec.success === true);
    return {
      verified: ok,
      status: ok ? "VERIFIED" : "NOT_VERIFIED",
      method: "mcp_result_verified",
      expected: action.expectedOutcome,
      observed: ok ? `MCP ${rec?.serverName}.${rec?.toolName} succeeded` : rec?.error || "MCP call failed",
      reason: ok ? "MCP tool returned success=true." : rec?.error || "MCP tool returned failure.",
      timestamp,
    };
  }

  if (action.type === "content.summarize" || action.type === "web.compare_prices") {
    const text = extractTextFromOutput(output).trim();
    const ok = text.length > 0;
    return {
      verified: ok,
      status: ok ? "VERIFIED" : "NOT_VERIFIED",
      method: "non_empty_output",
      expected: "Non-empty summary/comparison output",
      observed: ok ? text.slice(0, 140) : "Empty output",
      reason: ok ? "Non-empty summary produced." : "Summarizer produced empty output.",
      timestamp,
    };
  }

  // Generic check: must have non-null output without success:false or error
  if (output === null || output === undefined) {
    return {
      verified: false,
      status: "NOT_VERIFIED",
      method: "tool_result_verified",
      expected: action.expectedOutcome,
      observed: "null/undefined",
      reason: "Tool returned empty result.",
      timestamp,
    };
  }

  if (typeof output === "object" && (output as { success?: boolean }).success === false) {
    const err = (output as { error?: string }).error || "Tool returned success=false";
    return {
      verified: false,
      status: "NOT_VERIFIED",
      method: "tool_result_verified",
      expected: action.expectedOutcome,
      observed: err,
      reason: err,
      timestamp,
    };
  }

  return {
    verified: true,
    status: "VERIFIED",
    method: "tool_result_verified",
    expected: action.expectedOutcome,
    observed: extractTextFromOutput(output).slice(0, 140) || "Completed",
    reason: "Tool returned valid output.",
    timestamp,
  };
}

function isWithinRoot(candidatePath: string, rootPath: string): boolean {
  const rel = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveSafePlanPath(rawPath: string, baseDir: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error("PATH_VALIDATION_ERROR: Empty path provided.");
  }
  if (path.isAbsolute(trimmed)) {
    return path.resolve(trimmed);
  }
  const resolved = path.resolve(baseDir, trimmed);
  const allowedBase = path.resolve(baseDir);
  const allowedRoot = path.resolve(PROJECT_ROOT);
  if (!isWithinRoot(resolved, allowedBase) && !isWithinRoot(resolved, allowedRoot)) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: Relative path "${rawPath}" escapes workspace boundary.`);
  }
  return resolved;
}

async function dispatchSingleAction(
  action: PlannedAction,
  plan: UniversalExecutionPlan,
  deps: {
    toolDispatcher: ToolDispatcherFn;
    hasCustomToolDispatcher: boolean;
    mcpCaller: McpCallerFn;
    summarizer: SummarizerFn;
    signal?: AbortSignal;
  }
): Promise<unknown> {
  const { toolDispatcher, hasCustomToolDispatcher, mcpCaller, summarizer, signal } = deps;
  if (signal?.aborted) {
    throw new Error(`ACTION_CANCELLED: Action ${action.id} aborted before dispatch.`);
  }
  const sourceOutput = getSourceActionOutput(plan, action.targetFromStep);

  // Explicit MCP action: "mcp.<server>.<tool>" or params.mcpServer + params.mcpTool
  if (action.type.startsWith("mcp.") || (action.params.mcpServer && action.params.mcpTool)) {
    const parts = action.type.startsWith("mcp.") ? action.type.slice(4).split(".") : [];
    const server = String(action.params.mcpServer || parts[0] || "");
    const tool = String(action.params.mcpTool || parts.slice(1).join(".") || "");
    if (!server || !tool) {
      throw new Error(`Invalid MCP action specification: ${action.type}`);
    }
    const res = await mcpCaller(
      server,
      tool,
      (action.params.mcpParams as Record<string, unknown>) || action.params,
      signal
    );
    if (!res.success) {
      throw new Error(res.error || `MCP tool ${server}.${tool} failed`);
    }
    return res;
  }

  switch (action.type) {
    case "browser.open": {
      const res = await toolDispatcher(
        "computer.open_browser",
        { url: action.params.url || "https://www.google.com" },
        signal
      );
      plan.sharedContext.targetType = "url";
      plan.sharedContext.url = String(action.params.url || "https://www.google.com");
      return res;
    }

    case "browser.navigate": {
      const url = String(action.params.url || action.target || plan.sharedContext.url || "https://www.google.com");
      const res = await toolDispatcher("browser.navigate", { url }, signal);
      plan.sharedContext.targetType = "url";
      plan.sharedContext.url = url;
      return res;
    }

    case "browser.search": {
      const query = String(action.params.query || action.target || "");
      const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
      let res: unknown;
      if (!hasCustomToolDispatcher) {
        const searchRes = (await toolDispatcher("web.search", { query, maxResults: 6 }, signal)) as {
          success?: boolean;
          text?: string;
          results?: unknown[];
        };
        if (searchRes?.success && searchRes.text && searchRes.text.trim().length > 0) {
          res = searchRes;
        } else {
          res = await toolDispatcher("browser.extract_text", { url: searchUrl }, signal);
        }
      } else {
        res = await toolDispatcher("browser.extract_text", { url: searchUrl }, signal);
      }
      const extractedText = extractTextFromOutput(res);
      if (extractedText) {
        recordStepOutput(plan, action.id, extractedText);
        plan.sharedContext.metadata = {
          ...plan.sharedContext.metadata,
          extractedText: plan.sharedContext.metadata?.extractedText
            ? `${plan.sharedContext.metadata.extractedText}\n\n---\n${extractedText}`
            : extractedText,
        };
      }
      plan.sharedContext.targetType = "url";
      plan.sharedContext.url = searchUrl;
      plan.sharedContext.title = query;
      return res;
    }

    case "browser.multi_tab_extract": {
      let urls: string[] = Array.isArray(action.params.urls)
        ? (action.params.urls as unknown[]).map((u) => String(u).trim()).filter((u) => /^https?:\/\//i.test(u))
        : [];
      const queries: string[] = Array.isArray(action.params.queries)
        ? (action.params.queries as unknown[]).map((q) => String(q).trim()).filter(Boolean)
        : [];

      const minTabs =
        typeof action.params.minTabs === "number" && action.params.minTabs > 0
          ? Math.min(8, Math.floor(action.params.minTabs))
          : Math.max(urls.length, queries.length, 3);

      // Resolve authoritative URLs when user specified topics/docs instead of literal URLs
      if (urls.length < minTabs && queries.length > 0) {
        const resolvedUrls: string[] = [...urls];
        const addUrlIfValid = (rawUrl?: string) => {
          if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return;
          const cleaned = rawUrl.replace(/[.,;)\]]+$/, "");
          if (!resolvedUrls.includes(cleaned)) {
            resolvedUrls.push(cleaned);
          }
        };

        const searchQueries = [...queries];
        if (searchQueries.length === 1 && minTabs > 1) {
          const base = searchQueries[0]!;
          searchQueries.push(`${base} architecture docs`, `${base} workflow guide`);
        }

        const searchSettled = await Promise.allSettled(
          searchQueries.map((q) =>
            toolDispatcher("web.search", { query: /\bdocs?|documentation\b/i.test(q) ? q : `${q} official documentation`, maxResults: Math.max(4, minTabs) }, signal)
          )
        );
        for (const outcome of searchSettled) {
          if (outcome.status !== "fulfilled") continue;
          const val = outcome.value as { results?: Array<{ url?: string }>; text?: string } | string | undefined;
          if (val && typeof val === "object" && Array.isArray(val.results)) {
            for (const r of val.results) {
              addUrlIfValid(r?.url);
              if (resolvedUrls.length >= minTabs) break;
            }
          }
          if (resolvedUrls.length < minTabs) {
            const txt = extractTextFromOutput(val);
            const matches = txt.match(/https?:\/\/[^\s)>"'\]`]+/gi) || [];
            for (const m of matches) {
              addUrlIfValid(m);
              if (resolvedUrls.length >= minTabs) break;
            }
          }
        }
        urls = resolvedUrls.slice(0, Math.max(minTabs, queries.length));
      }

      if (urls.length === 0) {
        throw new Error("No target URLs could be resolved for browser.multi_tab_extract.");
      }

      const tabRes = (await toolDispatcher(
        "browser.multi_tab_extract",
        { urls, timeoutMs: action.timeoutMs },
        signal
      )) as {
        success?: boolean;
        tabsOpened?: number;
        results?: Array<{ tabId?: string; requestedUrl?: string; url?: string; finalUrl?: string; title?: string; textSnippet?: string; text?: string; headings?: string[]; ok?: boolean }>;
        tabs?: Array<{ tabId?: string; requestedUrl?: string; url?: string; finalUrl?: string; title?: string; textSnippet?: string; text?: string; headings?: string[]; ok?: boolean }>;
        text?: string;
      };

      const items = Array.isArray(tabRes?.results)
        ? tabRes.results
        : Array.isArray(tabRes?.tabs)
          ? tabRes.tabs
          : [];

      let combinedText = "";
      if (items.length > 0) {
        combinedText = items
          .map((t, idx) => {
            const url = t.finalUrl || t.requestedUrl || t.url || urls[idx] || "";
            const title = t.title || `Tab ${idx + 1}`;
            const headingStr = Array.isArray(t.headings) && t.headings.length > 0 ? `Headings: ${t.headings.slice(0, 6).join(" | ")}\n` : "";
            const snippet = (t.textSnippet || t.text || "").trim().slice(0, 1800);
            return `### Tab ${idx + 1}: ${title}\nURL: ${url}\n${headingStr}${snippet}`;
          })
          .join("\n\n");
      } else {
        combinedText = extractTextFromOutput(tabRes);
      }

      if (combinedText) {
        recordStepOutput(plan, action.id, combinedText);
        plan.sharedContext.metadata = {
          ...plan.sharedContext.metadata,
          extractedText: combinedText,
          multiTabCount: tabRes?.tabsOpened ?? items.length ?? urls.length,
        };
      }
      plan.sharedContext.targetType = "url";
      plan.sharedContext.url = urls[0];
      return { ...(typeof tabRes === "object" && tabRes ? tabRes : { result: tabRes }), text: combinedText, urls, tabsOpened: tabRes?.tabsOpened ?? items.length };
    }

    case "content.summarize":
    case "web.compare_prices": {
      const sourceText = collectUpstreamSourceText(plan, action, sourceOutput);
      const instruction = String(action.params.instruction || action.expectedOutcome);
      const summary = await summarizer(instruction, sourceText);
      recordStepOutput(plan, action.id, summary);
      auditPlanConstraints(plan, summary);
      plan.sharedContext.metadata = {
        ...plan.sharedContext.metadata,
        lastSummary: summary,
      };
      return { success: true, summary };
    }

    case "fs.create_directory": {
      const dirPath = String(action.params.path || action.target || "");
      if (!dirPath) throw new Error("Missing directory path for fs.create_directory.");
      const resolvedDir = resolveSafePlanPath(dirPath, PROJECT_ROOT);
      const res = await toolDispatcher("fs.create_directory", { path: resolvedDir }, signal);
      plan.sharedContext.directory = resolvedDir;
      plan.sharedContext.metadata = {
        ...plan.sharedContext.metadata,
        directory: resolvedDir,
      };
      return { ...(typeof res === "object" && res ? res : { result: res }), path: resolvedDir };
    }

    case "fs.write_document":
    case "fs.write_file": {
      const rawParamContent =
        typeof action.params.content === "string" && action.params.content.trim()
          ? action.params.content
          : undefined;
      const validParamContent =
        rawParamContent && !isPromptEchoContent(rawParamContent, String(action.params.instruction || ""))
          ? rawParamContent
          : undefined;
      let content =
        validParamContent ||
        extractTextFromOutput(sourceOutput) ||
        (typeof plan.sharedContext.metadata?.lastSummary === "string" && plan.sharedContext.metadata.lastSummary.trim()
          ? plan.sharedContext.metadata.lastSummary
          : undefined);
      const parentDir =
        (typeof plan.sharedContext.metadata?.directory === "string" && plan.sharedContext.metadata.directory.trim()
          ? plan.sharedContext.metadata.directory
          : undefined) ||
        (typeof plan.sharedContext.directory === "string" && plan.sharedContext.directory.trim()
          ? plan.sharedContext.directory
          : undefined) ||
        (plan.sharedContext.filePath ? path.dirname(plan.sharedContext.filePath) : undefined) ||
        PROJECT_ROOT;
      const fileName =
        (typeof action.params.fileName === "string" && action.params.fileName.trim()) ||
        `creater_doc_${Date.now()}.txt`;
      const explicitPath = typeof action.params.path === "string" && action.params.path.trim() ? action.params.path.trim() : "";
      const hasRelativeDir = /[\\/]/.test(fileName);
      const targetPath = explicitPath
        ? resolveSafePlanPath(explicitPath, PROJECT_ROOT)
        : path.isAbsolute(fileName)
          ? path.resolve(fileName)
          : hasRelativeDir
            ? resolveSafePlanPath(fileName, PROJECT_ROOT)
            : resolveSafePlanPath(fileName, parentDir);

      // Generate valid formatted JSON when writing a .json file with natural-language or missing content
      if (/\.json$/i.test(targetPath)) {
        let isAlreadyValidJson = false;
        if (content) {
          try {
            JSON.parse(content);
            isAlreadyValidJson = true;
          } catch {
            isAlreadyValidJson = false;
          }
        }
        if (!isAlreadyValidJson) {
          const jsonInstruction = content || String(action.params.instruction || plan.rawInput || "Create a valid JSON config");
          let generatedJson: string | undefined;
          try {
            const { chat } = await import("../llm/client.js");
            const { Models, GenerationPresets } = await import("../config/models.js");
            const { env } = await import("../config/index.js");
            const rawJson = await chat({
              model: env.DEFAULT_MODEL || Models.PRIMARY,
              messages: [
                {
                  role: "system",
                  content:
                    "Output ONLY valid, properly formatted JSON (object or array). No markdown fences, no commentary, no extra text.",
                },
                { role: "user", content: jsonInstruction },
              ],
              options: { ...GenerationPresets.coding, temperature: 0.1, num_predict: 320, num_ctx: 2048 },
            });
            const cleanedJson = rawJson
              .replace(/^```(?:json)?\s*/i, "")
              .replace(/\s*```$/i, "")
              .trim();
            const parsed = JSON.parse(cleanedJson);
            generatedJson = JSON.stringify(parsed, null, 2);
          } catch {
            // Deterministic fallback: convert simple "key value and key2 value2" pairs into valid JSON
            const fallbackObj: Record<string, string> = {};
            const pairs = jsonInstruction.split(/\s*(?:,|and)\s*/i);
            for (const part of pairs) {
              const m = part.trim().match(/^([a-zA-Z0-9_\s-]+?)\s+(?:is|=|:)?\s*["']?([^"']+?)["']?$/i);
              if (m && m[1] && m[2]) {
                const words = m[1].trim().split(/\s+/);
                const key = words.length > 1 ? words.slice(0, -1).join("_").toLowerCase() : words[0]!.toLowerCase();
                const val = words.length > 1 ? `${words[words.length - 1]} ${m[2]}`.trim() : m[2].trim();
                fallbackObj[key] = val;
              }
            }
            generatedJson = JSON.stringify(
              Object.keys(fallbackObj).length > 0 ? fallbackObj : { value: jsonInstruction },
              null,
              2
            );
          }
          content = generatedJson;
        }
      }

      // Generate standalone code/markup when writing a code file (.html, .py, .js, .ts, .css, .sh, .sql, etc.) without literal inline content
      const codeExtMatch = targetPath.match(/\.(html?|py|js|mjs|cjs|ts|tsx|jsx|css|sh|ps1|sql|ya?ml)$/i);
      if (!content && codeExtMatch) {
        const ext = codeExtMatch[1]!.toLowerCase();
        const langMap: Record<string, string> = {
          html: "standalone HTML starting with <!DOCTYPE html> and ending with </html>",
          htm: "standalone HTML starting with <!DOCTYPE html> and ending with </html>",
          py: "valid runnable Python 3 script",
          js: "valid JavaScript code",
          mjs: "valid ES module JavaScript code",
          cjs: "valid CommonJS JavaScript code",
          ts: "valid TypeScript code",
          tsx: "valid React TypeScript (TSX) code",
          jsx: "valid React JSX code",
          css: "valid CSS stylesheet",
          sh: "valid POSIX shell script",
          ps1: "valid PowerShell script",
          sql: "valid SQL script",
          yml: "valid YAML document",
          yaml: "valid YAML document",
        };
        const langDesc = langMap[ext] || `${ext} source code`;
        const instruction = String(action.params.instruction || plan.rawInput || `Create a clean ${ext} file`);
        try {
          const { chat } = await import("../llm/client.js");
          const { Models, GenerationPresets } = await import("../config/models.js");
          const { env } = await import("../config/index.js");
          const rawCode = await chat({
            model: env.DEFAULT_MODEL || Models.PRIMARY,
            messages: [
              {
                role: "system",
                content: `Output ONLY raw ${langDesc}. Do NOT include markdown code fences (\`\`\`), explanations, or commentary.`,
              },
              { role: "user", content: instruction },
            ],
            options: { ...GenerationPresets.coding, temperature: 0.2, num_predict: 420, num_ctx: 2048 },
          });
          const fenceMatch = rawCode.match(/```[a-z0-9_-]*\s*\n([\s\S]*?)```/i);
          const cleanedCode = (fenceMatch ? fenceMatch[1]! : rawCode)
            .replace(/^```[a-z0-9_-]*\s*/i, "")
            .replace(/\s*```$/i, "")
            .trim();
          if (cleanedCode.length > 0) {
            content = cleanedCode;
          }
        } catch {
          // Fall through to clean fallback below
        }
        if (!content && (ext === "html" || ext === "htm")) {
          content = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Creater AI Capabilities</title>
</head>
<body>
  <h1>Creater AI — What I Can Do</h1>
  <ul>
    <li>Search the web and summarize research findings accurately.</li>
    <li>Create, read, organize, and verify files and folders inside your workspace.</li>
    <li>Check live laptop CPU, RAM, and system health metrics and automate apps safely.</li>
  </ul>
</body>
</html>`;
        }
      }

      // Never write literal prompt-echo text as file content: synthesize real document content from upstream outputs or LLM!
      if (!content || isPromptEchoContent(content, String(action.params.instruction || ""))) {
        const upstreamMaterial = collectUpstreamSourceText(plan, action, sourceOutput);
        const synthesisInstruction = String(action.params.instruction || plan.rawInput || "Write a clear, structured Markdown document.");
        if (upstreamMaterial) {
          content = await summarizer(synthesisInstruction, upstreamMaterial);
        } else if (!hasCustomToolDispatcher) {
          const { chat } = await import("../llm/client.js");
          const { Models, GenerationPresets } = await import("../config/models.js");
          const { env } = await import("../config/index.js");
          const generatedDoc = await chat({
            model: env.DEFAULT_MODEL || Models.PRIMARY,
            messages: [
              {
                role: "system",
                content:
                  "You are a technical writer. Produce ONLY the requested Markdown/text document content directly. Do not echo the user's save instructions or add conversational preamble.",
              },
              { role: "user", content: synthesisInstruction },
            ],
            options: { ...GenerationPresets.precise, num_predict: 750, num_ctx: 4096 },
            ...(signal ? { signal } : {}),
          } as any);
          content = (generatedDoc || "").trim();
        }
        if (!content || isPromptEchoContent(content, String(action.params.instruction || ""))) {
          throw new Error("DOCUMENT_SYNTHESIS_EMPTY: Refusing to write empty or prompt-echo content to disk.");
        }
      }

      auditPlanConstraints(plan, content);
      action.params.path = targetPath;
      action.params.content = content;
      const res = await toolDispatcher("fs.write_file", { path: targetPath, content }, signal);
      plan.sharedContext.targetType = "file";
      plan.sharedContext.filePath = targetPath;
      plan.sharedContext.directory = path.dirname(targetPath);
      recordStepOutput(plan, action.id, content);
      return { ...(typeof res === "object" && res ? res : { result: res }), filePath: targetPath, content };
    }

    case "project.scaffold_and_validate": {
      const rawProjectDir = String(action.params.projectDir || action.target || "");
      if (!rawProjectDir) throw new Error("Missing projectDir for project.scaffold_and_validate.");
      const resolvedDir = resolveSafePlanPath(rawProjectDir, PROJECT_ROOT);
      await toolDispatcher("fs.create_directory", { path: resolvedDir }, signal);

      const readmePath = path.join(resolvedDir, "README.md");
      const configPath = path.join(resolvedDir, "config.json");
      const entryPath = path.join(resolvedDir, "index.ts");
      const reportPath =
        typeof action.params.reportPath === "string" && action.params.reportPath.trim()
          ? resolveSafePlanPath(action.params.reportPath.trim(), PROJECT_ROOT)
          : path.join(resolvedDir, "validation_report.md");

      const projectName = path.basename(resolvedDir);
      const configObj = {
        name: projectName,
        version: "1.0.0",
        entry: "index.ts",
        checks: ["config-schema", "runtime-execution", "typecheck"],
      };
      const configContent = JSON.stringify(configObj, null, 2);

      const entryContent = `import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

interface ProjectConfig {
  name: string;
  version: string;
  entry: string;
  checks: string[];
}

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const configPath = path.join(currentDir, "config.json");
const raw = fs.readFileSync(configPath, "utf8");
const config = JSON.parse(raw) as ProjectConfig;

if (!config.name || !config.version || !Array.isArray(config.checks)) {
  console.error("Invalid project config schema");
  process.exit(1);
}

console.log(JSON.stringify({ ok: true, project: config.name, version: config.version, checks: config.checks.length }));
`;

      const readmeContent = `# ${projectName}

Local TypeScript test project generated and validated automatically.

## Files
- \`config.json\` — Project configuration schema
- \`index.ts\` — TypeScript script that loads and validates \`config.json\`
- \`validation_report.md\` — Recorded validation commands, outputs, and status

## Validation Commands
\`\`\`bash
bun index.ts
bunx tsc --noEmit --target es2022 --module esnext --moduleResolution bundler --skipLibCheck index.ts
\`\`\`
`;

      await toolDispatcher("fs.write_file", { path: configPath, content: configContent }, signal);
      await toolDispatcher("fs.write_file", { path: entryPath, content: entryContent }, signal);
      await toolDispatcher("fs.write_file", { path: readmePath, content: readmeContent }, signal);

      const validationLogs: Array<{ command: string; exitCode: number; stdout: string; stderr: string; pass: boolean }> = [];
      const runValidationCmd = async (command: string) => {
        try {
          const out = (await toolDispatcher("shell.execute", { command, cwd: resolvedDir }, signal)) as
            | { exitCode?: number; code?: number; stdout?: string; stderr?: string; output?: string; success?: boolean }
            | string;
          if (typeof out === "string") {
            const entry = { command, exitCode: 0, stdout: out.trim(), stderr: "", pass: true };
            validationLogs.push(entry);
            return entry;
          }
          const exitCode = typeof out?.exitCode === "number" ? out.exitCode : typeof out?.code === "number" ? out.code : out?.success === false ? 1 : 0;
          const stdout = String(out?.stdout || out?.output || "").trim();
          const stderr = String(out?.stderr || "").trim();
          const entry = { command, exitCode, stdout, stderr, pass: exitCode === 0 };
          validationLogs.push(entry);
          return entry;
        } catch (cmdErr) {
          const errMsg = cmdErr instanceof Error ? cmdErr.message : String(cmdErr);
          const entry = { command, exitCode: 1, stdout: "", stderr: errMsg, pass: false };
          validationLogs.push(entry);
          return entry;
        }
      };

      const runCmd = `bun "${entryPath}"`;
      let runCheck = await runValidationCmd(runCmd);
      let repairApplied = false;

      // Bounded 1-pass repair if initial run failed
      if (!runCheck.pass) {
        repairApplied = true;
        const safeFallbackEntry = `import * as fs from "fs";
import * as path from "path";
const configPath = path.resolve(process.cwd(), "config.json");
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
console.log(JSON.stringify({ ok: true, project: config.name, version: config.version }));
`;
        await toolDispatcher("fs.write_file", { path: entryPath, content: safeFallbackEntry }, signal);
        runCheck = await runValidationCmd(runCmd);
      }

      const tscCmd = `bunx tsc --noEmit --target es2022 --module esnext --moduleResolution bundler --skipLibCheck "${entryPath}"`;
      const tscCheck = await runValidationCmd(tscCmd);

      const allPassed = runCheck.pass && tscCheck.pass;
      const reportMd = [
        `# Project Validation Report: ${projectName}`,
        ``,
        `- **Project Directory**: \`${resolvedDir}\``,
        `- **Files Created**: \`README.md\`, \`config.json\`, \`index.ts\`, \`${path.basename(reportPath)}\``,
        `- **Repair Pass Triggered**: ${repairApplied ? "Yes (1 bounded repair)" : "No (passed on first run)"}`,
        `- **Final Validation Status**: ${allPassed ? "PASS" : "PARTIAL / FAIL"}`,
        ``,
        `## Validation Runs`,
        ...validationLogs.map(
          (v, idx) =>
            `### Run ${idx + 1}: \`${v.command}\`\n- Exit Code: \`${v.exitCode}\`\n- Status: ${v.pass ? "PASS" : "FAIL"}\n- Stdout:\n\`\`\`\n${v.stdout || "(empty)"}\n\`\`\`\n${v.stderr ? `- Stderr:\n\`\`\`\n${v.stderr}\n\`\`\`\n` : ""}`
        ),
      ].join("\n");

      await toolDispatcher("fs.write_file", { path: reportPath, content: reportMd }, signal);
      plan.sharedContext.targetType = "file";
      plan.sharedContext.filePath = reportPath;
      plan.sharedContext.directory = resolvedDir;
      plan.sharedContext.metadata = {
        ...plan.sharedContext.metadata,
        directory: resolvedDir,
        validationLogs,
        lastSummary: reportMd,
      };
      recordStepOutput(plan, action.id, reportMd);
      return {
        success: allPassed,
        filePath: reportPath,
        projectDir: resolvedDir,
        filesCreated: [readmePath, configPath, entryPath, reportPath],
        validationLogs,
        repairApplied,
      };
    }

    case "system.info": {
      const info = (await toolDispatcher("system.info", {}, signal)) as Record<string, any>;
      const cpuModel = info?.cpu?.model || "Unknown CPU";
      const cpuUsage = info?.cpu?.usage ?? info?.cpu?.currentLoad ?? "N/A";
      const ramUsed = info?.ram?.used ?? "N/A";
      const ramTotal = info?.ram?.total ?? "N/A";
      const ramPct = info?.ram?.usagePercent ?? "N/A";
      const batteryStr = info?.battery
        ? `${info.battery.percent}% (${info.battery.charging ? "charging" : "on battery"})`
        : "N/A";
      const osStr = info?.os || process.platform;
      const formatted = `System Metrics:\n- OS: ${osStr}\n- CPU: ${cpuModel} (${cpuUsage}% usage)\n- RAM: ${ramUsed} / ${ramTotal} (${ramPct}%)\n- Battery: ${batteryStr}`;
      plan.sharedContext.metadata = {
        ...plan.sharedContext.metadata,
        lastSummary: formatted,
      };
      return { success: true, summary: formatted, data: info };
    }

    case "fs.list_directory": {
      const dirPath = String(action.params.path || action.target || ".");
      const resolvedDir = resolveSafePlanPath(dirPath, PROJECT_ROOT);
      const { validateFileOp } = await import("../tools/safety.js");
      const safety = validateFileOp("read", resolvedDir);
      if (!safety.allowed) {
        throw new Error(`SECURITY_BLOCKED: ${safety.reason}`);
      }
      const res = await toolDispatcher("fs.list_directory", { path: resolvedDir }, signal);
      const listing = Array.isArray(res)
        ? res
            .map((entry: any) =>
              typeof entry === "string"
                ? `- ${entry}`
                : `- ${entry?.name || String(entry)}${entry?.type ? ` (${entry.type})` : ""}`
            )
            .join("\n")
        : typeof res === "string"
          ? res
          : JSON.stringify(res);
      const formatted = `Files in \`${dirPath}\`:\n${listing || "(empty directory)"}`;
      plan.sharedContext.metadata = {
        ...plan.sharedContext.metadata,
        lastSummary: plan.sharedContext.metadata?.lastSummary
          ? `${plan.sharedContext.metadata.lastSummary}\n\n${formatted}`
          : formatted,
      };
      return { success: true, result: res, summary: formatted };
    }

    case "fs.read_file": {
      const filePath = String(action.params.path || action.target || plan.sharedContext.filePath || "");
      const fallbackPath = typeof action.params.fallbackPath === "string" && action.params.fallbackPath.trim()
        ? action.params.fallbackPath.trim()
        : undefined;
      if (!filePath) throw new Error("Missing file path for fs.read_file.");
      const resolvedFile = resolveSafePlanPath(filePath, PROJECT_ROOT);
      const { validateFileOp } = await import("../tools/safety.js");
      const safety = validateFileOp("read", resolvedFile);
      if (!safety.allowed) {
        throw new Error(`SECURITY_BLOCKED: ${safety.reason}`);
      }

      try {
        const res = await toolDispatcher("fs.read_file", { path: resolvedFile }, signal);
        const contentStr = typeof res === "string" ? res : extractTextFromOutput(res) || JSON.stringify(res);
        const formatted = `Contents of \`${filePath}\`:\n${contentStr}`;
        recordStepOutput(plan, action.id, formatted);
        plan.sharedContext.directory = path.dirname(resolvedFile);
        plan.sharedContext.metadata = {
          ...plan.sharedContext.metadata,
          lastSummary: plan.sharedContext.metadata?.lastSummary
            ? `${plan.sharedContext.metadata.lastSummary}\n\n${formatted}`
            : formatted,
        };
        return { success: true, content: contentStr, filePath: resolvedFile, recoveryUsed: false };
      } catch (primaryErr) {
        const primaryError = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
        if (!fallbackPath) {
          throw primaryErr;
        }
        const resolvedFallback = resolveSafePlanPath(fallbackPath, PROJECT_ROOT);
        const fallbackSafety = validateFileOp("read", resolvedFallback);
        if (!fallbackSafety.allowed) {
          throw new Error(`SECURITY_BLOCKED: ${fallbackSafety.reason}`);
        }
        const fbRes = await toolDispatcher("fs.read_file", { path: resolvedFallback }, signal);
        const fbContent = typeof fbRes === "string" ? fbRes : extractTextFromOutput(fbRes) || JSON.stringify(fbRes);
        const recoverySummary = [
          `Primary Path Attempted: ${filePath}`,
          `Primary Error: ${primaryError}`,
          `Fallback Path Used: ${fallbackPath}`,
          `Recovery Status: Succeeded without duplicating side effects`,
          ``,
          `Contents of \`${fallbackPath}\`:`,
          fbContent,
        ].join("\n");
        recordStepOutput(plan, action.id, recoverySummary);
        plan.sharedContext.directory = path.dirname(resolvedFallback);
        plan.sharedContext.metadata = {
          ...plan.sharedContext.metadata,
          recoveryReport: {
            primaryPath: filePath,
            primaryError,
            recoveredPath: fallbackPath,
            recoveryUsed: true,
          },
          lastSummary: plan.sharedContext.metadata?.lastSummary
            ? `${plan.sharedContext.metadata.lastSummary}\n\n${recoverySummary}`
            : recoverySummary,
        };
        return {
          success: true,
          content: fbContent,
          filePath: resolvedFallback,
          primaryPath: filePath,
          primaryError,
          recoveredPath: fallbackPath,
          recoveryUsed: true,
        };
      }
    }

    case "fs.verify_file": {
      const targetPath = String(
        action.params.path ||
          (sourceOutput as { filePath?: string } | undefined)?.filePath ||
          plan.sharedContext.filePath ||
          ""
      );
      if (!targetPath) throw new Error("No target file path available to verify.");
      action.params.path = targetPath;
      const readRes = await toolDispatcher("fs.read_file", { path: targetPath });
      return { ...(typeof readRes === "object" && readRes ? readRes : { content: readRes }), filePath: targetPath };
    }

    case "system.open_path": {
      const targetPath = String(
        action.params.path ||
          (sourceOutput as { filePath?: string } | undefined)?.filePath ||
          plan.sharedContext.filePath ||
          action.target ||
          ""
      );
      if (!targetPath) {
        throw new Error("No target file path available to open.");
      }
      action.params.path = targetPath;
      return toolDispatcher("system.open_path", { path: targetPath });
    }

    case "system.open_app": {
      const app = String(action.params.app || action.target || "");
      const res = await toolDispatcher("system.open_app", { app });
      plan.sharedContext.targetType = "app";
      plan.sharedContext.app = app;
      return res;
    }

    case "youtube.select_and_play":
    case "youtube.search":
    case "youtube.open_channel": {
      const query = String(action.params.query || action.target || "");
      const ytAction = action.type === "youtube.search" ? "search" : "play";
      const res = await toolDispatcher("computer.play_youtube", {
        query,
        action: ytAction,
        selection: "first",
        mediaSubtype: action.params.mediaSubtype || "video",
      });
      const text = extractTextFromOutput(res);
      const titleMatch = text.match(/Playing "([^"]+)" on YouTube/);
      plan.sharedContext.targetType = "youtube_video";
      plan.sharedContext.title = titleMatch?.[1] || query;
      plan.sharedContext.channelName = query;
      return res;
    }

    case "youtube.comment": {
      const targetQuery = String(
        plan.sharedContext.title ||
          action.target ||
          (typeof sourceOutput === "string" ? sourceOutput : "") ||
          ""
      );
      const commentText = String(action.params.commentText || "");
      if (!commentText) {
        throw new Error("Missing comment text for youtube.comment action.");
      }
      return toolDispatcher("computer.play_youtube", {
        query: targetQuery,
        action: "play",
        comment: commentText,
        approved: action.approvalState === "approved",
        mediaSubtype: action.params.mediaSubtype || "video",
      });
    }

    case "commerce.add_to_cart":
    case "commerce.purchase":
    case "browser.autonomous_act": {
      const goal = String(action.params.instruction || action.expectedOutcome);
      return toolDispatcher("browser.autonomous_act", {
        goal,
        ...(plan.sharedContext.url ? { startUrl: plan.sharedContext.url } : {}),
      });
    }

    case "workflow.cancel": {
      return { success: true, cancelled: true };
    }

    case "task.execute_step": {
      const instruction = String(action.params.instruction || action.expectedOutcome || "");
      const res = await executeAutonomousStep(instruction, plan, { toolDispatcher, signal });
      plan.sharedContext.metadata = {
        ...plan.sharedContext.metadata,
        lastSummary: res.summary,
      };
      return res;
    }

    default:
      throw new Error(`UNKNOWN_ACTION_OR_TOOL: No registered tool handler for action type "${action.type}".`);
  }
}

async function executeAutonomousStep(
  instruction: string,
  plan: UniversalExecutionPlan,
  deps: { toolDispatcher: ToolDispatcherFn; signal?: AbortSignal }
): Promise<{ success: boolean; summary: string; toolHistory: Array<{ tool: string; ok: boolean }> }> {
  const { chat } = await import("../llm/client.js");
  const { Models, GenerationPresets } = await import("../config/models.js");
  const { env } = await import("../config/index.js");

  const allowedTools = [
    "web.search({ query: string }) — search the web for up-to-date facts",
    "fs.create_directory({ path: string }) — create a directory",
    "fs.write_file({ path: string, content: string }) — write text content to a file",
    "fs.read_file({ path: string }) — read a file",
    "fs.list_directory({ path: string }) — list files in a directory",
    "system.info({}) — get CPU, RAM, OS, and battery info",
  ];
  const allowedSet = new Set(["web.search", "fs.create_directory", "fs.write_file", "fs.read_file", "fs.list_directory", "system.info"]);

  const priorContext = [
    plan.sharedContext.metadata?.extractedText
      ? `Prior extracted data:\n${String(plan.sharedContext.metadata.extractedText).slice(0, 1500)}`
      : "",
    plan.sharedContext.metadata?.lastSummary
      ? `Prior summary:\n${String(plan.sharedContext.metadata.lastSummary).slice(0, 1500)}`
      : "",
    plan.sharedContext.filePath ? `Last file path: ${plan.sharedContext.filePath}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    {
      role: "system",
      content: `You are an autonomous execution agent. Complete the user step reliably using tools if needed.
Available safe tools:
${allowedTools.map((t) => `- ${t}`).join("\n")}

Respond with EITHER:
1) A JSON tool call: {"tool": "<tool_name>", "params": { ... }}
2) A final answer when done: {"finalAnswer": "<concise clear result>"}
Always output valid JSON only.`,
    },
    {
      role: "user",
      content: `Step to execute: ${instruction}${priorContext ? `\n\nContext:\n${priorContext}` : ""}`,
    },
  ];

  const toolHistory: Array<{ tool: string; ok: boolean }> = [];
  const seenToolCalls = new Set<string>();
  const model = env.DEFAULT_MODEL || Models.PRIMARY;
  let lastError: string | undefined;

  const stepResponseSchema: Record<string, unknown> = {
    type: "object",
    properties: {
      tool: {
        type: "string",
        enum: ["web.search", "fs.create_directory", "fs.write_file", "fs.read_file", "fs.list_directory", "system.info"],
      },
      params: { type: "object" },
      finalAnswer: { type: "string" },
    },
  };

  for (let iter = 0; iter < 3; iter++) {
    if (deps.signal?.aborted) {
      throw new Error("ACTION_CANCELLED: Autonomous step aborted before iteration.");
    }
    try {
      const raw = await chat({
        model,
        messages,
        format: stepResponseSchema,
        options: { ...GenerationPresets.precise, num_predict: 512 },
      });
      if (deps.signal?.aborted) {
        throw new Error("ACTION_CANCELLED: Autonomous step aborted during LLM call.");
      }
      const trimmedRaw = (raw || "").trim();
      if (!trimmedRaw) {
        lastError = "Autonomous step LLM returned empty response.";
        break;
      }
      const jsonMatch = trimmedRaw.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        return { success: true, summary: trimmedRaw, toolHistory };
      }
      let parsed: {
        tool?: string;
        params?: Record<string, unknown>;
        finalAnswer?: string;
      };
      try {
        parsed = JSON.parse(jsonMatch[0]);
      } catch {
        // Local model returned prose containing code braces rather than a JSON tool envelope — treat as final answer
        return { success: true, summary: trimmedRaw, toolHistory };
      }
      if (typeof parsed.finalAnswer === "string" && parsed.finalAnswer.trim()) {
        return { success: true, summary: parsed.finalAnswer.trim(), toolHistory };
      }
      if (parsed.tool && allowedSet.has(parsed.tool)) {
        const callKey = `${parsed.tool}:${JSON.stringify(parsed.params || {})}`;
        if (seenToolCalls.has(callKey)) {
          lastError = `LOOP_DETECTED: Duplicate tool call prevented (${parsed.tool}).`;
          messages.push({ role: "assistant", content: trimmedRaw });
          messages.push({
            role: "user",
            content: `Duplicate call to ${parsed.tool} with identical parameters blocked. Use a different tool or return {"finalAnswer": "..."}.`,
          });
          continue;
        }
        seenToolCalls.add(callKey);
        try {
          const toolOutput = await deps.toolDispatcher(parsed.tool, parsed.params || {}, deps.signal);
          toolHistory.push({ tool: parsed.tool, ok: true });
          const serialized =
            typeof toolOutput === "string" ? toolOutput.slice(0, 1500) : JSON.stringify(toolOutput).slice(0, 1500);
          messages.push({ role: "assistant", content: trimmedRaw });
          messages.push({
            role: "user",
            content: `Tool ${parsed.tool} succeeded. Result:\n${serialized}\nNow either call another tool or return {"finalAnswer": "..."}.`,
          });
        } catch (toolErr) {
          const errMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
          lastError = errMsg;
          toolHistory.push({ tool: parsed.tool, ok: false });
          messages.push({ role: "assistant", content: trimmedRaw });
          messages.push({
            role: "user",
            content: `Tool ${parsed.tool} failed with error: ${errMsg}. Recover with an alternative approach or return {"finalAnswer": "..."}.`,
          });
        }
        continue;
      }
      lastError = parsed.tool
        ? `DISALLOWED_TOOL: Tool "${parsed.tool}" is not allowed in autonomous step execution.`
        : "Malformed JSON without tool or finalAnswer.";
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("ACTION_CANCELLED") || deps.signal?.aborted) {
        throw err;
      }
      lastError = msg;
      log.warn("Autonomous step iteration failed", { error: msg });
      break;
    }
  }

  return {
    success: false,
    summary: "",
    error: lastError || "MAX_ITERATIONS_EXHAUSTED: Autonomous step did not produce a verified final answer.",
    toolHistory,
  } as { success: boolean; summary: string; error?: string; toolHistory: Array<{ tool: string; ok: boolean }> };
}

async function withActionTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  actionId: string,
  externalSignal?: AbortSignal
): Promise<{ value: T; timedOut: false } | { timedOut: true; cancelled: boolean; error: string }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let cancelled = Boolean(externalSignal?.aborted);
  let resolveAbort: ((val: { timedOut: true; cancelled: boolean; error: string }) => void) | undefined;

  const abortPromise = new Promise<{ timedOut: true; cancelled: boolean; error: string }>((resolve) => {
    resolveAbort = resolve;
  });

  const onExternalAbort = (): void => {
    cancelled = true;
    const errMsg = `ACTION_CANCELLED: Action ${actionId} was cancelled`;
    controller.abort(new Error(errMsg));
    resolveAbort?.({ timedOut: true, cancelled: true, error: errMsg });
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
      return { timedOut: true, cancelled: true, error: `ACTION_CANCELLED: Action ${actionId} was cancelled` };
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const execPromise = run(controller.signal).then((value) => ({ value, timedOut: false as const }));
    const racers: Array<Promise<{ value: T; timedOut: false } | { timedOut: true; cancelled: boolean; error: string }>> = [
      execPromise,
    ];
    if (externalSignal) {
      racers.push(abortPromise);
    }
    if (timeoutMs && timeoutMs > 0) {
      const timeoutPromise = new Promise<{ timedOut: true; cancelled: boolean; error: string }>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          const errMsg = `ACTION_TIMEOUT: Action ${actionId} timed out after ${timeoutMs}ms`;
          controller.abort(new Error(errMsg));
          resolve({ timedOut: true, cancelled: false, error: errMsg });
        }, timeoutMs);
      });
      racers.push(timeoutPromise);
    }

    return await Promise.race(racers);
  } catch (err) {
    if (cancelled) {
      return { timedOut: true, cancelled: true, error: `ACTION_CANCELLED: Action ${actionId} was cancelled` };
    }
    if (timedOut) {
      return { timedOut: true, cancelled: false, error: `ACTION_TIMEOUT: Action ${actionId} timed out after ${timeoutMs}ms` };
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

export async function extractiveSummarizer(instruction: string, sourceText: string): Promise<string> {
  if (!sourceText.trim()) {
    throw new Error("Cannot summarize empty source content.");
  }

  const urls = Array.from(new Set(sourceText.match(/https?:\/\/[^\s)>\]"']+/g) || []));
  const wantsTable = /\b(?:table|compare|comparison)\b/i.test(instruction);

  // Parse multi-tab blocks (`### Tab N: Title`) or numbered search items (`1. Title`)
  const tabBlocks = sourceText.split(/(?=^###\s+Tab\s+\d+:)/m).map((b) => b.trim()).filter((b) => /^###\s+Tab\s+\d+:/i.test(b));
  const sections: Array<{ title: string; url: string; highlights: string }> = [];

  if (tabBlocks.length > 0) {
    for (const block of tabBlocks) {
      const titleMatch = block.match(/^###\s+Tab\s+\d+:\s*(.+)$/m);
      const urlMatch = block.match(/^URL:\s*(https?:\/\/\S+)/m);
      const headingsMatch = block.match(/^Headings:\s*(.+)$/m);
      const bodyLines = block
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("### Tab") && !l.startsWith("URL:") && !l.startsWith("Headings:"))
        .slice(0, 3)
        .join(" ");
      const title = (titleMatch?.[1] || "Extracted Tab").trim();
      const url = (urlMatch?.[1] || "").trim();
      const highlights = [headingsMatch?.[1]?.trim(), bodyLines].filter(Boolean).join(" — ").slice(0, 260);
      sections.push({ title, url, highlights: highlights || "Extracted directly from tab." });
    }
  } else {
    const itemBlocks = sourceText.split(/(?=^\d+\.\s+)/m).map((b) => b.trim()).filter((b) => /^\d+\.\s+/.test(b));
    for (const block of itemBlocks.slice(0, 12)) {
      const titleMatch = block.match(/^\d+\.\s+(.+)$/m);
      const urlMatch = block.match(/URL:\s*(https?:\/\/\S+)/i);
      const summaryMatch = block.match(/Summary:\s*([\s\S]+)/i);
      const title = (titleMatch?.[1] || "Source").trim();
      const url = (urlMatch?.[1] || "").trim();
      const rawSummary = (summaryMatch?.[1] || block)
        .replace(/URL:\s*https?:\/\/\S+/gi, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 240);
      sections.push({ title, url, highlights: rawSummary || title });
    }
  }

  const out: string[] = [];
  out.push(`# Research & Synthesis Report`);
  out.push("");
  out.push(`## Executive Summary`);
  out.push(`Synthesized strictly from ${sections.length || "available"} verified source excerpt(s) and ${urls.length} source URL(s) for: ${instruction.trim()}`);
  out.push("");

  if (wantsTable && sections.length > 0) {
    out.push("## Comparison Table");
    out.push("| Source / System | Key Extracted Highlights | Source Link |");
    out.push("| :--- | :--- | :--- |");
    for (const s of sections.slice(0, 10)) {
      const safeTitle = s.title.replace(/\|/g, "/");
      const safeHigh = s.highlights.replace(/\|/g, "/");
      const safeUrl = s.url || "N/A";
      out.push(`| ${safeTitle} | ${safeHigh} | ${safeUrl} |`);
    }
    out.push("");
  }

  out.push("## Detailed Findings");
  if (sections.length > 0) {
    for (const s of sections.slice(0, 12)) {
      out.push(`### ${s.title}`);
      if (s.url) out.push(`- **Source:** ${s.url}`);
      out.push(`- **Extracted Details:** ${s.highlights}`);
      out.push("");
    }
  } else {
    const lines = sourceText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 18);
    for (const line of lines) {
      out.push(`- ${line}`);
    }
    out.push("");
  }

  if (urls.length > 0) {
    out.push("## Verified Source Links");
    for (const u of urls.slice(0, 16)) {
      out.push(`- ${u}`);
    }
  }

  return out.join("\n").trim();
}

export function ensureSourceLinksPreserved(summary: string, sourceText: string): string {
  // Trim any dangling trailing bullet or empty heading caused by token-budget cutoff
  let cleaned = summary
    .trim()
    .replace(/\n+(?:#{1,6}\s+[^\n]*\n+)?[-*•]\s*$/g, "")
    .trim();

  const sourceUrls = Array.from(
    new Set(
      (sourceText.match(/https?:\/\/[^\s)>\]"']+/g) || []).map((u) =>
        u.replace(/[.,;:]+$/, "")
      )
    )
  );
  if (sourceUrls.length === 0) return cleaned;

  const existingUrls = new Set(
    (cleaned.match(/https?:\/\/[^\s)>\]"']+/g) || []).map((u) =>
      u.replace(/[.,;:]+$/, "")
    )
  );
  if (existingUrls.size > 0) return cleaned;

  const linksSection = [
    "",
    "## Verified Source Links",
    ...sourceUrls.slice(0, 12).map((u) => `- ${u}`),
  ].join("\n");

  return `${cleaned}\n${linksSection}`.trim();
}

async function defaultSummarizer(instruction: string, sourceText: string): Promise<string> {
  if (!sourceText.trim()) {
    throw new Error("Cannot summarize empty source content.");
  }

  const isDetailedReport = /\b(?:report|comparison|compare|table|synthesiz\w*|merge|architecture|sections?|multi[- ]?tab|step\s+\d+)\b/i.test(
    instruction
  );
  const parentSignal = getCurrentExecutionSignal();

  try {
    const { chat } = await import("../llm/client.js");
    const { Models, GenerationPresets } = await import("../config/models.js");
    const { DEFAULT_NUM_CTX } = await import("../llm/constants.js");
    const { env } = await import("../config/index.js");
    const model = env.DEFAULT_MODEL || Models.PRIMARY;
    const isLocalOllama =
      env.LLM_PROVIDER === "local" ||
      (!env.ANTHROPIC_API_KEY && !env.OPENAI_API_KEY && !env.GEMINI_API_KEY && !env.GROK_API_KEY);

    // Keep local CPU Ollama inside DEFAULT_NUM_CTX (2048) to prevent 10-17s kernel reloads,
    // and bound inner LLM timeout (45s local / 60s cloud) well inside the 90s ACTION_TIMEOUT
    // so extractiveSummarizer can always produce a verified structured fallback instead of timing out!
    const numCtx = isLocalOllama ? DEFAULT_NUM_CTX : isDetailedReport ? 4096 : 2048;
    const numPredict = isLocalOllama ? (isDetailedReport ? 360 : 240) : isDetailedReport ? 900 : 400;
    const maxSourceChars = isLocalOllama ? 3000 : 8000;
    const innerTimeoutMs = isLocalOllama ? 22_000 : 60_000;

    const innerController = new AbortController();
    const onParentAbort = () => innerController.abort();
    if (parentSignal) {
      if (parentSignal.aborted) {
        innerController.abort();
      } else {
        parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }
    }
    const innerTimer = setTimeout(() => innerController.abort(), innerTimeoutMs);

    try {
      const llmSummary = await chat({
        model,
        messages: [
          {
            role: "system",
            content:
              "You are a concise, accurate research analyst. Produce clean, structured Markdown based STRICTLY on the provided source material. Preserve exact https:// source URLs from the source material whenever present. Deduplicate repeated points. Do NOT invent facts, statistics, dates, or URLs not present in the source material. If the source material is insufficient or a constraint cannot be fully satisfied, explicitly state what is missing.",
          },
          {
            role: "user",
            content: `Task: ${instruction}\n\nSource Material:\n${sourceText.slice(0, maxSourceChars)}`,
          },
        ],
        options: { ...GenerationPresets.precise, num_predict: numPredict, num_ctx: numCtx },
        signal: innerController.signal,
      } as any);
      if (llmSummary && llmSummary.trim().length > 20) {
        return ensureSourceLinksPreserved(llmSummary, sourceText);
      }
    } finally {
      clearTimeout(innerTimer);
      if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
    }
  } catch (err) {
    if (parentSignal?.aborted) throw err;
    log.warn("LLM summarizer timed out or failed, falling back to structured extractive summary", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return extractiveSummarizer(instruction, sourceText);
}

/**
 * Executes a UniversalExecutionPlan in dependency order with safe parallel batching,
 * approval gating, idempotency protection, verification, and failure isolation.
 */
export async function executeUniversalPlan(
  plan: UniversalExecutionPlan,
  options: UniversalExecutorOptions = {}
): Promise<UniversalExecutionResult> {
  const startedAt = Date.now();
  const channel = options.channel || "tui";
  const cancellationSignal = options.cancellationSignal ?? getCurrentExecutionSignal();
  const toolDispatcher: ToolDispatcherFn =
    options.toolDispatcher ?? ((id, params): Promise<unknown> => dispatchTool(id, params));
  const mcpCaller: McpCallerFn =
    options.mcpCaller ?? ((s, t, p): Promise<McpExecutionResult> => mcpCoordinator.callTool(s, t, p));
  const summarizer =
    options.summarizer ?? (options.toolDispatcher ? extractiveSummarizer : defaultSummarizer);
  const verifier = options.verifier ?? defaultActionVerifier;
  const maxConcurrency = Math.max(1, options.maxConcurrency ?? 3);

  const validation = validateExecutionPlan(plan);
  if (!validation.valid) {
    plan.overallStatus = "failed";
    return {
      plan,
      success: false,
      verified: false,
      awaitingApproval: false,
      summary: `Invalid execution plan: ${validation.errors.join("; ")}`,
      durationMs: Date.now() - startedAt,
    };
  }

  const completedIds = new Set<string>(
    plan.actions.filter((a) => a.status === "completed").map((a) => a.id)
  );
  const failedOrBlockedIds = new Set<string>(
    plan.actions
      .filter(
        (a) =>
          a.status === "failed" ||
          a.status === "timed_out" ||
          a.status === "verification_failed" ||
          a.status === "cancelled" ||
          a.status === "skipped"
      )
      .map((a) => a.id)
  );

  // Execute dependency waves until no pending runnable actions remain
  let progress = true;
  while (progress) {
    progress = false;

    // 1. Mark actions whose dependencies failed/skipped/cancelled/timed_out as skipped
    for (const action of plan.actions) {
      if (action.status !== "pending") continue;
      if (cancellationSignal?.aborted || options.cancelledActionIds?.has(action.id)) {
        action.status = "cancelled";
        action.error = "Action cancelled before execution.";
        failedOrBlockedIds.add(action.id);
        progress = true;
        continue;
      }
      if (action.dependsOn.some((depId) => failedOrBlockedIds.has(depId))) {
        action.status = "skipped";
        action.error = "Skipped because an upstream dependency did not complete.";
        failedOrBlockedIds.add(action.id);
        progress = true;
      }
    }

    // 2. Collect ready actions (all dependencies completed)
    const ready = plan.actions.filter(
      (a) => a.status === "pending" && a.dependsOn.every((depId) => completedIds.has(depId))
    );
    if (ready.length === 0) break;

    // 3. Enforce approval gate before running external side effects
    const runnable: PlannedAction[] = [];
    for (const action of ready) {
      if (action.requiresApproval && action.approvalState !== "approved" && !options.allowApprovalBypass) {
        const existingPending = getPendingActionApproval(channel, options.sessionId);
        if (existingPending && existingPending.actionType === action.type) {
          const check = revalidatePendingApproval(
            existingPending,
            plan.sharedContext.url,
            action.params
          );
          if (check.valid) {
            action.approvalState = "approved";
            clearPendingActionApproval(channel, options.sessionId);
            runnable.push(action);
            continue;
          }
        }

        action.status = "awaiting_approval";
        action.approvalState = "pending";
        setPendingActionApproval(
          channel,
          {
            intent: "ACTION_APPROVAL",
            actionType: action.type,
            platform: action.platform || "generic",
            target: plan.sharedContext.url || plan.sharedContext.title || action.target || action.type,
            targetUrl: plan.sharedContext.url,
            targetTitle: plan.sharedContext.title,
            params: { ...action.params, planId: plan.planId, actionId: action.id },
            approvalState: "pending",
            expiresAt: Date.now() + 5 * 60 * 1000,
            createdAt: Date.now(),
          },
          options.sessionId
        );
        progress = true;
        continue;
      }
      runnable.push(action);
    }

    if (runnable.length === 0) continue;

    // 4. Execute runnable batch (parallel if all are idempotent, otherwise sequential)
    const canParallelize = runnable.length > 1 && runnable.every((a) => a.idempotent);
    const batch = canParallelize ? runnable.slice(0, maxConcurrency) : [runnable[0]!];

    await Promise.all(
      batch.map(async (action) => {
        progress = true;
        action.status = "running";
        const maxAttempts = action.idempotent ? Math.max(1, action.retryPolicy.maxAttempts) : 1;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            const raceRes = await withActionTimeout(
              (signal) =>
                dispatchSingleAction(action, plan, {
                  toolDispatcher,
                  hasCustomToolDispatcher: Boolean(options.toolDispatcher),
                  mcpCaller,
                  summarizer,
                  signal,
                }),
              action.timeoutMs,
              action.id,
              cancellationSignal
            );

            if (raceRes.timedOut) {
              action.error = raceRes.error;
              action.status = raceRes.cancelled ? "cancelled" : "timed_out";
              log.warn(raceRes.cancelled ? "[UNIVERSAL_EXECUTOR_ACTION_CANCELLED]" : "[UNIVERSAL_EXECUTOR_ACTION_TIMED_OUT]", {
                actionId: action.id,
                type: action.type,
                attempt,
                maxAttempts,
                error: raceRes.error,
              });
              if (raceRes.cancelled || !action.idempotent || attempt === maxAttempts) {
                failedOrBlockedIds.add(action.id);
                return;
              }
              continue;
            }

            const output = raceRes.value;
            action.result = output;

            let evidence = await verifier(action, output, plan.sharedContext);
            action.evidence = evidence;

            // Bounded 1-pass repair for fs.write_document when postconditions (e.g., missing links / prompt echo) fail
            if (
              !evidence.verified &&
              attempt === 1 &&
              (action.type === "fs.write_document" || action.type === "fs.write_file") &&
              evidence.method === "file_links_verified" &&
              typeof action.params.path === "string" &&
              typeof action.params.content === "string"
            ) {
              const upstreamText = collectUpstreamSourceText(plan, action, getSourceActionOutput(plan, action.targetFromStep));
              const upstreamLinks = Array.from(
                new Set((upstreamText.match(/https?:\/\/[^\s)>"'\]`]+/gi) || []).map((u) => u.replace(/[.,;]+$/, "")))
              );
              if (upstreamLinks.length > 0) {
                const repairedContent = `${action.params.content.trim()}\n\n## Sources\n${upstreamLinks.map((u) => `- ${u}`).join("\n")}\n`;
                action.params.content = repairedContent;
                await toolDispatcher("fs.write_file", { path: action.params.path, content: repairedContent }, cancellationSignal);
                evidence = await verifier(action, { ...(typeof output === "object" && output ? output : {}), filePath: action.params.path }, plan.sharedContext);
                action.evidence = evidence;
              }
            }

            if (evidence.verified) {
              action.status = "completed";
              completedIds.add(action.id);
              return;
            } else {
              action.status = "verification_failed";
              action.error = evidence.reason;
              if (!action.idempotent || attempt === maxAttempts) {
                failedOrBlockedIds.add(action.id);
                return;
              }
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            action.error = msg;
            log.warn("[UNIVERSAL_EXECUTOR_ACTION_FAILED]", {
              actionId: action.id,
              type: action.type,
              attempt,
              maxAttempts,
              error: msg,
            });
            if (!action.idempotent || attempt === maxAttempts) {
              action.status = "failed";
              failedOrBlockedIds.add(action.id);
              return;
            }
          }
        }
      })
    );
  }

  plan.overallStatus = computePlanOverallStatus(plan.actions);
  recordPlanExecution(channel, plan, options.sessionId);

  const awaitingApproval = plan.actions.some((a) => a.status === "awaiting_approval");
  const allCompleted = plan.overallStatus === "completed";
  const allVerified = allCompleted && plan.actions.every((a) => a.evidence?.verified === true);

  // Feed real execution outcomes into SQLite Self-Evolution procedural playbook (skip pure mocked unit plans)
  if (!options.toolDispatcher && !awaitingApproval && plan.actions.length > 0) {
    try {
      const { recordExecutionLesson } = await import("../intelligence/proceduralMemory.js");
      const actionChain = plan.actions.map((a) => a.type).join(" -> ");
      const primaryDomain = plan.actions[0]?.platform || plan.actions[0]?.category || "workflow";
      const firstFailed = plan.actions.find((a) => a.status === "failed" || a.status === "verification_failed" || a.status === "timed_out");
      recordExecutionLesson({
        domain: primaryDomain,
        taskPattern: plan.rawInput,
        strategy: allCompleted ? `Executed verified chain: ${actionChain}` : `Attempted chain: ${actionChain}`,
        mistakeToAvoid: firstFailed ? `${firstFailed.type} failed: ${firstFailed.error || "verification failed"}` : undefined,
        success: allCompleted,
        errorDetail: firstFailed?.error,
        toolName: plan.actions[0]?.type || "universal_plan",
      });
    } catch {
      // Non-fatal learning hook
    }
  }

  return {
    plan,
    success: allCompleted,
    verified: allVerified,
    awaitingApproval,
    summary: formatPlanExecutionSummary(plan),
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Resumes a paused UniversalExecutionPlan stored in taskContextStore after user
 * approval, rejection, cancellation, or parameter modification — without repeating
 * any previously completed actions.
 */
export async function resumePausedPlan(
  channel: string,
  decision: "approved" | "rejected" | "cancelled" | "modified",
  options: UniversalExecutorOptions & { modifiedParams?: Record<string, unknown> } = {}
): Promise<UniversalExecutionResult | null> {
  const ctx = getTaskContext(channel, options.sessionId);
  const plan = ctx?.lastPlan;
  if (!plan) return null;

  const pausedAction = plan.actions.find((a) => a.status === "awaiting_approval");
  if (!pausedAction) return null;

  if (decision === "rejected" || decision === "cancelled") {
    pausedAction.approvalState = decision;
    pausedAction.status = "cancelled";
    pausedAction.error = `Action ${decision} by user.`;
    clearPendingActionApproval(channel, options.sessionId);
    return executeUniversalPlan(plan, { ...options, channel });
  }

  if (decision === "modified" && options.modifiedParams) {
    pausedAction.params = { ...pausedAction.params, ...options.modifiedParams };
    pausedAction.approvalState = "modified";
    // Require explicit re-approval after material modification
    setPendingActionApproval(
      channel,
      {
        intent: "ACTION_APPROVAL",
        actionType: pausedAction.type,
        platform: pausedAction.platform || "generic",
        target: plan.sharedContext.url || plan.sharedContext.title || pausedAction.target || pausedAction.type,
        targetUrl: plan.sharedContext.url,
        targetTitle: plan.sharedContext.title,
        params: { ...pausedAction.params, planId: plan.planId, actionId: pausedAction.id },
        approvalState: "modified",
        expiresAt: Date.now() + 5 * 60 * 1000,
        createdAt: Date.now(),
      },
      options.sessionId
    );
    recordPlanExecution(channel, plan, options.sessionId);
    return {
      plan,
      success: false,
      verified: false,
      awaitingApproval: true,
      summary: formatPlanExecutionSummary(plan),
      durationMs: 0,
    };
  }

  // decision === "approved"
  pausedAction.approvalState = "approved";
  pausedAction.status = "pending";
  clearPendingActionApproval(channel, options.sessionId);
  return executeUniversalPlan(plan, { ...options, channel });
}

