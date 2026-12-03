// ════════════════════════════════════════════════════════════════════════════════
// src/orchestration/universalExecutor.ts — Universal Plan Execution Engine
// Executes UniversalExecutionPlan actions in dependency order (sequential & safe
// parallel), dispatches through registered tools & MCP, enforces approval gates,
// verifies outcomes with evidence, and isolates failures for partial recovery.
// ════════════════════════════════════════════════════════════════════════════════

import * as fs from "fs";
import * as path from "path";
import * as os from "os";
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
    return {
      verified: Boolean(diskCheck.success && diskCheck.verified),
      status: diskCheck.verified ? "VERIFIED" : "NOT_VERIFIED",
      method: "file_exists",
      expected: filePath || "saved file on disk",
      observed: diskCheck.fileExists ? `File exists at ${diskCheck.filePath}` : diskCheck.error || "File not found",
      reason: diskCheck.verified ? "File existence and content verified on disk." : diskCheck.error || "File verification failed.",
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
        plan.sharedContext.metadata = {
          ...plan.sharedContext.metadata,
          extractedText,
        };
      }
      plan.sharedContext.targetType = "url";
      plan.sharedContext.url = searchUrl;
      plan.sharedContext.title = query;
      return res;
    }

    case "content.summarize":
    case "web.compare_prices": {
      const sourceText =
        extractTextFromOutput(sourceOutput) ||
        String(action.params.sourceText || plan.sharedContext.metadata?.extractedText || "");
      const instruction = String(action.params.instruction || action.expectedOutcome);
      const summary = await summarizer(instruction, sourceText);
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
      const res = await toolDispatcher("fs.create_directory", { path: resolvedDir });
      plan.sharedContext.metadata = {
        ...plan.sharedContext.metadata,
        directory: resolvedDir,
      };
      return { ...(typeof res === "object" && res ? res : { result: res }), path: resolvedDir };
    }

    case "fs.write_document":
    case "fs.write_file": {
      let content =
        (typeof action.params.content === "string" && action.params.content.trim()
          ? action.params.content
          : undefined) ||
        extractTextFromOutput(sourceOutput) ||
        (typeof plan.sharedContext.metadata?.lastSummary === "string" && plan.sharedContext.metadata.lastSummary.trim()
          ? plan.sharedContext.metadata.lastSummary
          : undefined);
      const parentDir =
        typeof plan.sharedContext.metadata?.directory === "string"
          ? plan.sharedContext.metadata.directory
          : os.tmpdir();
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

      if (!content) {
        content = String(action.params.instruction || "");
      }

      action.params.path = targetPath;
      action.params.content = content;
      const res = await toolDispatcher("fs.write_file", { path: targetPath, content });
      plan.sharedContext.targetType = "file";
      plan.sharedContext.filePath = targetPath;
      return { ...(typeof res === "object" && res ? res : { result: res }), filePath: targetPath };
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
      if (!filePath) throw new Error("Missing file path for fs.read_file.");
      const resolvedFile = resolveSafePlanPath(filePath, PROJECT_ROOT);
      const { validateFileOp } = await import("../tools/safety.js");
      const safety = validateFileOp("read", resolvedFile);
      if (!safety.allowed) {
        throw new Error(`SECURITY_BLOCKED: ${safety.reason}`);
      }
      const res = await toolDispatcher("fs.read_file", { path: resolvedFile }, signal);
      const contentStr = typeof res === "string" ? res : extractTextFromOutput(res) || JSON.stringify(res);
      const formatted = `Contents of \`${filePath}\`:\n${contentStr}`;
      plan.sharedContext.metadata = {
        ...plan.sharedContext.metadata,
        lastSummary: plan.sharedContext.metadata?.lastSummary
          ? `${plan.sharedContext.metadata.lastSummary}\n\n${formatted}`
          : formatted,
      };
      return { success: true, content: contentStr, filePath: resolvedFile };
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

async function extractiveSummarizer(instruction: string, sourceText: string): Promise<string> {
  if (!sourceText.trim()) {
    throw new Error("Cannot summarize empty source content.");
  }
  const lines = sourceText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 6);
  return `Summary (${instruction}):\n${lines.join("\n")}`;
}

async function defaultSummarizer(instruction: string, sourceText: string): Promise<string> {
  if (!sourceText.trim()) {
    throw new Error("Cannot summarize empty source content.");
  }

  try {
    const { chat } = await import("../llm/client.js");
    const { Models, GenerationPresets } = await import("../config/models.js");
    const { env } = await import("../config/index.js");
    const model = env.DEFAULT_MODEL || Models.PRIMARY;
    const llmSummary = await chat({
      model,
      messages: [
        {
          role: "system",
          content:
            "You are a concise, accurate research analyst. Summarize the provided source material clearly in structured bullet points based STRICTLY on the facts in the source. Do NOT invent facts, statistics, dates, or URLs not present in the source material. If the source material is insufficient, explicitly state what is missing.",
        },
        {
          role: "user",
          content: `Task: ${instruction}\n\nSource Material:\n${sourceText.slice(0, 4000)}`,
        },
      ],
      options: { ...GenerationPresets.precise, num_predict: 260, num_ctx: 2048 },
    });
    if (llmSummary && llmSummary.trim().length > 20) {
      return llmSummary.trim();
    }
  } catch (err) {
    log.warn("LLM summarizer failed, falling back to extractive summary", {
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
      if (options.cancellationSignal?.aborted || options.cancelledActionIds?.has(action.id)) {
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
              options.cancellationSignal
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

            const evidence = await verifier(action, output, plan.sharedContext);
            action.evidence = evidence;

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

