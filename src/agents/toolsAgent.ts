// ════════════════════════════════════════════════════════════════════════════════
// src/agents/toolsAgent.ts — n8n-Style Universal ToolsAgent Loop for Local Ollama
// Implements a unified ReAct / ToolsAgent execution loop using native Ollama
// `tools` schemas (10 high-level "Workflow-as-a-Tool" Super-Tools), scratchpad
// memory accumulation, loop prevention, workspace path-traversal protection,
// human-in-the-loop approval gating, and natural clarification instead of
// dead-end regex errors.
// ════════════════════════════════════════════════════════════════════════════════

import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import {
  chatWithTools,
  type ChatMessage,
  type ToolSchemaDefinition,
} from "@llm/client.js";
import { env, PROJECT_ROOT } from "@config/index.js";
import { Models } from "@config/models.js";
import { CREATER_AI_IDENTITY } from "@config/identity.js";
import { createLogger } from "@utils/logger.js";
import { addMessage, getChannelChatHistory } from "@memory/shortTerm.js";
import { setPendingActionApproval } from "../conversation/pendingIntentStore.js";
import { getTaskContext, setActiveTarget } from "../conversation/taskContextStore.js";
import { dispatchTool } from "../tools/dispatcher.js";
import { openUrl, openApp } from "../tools/laptop/launcher.js";
import { validateFileOp } from "../tools/safety.js";
import {
  recordExecutionLesson,
  retrieveRelevantLessons,
  formatLessonsForPrompt,
} from "../intelligence/proceduralMemory.js";

const log = createLogger("agents/toolsAgent");

// ─── 10 Compact High-Level "Workflow-as-a-Tool" Schemas ──────────────────────────
export const TOOLS_AGENT_SCHEMAS: ToolSchemaDefinition[] = [
  {
    type: "function",
    function: {
      name: "open_website",
      description: "Open a website URL or domain (e.g. https://aihireflow.in or https://github.com) in the browser.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Full URL or domain name to open (e.g. https://aihireflow.in)" },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_research",
      description: "Search the live web (DuckDuckGo + Wikipedia) for up-to-date facts, docs, or news.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Clear search query" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "youtube_action",
      description: "Search or play a video/song on YouTube, or prepare a comment on a video.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", description: "YouTube action", enum: ["play", "search", "comment"] },
          query: { type: "string", description: "Song, video, or channel name" },
          comment: { type: "string", description: "Optional comment text (requires user approval before posting)" },
        },
        required: ["action", "query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "open_app",
      description: "Open a desktop application on Windows (e.g. notepad, chrome, calculator, vscode, paint, explorer).",
      parameters: {
        type: "object",
        properties: {
          app_name: { type: "string", description: "Application name to launch" },
        },
        required: ["app_name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_and_save_app",
      description: "Open a desktop editor (notepad, word, vscode), write content directly into it, and optionally save the file.",
      parameters: {
        type: "object",
        properties: {
          app_name: { type: "string", description: "Target editor (notepad, word, vscode)" },
          content: { type: "string", description: "Exact text or code to write into the editor" },
          save_as: { type: "string", description: "Optional filename to save in Documents (e.g. hello_world.html)" },
        },
        required: ["app_name", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_task",
      description:
        "Run an autonomous browser workflow on any website (e.g. LinkedIn, WhatsApp Web, Instagram, GitHub, forms). Only call when the user has specified the exact website/app and concrete goal.",
      parameters: {
        type: "object",
        properties: {
          goal: { type: "string", description: "Concrete goal including platform, recipient/target, and exact action" },
          start_url: { type: "string", description: "Optional starting URL (e.g. https://web.whatsapp.com)" },
        },
        required: ["goal"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "file_tool",
      description: "Create folders, write files, read files, or list directories safely inside the workspace.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", description: "Filesystem operation", enum: ["create_dir", "write", "read", "list"] },
          path: { type: "string", description: "Relative workspace path (e.g. notes/hello.txt)" },
          content: { type: "string", description: "File content (required when action is 'write')" },
        },
        required: ["action", "path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "system_tool",
      description: "Inspect laptop system metrics (CPU/RAM/OS/battery), adjust volume, take a screenshot, or inspect active window.",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            description: "System action",
            enum: ["info", "volume_up", "volume_down", "volume_set", "mute", "unmute", "screenshot", "active_window"],
          },
          value: { type: "number", description: "Optional volume level 0-100 for volume_set" },
        },
        required: ["action"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "reminder_tool",
      description: "Create, list, or cancel user reminders.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", description: "Reminder action", enum: ["create", "list", "cancel"] },
          title: { type: "string", description: "Reminder title/message (for create or cancel)" },
          time: { type: "string", description: "Time expression like 'in 10 minutes' or '9:00 PM' (for create)" },
        },
        required: ["action"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "memory_tool",
      description: "Save a personal fact about the user or recall stored facts from long-term memory.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", description: "Memory action", enum: ["save", "recall"] },
          key: { type: "string", description: "Short fact label/key (for save)" },
          value: { type: "string", description: "Fact value to remember (for save)" },
          query: { type: "string", description: "Search query (for recall)" },
        },
        required: ["action"],
      },
    },
  },
];

export interface ToolsAgentRequest {
  input: string;
  channel: "tui" | "telegram" | "voice" | "web";
  sessionId?: string;
  model?: string;
  maxIterations?: number;
  onToken?: (token: string) => void;
  /** Optional custom tool executor for isolated unit/mocked testing */
  toolExecutor?: (name: string, args: Record<string, unknown>) => Promise<ToolExecutionOutcome>;
}

export interface ToolExecutionOutcome {
  success: boolean;
  output: string;
  requiresApproval?: boolean;
  approvalPrompt?: string;
  error?: string;
}

export interface ToolsAgentResult {
  success: boolean;
  response: string;
  iterations: number;
  toolsUsed: Array<{ name: string; args: Record<string, unknown>; success: boolean }>;
  awaitingApproval: boolean;
}

function isWithinRoot(candidatePath: string, rootPath: string): boolean {
  const rel = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveWorkspaceSafePath(rawPath: string): string {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) {
    throw new Error("PATH_VALIDATION_ERROR: Path is empty.");
  }
  const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(PROJECT_ROOT, trimmed);
  if (!path.isAbsolute(trimmed) && !isWithinRoot(resolved, PROJECT_ROOT)) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: Relative path "${rawPath}" escapes workspace boundary.`);
  }
  return resolved;
}

function normalizeUrl(raw: string): string {
  const cleaned = raw.trim().replace(/[.!?]+$/, "");
  if (/^https?:\/\//i.test(cleaned)) return cleaned;
  return `https://${cleaned}`;
}

function isExternalMessagingOrSideEffect(goal: string): boolean {
  return /\b(send\s+(?:a\s+)?message|message|dm|text|post|publish|comment|submit|buy|purchase|checkout|delete|remove|transfer|pay)\b/i.test(
    goal
  );
}

function hasConcretePlatformOrUrl(input: string): boolean {
  return /\b(whatsapp|instagram|insta|telegram|linkedin|twitter|facebook|discord|slack|gmail|email|youtube|reddit|github|spotify|amazon|flipkart|x\.com)\b|https?:\/\/|[a-z0-9-]+\.[a-z]{2,}/i.test(
    input
  );
}

function isVagueMessagingCapabilityQuestion(input: string): boolean {
  const asksMessaging =
    /\b(?:send\s+(?:a\s+)?message|message|dm|text)\b/i.test(input) &&
    /\b(?:someone|anybody|anyone|a\s+person|somebody|an\s+app|which\s+i\s+tell|app\s+i\s+tell)\b/i.test(input);
  return asksMessaging && !hasConcretePlatformOrUrl(input);
}

async function executeSuperTool(
  name: string,
  args: Record<string, unknown>,
  ctx: { channel: string; sessionId?: string; userInput?: string }
): Promise<ToolExecutionOutcome> {
  try {
    switch (name) {
      case "open_website": {
        const rawUrl = String(args.url || "").trim();
        if (!rawUrl || !/[a-z0-9-]+\.[a-z]{2,}/i.test(rawUrl)) {
          return { success: false, output: "", error: "Invalid or missing website URL. Ask the user for the exact website." };
        }
        const url = normalizeUrl(rawUrl);
        await openUrl(url);
        setActiveTarget(ctx.channel, { targetType: "url", url, verified: true }, ctx.sessionId);
        return { success: true, output: `Opened ${url} in the browser.` };
      }

      case "web_research": {
        const query = String(args.query || "").trim();
        if (!query) return { success: false, output: "", error: "Missing search query." };
        const res = (await dispatchTool("web.search", { query, maxResults: 5 })) as {
          success?: boolean;
          text?: string;
        };
        if (!res?.success || !res.text) {
          return { success: false, output: "", error: `No web results found for "${query}".` };
        }
        return { success: true, output: res.text.slice(0, 2200) };
      }

      case "youtube_action": {
        const action = String(args.action || "play") as "play" | "search" | "comment";
        const query = String(args.query || "").trim();
        const comment = typeof args.comment === "string" ? args.comment.trim() : undefined;
        if (!query) return { success: false, output: "", error: "Missing YouTube query." };

        if (action === "comment" || comment) {
          setPendingActionApproval(
            ctx.channel,
            {
              intent: "ACTION_APPROVAL",
              actionType: "youtube.comment",
              platform: "youtube",
              target: query,
              targetTitle: query,
              params: { commentText: comment || "" },
              approvalState: "pending",
              createdAt: Date.now(),
              expiresAt: Date.now() + 5 * 60 * 1000,
            },
            ctx.sessionId
          );
          return {
            success: true,
            requiresApproval: true,
            approvalPrompt: `⏸️ I'm ready to post the comment "${comment || ""}" on YouTube for "${query}". Reply "yes" or "approve" to publish, or "cancel" to abort.`,
            output: "Awaiting user approval before posting YouTube comment.",
          };
        }

        const out = await dispatchTool("computer.play_youtube", {
          query,
          action: action === "search" ? "search" : "play",
          selection: "first",
        });
        return { success: true, output: typeof out === "string" ? out : JSON.stringify(out).slice(0, 800) };
      }

      case "open_app": {
        const appName = String(args.app_name || "").trim();
        if (!appName) return { success: false, output: "", error: "Missing app_name." };
        const webAppMap: Record<string, string> = {
          instagram: "https://www.instagram.com/",
          instragram: "https://www.instagram.com/",
          insta: "https://www.instagram.com/",
          whatsapp: "https://web.whatsapp.com/",
          linkedin: "https://www.linkedin.com/",
          linkedln: "https://www.linkedin.com/",
          youtube: "https://www.youtube.com/",
          twitter: "https://x.com/",
          x: "https://x.com/",
          facebook: "https://www.facebook.com/",
          gmail: "https://mail.google.com/",
          github: "https://github.com/",
          reddit: "https://www.reddit.com/",
          telegram: "https://web.telegram.org/",
        };
        const mappedWebUrl = webAppMap[appName.toLowerCase()];
        if (mappedWebUrl) {
          await openUrl(mappedWebUrl);
          setActiveTarget(ctx.channel, { targetType: "url", url: mappedWebUrl, verified: true }, ctx.sessionId);
          return { success: true, output: `Opened ${appName} in Chrome (${mappedWebUrl}).` };
        }
        await openApp(appName);
        setActiveTarget(ctx.channel, { targetType: "app", app: appName.toLowerCase(), verified: true }, ctx.sessionId);
        return { success: true, output: `Launched ${appName}.` };
      }

      case "write_and_save_app": {
        const appName = String(args.app_name || "notepad").trim().toLowerCase();
        const content = String(args.content || "");
        const saveAs = typeof args.save_as === "string" && args.save_as.trim() ? args.save_as.trim() : undefined;
        if (!content.trim()) return { success: false, output: "", error: "Missing content to write." };

        await openApp(appName === "notes" ? "notepad" : appName);
        const { writeToDesktopApp, saveDesktopAppDocument, verifySavedDesktopFile } = await import(
          "../tools/laptop/desktopControl.js"
        );
        const { writeFileContent } = await import("../tools/laptop/fileSystem.js");

        const windowHint = appName === "notepad" ? "Notepad" : appName === "vscode" ? "Visual Studio Code" : appName;
        const writeRes = await writeToDesktopApp(windowHint, content);
        setActiveTarget(
          ctx.channel,
          { targetType: "app", app: appName, title: writeRes?.title || windowHint, metadata: { lastContent: content } },
          ctx.sessionId
        );

        if (saveAs) {
          const isHtml = /<!doctype\s+html|<html\b/i.test(content);
          const fileName = /\.[a-z0-9]{1,6}$/i.test(saveAs) ? saveAs : `${saveAs}${isHtml ? ".html" : ".txt"}`;
          const targetPath = path.isAbsolute(saveAs)
            ? path.resolve(saveAs)
            : path.join(os.homedir(), "Documents", fileName);
          await saveDesktopAppDocument({
            targetApp: windowHint,
            filePath: targetPath,
            expectedContent: content,
            overwrite: true,
          });
          let verify = verifySavedDesktopFile(targetPath, content);
          if (!verify.verified) {
            await writeFileContent(targetPath, content, false);
            verify = verifySavedDesktopFile(targetPath, content);
          }
          if (verify.verified) {
            setActiveTarget(
              ctx.channel,
              { targetType: "file", app: appName, filePath: targetPath, title: fileName, verified: true },
              ctx.sessionId
            );
            return {
              success: true,
              output: `Wrote content to ${windowHint} and saved verified file at ${targetPath}.`,
            };
          }
          return {
            success: false,
            output: `Wrote to ${windowHint}, but file save verification failed at ${targetPath}.`,
            error: verify.error || "Save verification failed",
          };
        }

        return {
          success: Boolean(writeRes?.success || (writeRes?.typedChars ?? 0) > 0),
          output: writeRes?.success
            ? `Wrote content directly into ${writeRes.title || windowHint}.`
            : `Attempted writing to ${windowHint}: ${writeRes?.error || "window unavailable"}`,
          ...(!writeRes?.success ? { error: writeRes?.error || "Window unavailable" } : {}),
        };
      }

      case "browser_task": {
        const goal = String(args.goal || "").trim();
        const startUrl = typeof args.start_url === "string" && args.start_url.trim() ? normalizeUrl(args.start_url) : undefined;
        if (!goal) {
          return { success: false, output: "", error: "Missing concrete goal for browser_task." };
        }
        // Reject hallucinated platform/recipient when the user never specified an app or recipient
        if (
          isExternalMessagingOrSideEffect(goal) &&
          ctx.userInput &&
          !hasConcretePlatformOrUrl(ctx.userInput) &&
          /\b(?:someone|anybody|anyone|an\s+app)\b/i.test(ctx.userInput)
        ) {
          return {
            success: false,
            output: "",
            error: "User did not specify which app/website, recipient, or message to send. Ask them clearly instead of guessing a platform.",
          };
        }
        // Human-in-the-loop gate before external messaging / side effects
        if (isExternalMessagingOrSideEffect(goal)) {
          setPendingActionApproval(
            ctx.channel,
            {
              intent: "ACTION_APPROVAL",
              actionType: "browser.autonomous_act",
              platform: startUrl || "browser",
              target: goal,
              targetUrl: startUrl,
              params: { goal, startUrl },
              approvalState: "pending",
              createdAt: Date.now(),
              expiresAt: Date.now() + 5 * 60 * 1000,
            },
            ctx.sessionId
          );
          return {
            success: true,
            requiresApproval: true,
            approvalPrompt: `⏸️ Before I execute this external browser action ("${goal}"), please confirm by replying "yes" or "approve" (or "cancel" to abort).`,
            output: "Awaiting user approval before external side-effect.",
          };
        }

        const res = (await dispatchTool("browser.autonomous_act", {
          goal,
          ...(startUrl ? { startUrl } : {}),
        })) as { success?: boolean; summary?: string; error?: string };
        return {
          success: Boolean(res?.success),
          output: res?.summary || JSON.stringify(res).slice(0, 1000),
          ...(!res?.success ? { error: res?.error || "Browser task failed" } : {}),
        };
      }

      case "file_tool": {
        const action = String(args.action || "");
        const rawPath = String(args.path || "").trim();
        if (!rawPath) return { success: false, output: "", error: "Missing file/directory path." };
        const safePath = resolveWorkspaceSafePath(rawPath);

        if (action === "create_dir") {
          const check = validateFileOp("write", safePath);
          if (!check.allowed) return { success: false, output: "", error: check.reason };
          await dispatchTool("fs.create_directory", { path: safePath });
          const exists = fs.existsSync(safePath);
          return {
            success: exists,
            output: exists ? `Directory verified at ${safePath}.` : `Directory creation could not be verified.`,
            ...(!exists ? { error: "Directory not found after create" } : {}),
          };
        }
        if (action === "write") {
          const check = validateFileOp("write", safePath);
          if (!check.allowed) return { success: false, output: "", error: check.reason };
          const content = String(args.content ?? "");
          await dispatchTool("fs.write_file", { path: safePath, content });
          const verified = fs.existsSync(safePath) && fs.readFileSync(safePath, "utf-8") === content;
          if (verified) {
            setActiveTarget(ctx.channel, { targetType: "file", filePath: safePath, verified: true }, ctx.sessionId);
          }
          return {
            success: verified,
            output: verified ? `File saved and verified at ${safePath} (${content.length} chars).` : `Write verification failed.`,
            ...(!verified ? { error: "File verification failed" } : {}),
          };
        }
        if (action === "read") {
          const check = validateFileOp("read", safePath);
          if (!check.allowed) return { success: false, output: "", error: check.reason };
          const text = (await dispatchTool("fs.read_file", { path: safePath })) as string;
          return { success: true, output: String(text).slice(0, 2000) };
        }
        if (action === "list") {
          const check = validateFileOp("read", safePath);
          if (!check.allowed) return { success: false, output: "", error: check.reason };
          const entries = (await dispatchTool("fs.list_directory", { path: safePath })) as Array<{
            name: string;
            isDirectory: boolean;
          }>;
          const summary = entries
            .slice(0, 30)
            .map((e) => `${e.isDirectory ? "[DIR]" : "[FILE]"} ${e.name}`)
            .join("\n");
          return { success: true, output: summary || "(empty directory)" };
        }
        return { success: false, output: "", error: `Unsupported file_tool action: ${action}` };
      }

      case "system_tool": {
        const action = String(args.action || "info");
        if (action === "info") {
          const info = (await dispatchTool("system.info", {})) as Record<string, any>;
          const batteryStr = info?.battery
            ? `${info.battery.percent}% (${info.battery.charging ? "charging" : "on battery"})`
            : "N/A";
          const formatted = `OS: ${info?.os || process.platform} | CPU: ${info?.cpu?.model || "CPU"} (${info?.cpu?.usage ?? 0}% usage, ${info?.cpu?.cores ?? "?"} cores) | RAM: ${info?.ram?.used || "?"} / ${info?.ram?.total || "?"} (${info?.ram?.usagePercent ?? 0}%) | Battery: ${batteryStr}`;
          return { success: true, output: formatted };
        }
        if (action === "screenshot") {
          const res = (await dispatchTool("system.screenshot", {})) as { filePath?: string; message?: string };
          return { success: true, output: res?.message || `Screenshot saved to ${res?.filePath || "disk"}.` };
        }
        if (action === "active_window") {
          const win = await dispatchTool("cua.active_window", {});
          return { success: true, output: JSON.stringify(win).slice(0, 600) };
        }
        if (action.startsWith("volume_") || action === "mute" || action === "unmute") {
          const direction =
            action === "volume_up"
              ? "up"
              : action === "volume_down"
                ? "down"
                : action === "volume_set"
                  ? "set"
                  : (action as "mute" | "unmute");
          const value = typeof args.value === "number" ? args.value : 10;
          const res = await dispatchTool("system.volume", { direction, value });
          return { success: true, output: typeof res === "string" ? res : `Volume action "${direction}" completed.` };
        }
        return { success: false, output: "", error: `Unsupported system_tool action: ${action}` };
      }

      case "reminder_tool": {
        const action = String(args.action || "list");
        if (action === "list") {
          const res = await dispatchTool("reminder.list", { channel: ctx.channel });
          return { success: true, output: JSON.stringify(res).slice(0, 1200) };
        }
        if (action === "cancel") {
          const res = await dispatchTool("reminder.cancel", { query: String(args.title || "") });
          return { success: true, output: JSON.stringify(res).slice(0, 600) };
        }
        if (action === "create") {
          const title = String(args.title || "").trim();
          const timeInput = String(args.time || "").trim();
          if (!title || !timeInput) {
            return {
              success: false,
              output: "",
              error: "Both title and time are required to create a reminder. Ask the user for the missing detail.",
            };
          }
          const res = (await dispatchTool("reminder.create", {
            title,
            timeInput,
            channel: ctx.channel,
          })) as { success?: boolean; message?: string; error?: string };
          return {
            success: Boolean(res?.success),
            output: res?.message || JSON.stringify(res),
            ...(!res?.success ? { error: res?.error || "Failed to create reminder" } : {}),
          };
        }
        return { success: false, output: "", error: `Unsupported reminder_tool action: ${action}` };
      }

      case "memory_tool": {
        const action = String(args.action || "recall");
        if (action === "save") {
          const key = String(args.key || "").trim();
          const value = String(args.value || "").trim();
          if (!key || !value) return { success: false, output: "", error: "Both key and value are required." };
          const { storeFact } = await import("../memory/longTerm.js");
          storeFact("fact", key, value);
          return { success: true, output: `Saved memory: ${key} = ${value}` };
        }
        const query = String(args.query || args.key || "").trim();
        const { searchFacts } = await import("../memory/longTerm.js");
        const facts = searchFacts(query);
        if (!facts || facts.length === 0) {
          return { success: true, output: `No stored facts matched "${query}".` };
        }
        return {
          success: true,
          output: facts
            .slice(0, 10)
            .map((f) => `- ${f.key}: ${f.value}`)
            .join("\n"),
        };
      }

      default:
        return { success: false, output: "", error: `Unknown tool "${name}".` };
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return { success: false, output: "", error: errMsg };
  }
}

function buildToolsAgentSystemPrompt(activeTargetSummary: string, learnedLessonsBlock = ""): string {
  return `You are Creater AI, an autonomous local AI assistant created by ${CREATER_AI_IDENTITY.creator}. Match the user's language naturally (English, Hinglish in Roman script, or Hindi).

Think step-by-step (Plan -> Act -> Verify -> Reflect):
- When the user asks for a concrete action (opening a website/app, searching the web, reading/writing/listing files or Notepad, checking CPU/RAM, setting reminders, or browser automation), call the matching tool directly instead of giving manual tutorial steps.
- If a tool call fails or returns unexpected output, diagnose WHY, do NOT repeat the same broken call, and switch to an alternate recovery tool or ask the user clearly.
- If the user asks what you can do or leaves out required details (like which app, recipient, or message text), ask one brief clarifying question without calling any tool or repeating instructions.
- Only confirm an action succeeded when a tool actually returned success=true in this turn. Keep replies short, natural, and accurate.${activeTargetSummary ? `\nCurrent target: ${activeTargetSummary}` : ""}${learnedLessonsBlock ? `\n\n${learnedLessonsBlock}` : ""}`;
}

function sanitizeToolsAgentOutput(raw: string): string {
  let cleaned = (raw || "").trim();
  // Strip accidental system-prompt rule echoes from small local models
  cleaned = cleaned
    .replace(/^(?:CORE OPERATING RULES[\s\S]*?(?=\n\n|$))\s*/i, "")
    .replace(/^(?:LEARNED EXPERIENCE \(from past runs\):[\s\S]*?(?=\n\n|$))\s*/i, "")
    .replace(/^(?:Think step-by-step \(Plan -> Act -> Verify -> Reflect\):[\s\S]*?(?=\n\n|$))\s*/i, "")
    .replace(/^(?:\d+\.\s+(?:USE TOOLS|ASK A SHORT CLARIFYING QUESTION|NEVER say|BE TRUTHFUL|Keep final answers)[^\n]*\n?)+/gim, "")
    .replace(/^Active Session Context:[^\n]*\n?/gim, "")
    .replace(/^Current target:[^\n]*\n?/gim, "")
    .trim();
  return cleaned;
}

/**
 * Runs the unified n8n-style ToolsAgent loop using native Ollama tool calling.
 * - Accumulates tool_calls + tool observations in scratchpad (prevents amnesia)
 * - Caps iterations via maxIterations (default 6)
 * - Blocks duplicate identical tool loops
 * - Pauses cleanly for human-in-the-loop approvals
 * - Persists final exchange to session-isolated shortTerm memory
 */
export async function runToolsAgent(req: ToolsAgentRequest): Promise<ToolsAgentResult> {
  // Fast clarification guard for vague messaging capability requests (prevents hallucinating WhatsApp/apps)
  if (!req.toolExecutor && isVagueMessagingCapabilityQuestion(req.input)) {
    const clarify =
      "Yes, I can help you send a message! Please tell me: (1) which app or website to open (e.g., WhatsApp Web, LinkedIn, Instagram), (2) who to send it to, and (3) what message you want me to send. I'll confirm with you before sending.";
    req.onToken?.(clarify);
    addMessage("user", req.input, req.channel, { intent: "tools_agent", sessionId: req.sessionId });
    addMessage("assistant", clarify, req.channel, { intent: "tools_agent", sessionId: req.sessionId });
    return {
      success: true,
      response: clarify,
      iterations: 1,
      toolsUsed: [],
      awaitingApproval: false,
    };
  }

  const maxIterations = Math.max(1, Math.min(req.maxIterations ?? 6, 10));
  const model = req.model || env.DEFAULT_MODEL || Models.PRIMARY;
  const executor =
    req.toolExecutor ??
    ((name, args) => executeSuperTool(name, args, { channel: req.channel, sessionId: req.sessionId, userInput: req.input }));

  const taskCtx = getTaskContext(req.channel, req.sessionId);
  const activeTargetSummary = taskCtx?.activeTarget
    ? [
        taskCtx.activeTarget.app ? `app=${taskCtx.activeTarget.app}` : "",
        taskCtx.activeTarget.filePath ? `file=${taskCtx.activeTarget.filePath}` : "",
        taskCtx.activeTarget.url ? `url=${taskCtx.activeTarget.url}` : "",
        taskCtx.activeTarget.title ? `title=${taskCtx.activeTarget.title}` : "",
      ]
        .filter(Boolean)
        .join(", ")
    : "";

  const recentHistory = getChannelChatHistory(req.channel, 6, req.sessionId).map((m) => ({
    role: (m.role === "user" || m.role === "assistant" ? m.role : "assistant") as "user" | "assistant",
    content: m.content.length > 400 ? `${m.content.slice(0, 400)}...` : m.content,
  }));

  const learnedLessonsBlock = req.toolExecutor
    ? ""
    : formatLessonsForPrompt(retrieveRelevantLessons(req.input, undefined, 3));

  const messages: ChatMessage[] = [
    { role: "system", content: buildToolsAgentSystemPrompt(activeTargetSummary, learnedLessonsBlock) },
    ...recentHistory,
    { role: "user", content: req.input },
  ];

  const toolsUsed: Array<{ name: string; args: Record<string, unknown>; success: boolean }> = [];
  const seenCalls = new Set<string>();
  let iterations = 0;
  let finalResponse = "";
  let awaitingApproval = false;

  for (let iter = 1; iter <= maxIterations; iter++) {
    iterations = iter;
    log.info("[TOOLS_AGENT_ITERATION]", { iter, maxIterations, model });

    const turn = await chatWithTools({
      model,
      messages,
      tools: TOOLS_AGENT_SCHEMAS,
      options: {
        temperature: 0.2,
        top_p: 0.85,
        num_ctx: 3072,
        num_predict: 380,
      },
    });

    // Case A: Final text response (clarification, direct answer, or post-tool synthesis)
    if (turn.finishReason === "stop" || turn.toolCalls.length === 0) {
      finalResponse = sanitizeToolsAgentOutput(turn.content);
      break;
    }

    // Case B: Execute requested tool call(s) and append observations to scratchpad
    messages.push({
      role: "assistant",
      content: turn.content || "",
      tool_calls: turn.toolCalls.map((tc) => ({
        function: { name: tc.name, arguments: tc.arguments },
      })),
    });

    for (const tc of turn.toolCalls) {
      const callKey = `${tc.name}:${JSON.stringify(tc.arguments)}`;
      if (seenCalls.has(callKey)) {
        log.warn("[TOOLS_AGENT_LOOP_BLOCKED]", { tool: tc.name });
        messages.push({
          role: "tool",
          tool_name: tc.name,
          content: JSON.stringify({
            success: false,
            error: `Duplicate call to "${tc.name}" with identical arguments blocked. Use a different step or give the final answer.`,
          }),
        });
        continue;
      }
      seenCalls.add(callKey);

      log.info("[TOOLS_AGENT_TOOL_CALL]", { tool: tc.name, args: tc.arguments });
      const outcome = await executor(tc.name, tc.arguments);
      toolsUsed.push({ name: tc.name, args: tc.arguments, success: outcome.success });

      if (outcome.requiresApproval) {
        awaitingApproval = true;
        finalResponse =
          outcome.approvalPrompt ||
          `⏸️ Approval required before executing "${tc.name}". Reply "yes" to proceed or "cancel" to abort.`;
        break;
      }

      messages.push({
        role: "tool",
        tool_name: tc.name,
        content: JSON.stringify({
          success: outcome.success,
          ...(outcome.output ? { output: outcome.output } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
          ...(!outcome.success
            ? {
                reflection:
                  "Tool failed. Diagnose the error, do NOT repeat the exact same call, and either try a different recovery tool/argument or explain the issue clearly.",
              }
            : {}),
        }),
      });
    }

    if (awaitingApproval) break;
  }

  if (!finalResponse) {
    const succeededTools = toolsUsed.filter((t) => t.success).map((t) => t.name);
    const failedTools = toolsUsed.filter((t) => !t.success).map((t) => t.name);
    if (succeededTools.length > 0 && failedTools.length === 0) {
      finalResponse = `Completed using: ${succeededTools.join(", ")}.`;
    } else if (failedTools.length > 0) {
      finalResponse = `Stopped after hitting iteration limit (${maxIterations}). Some tool calls failed: ${failedTools.join(", ")}. Please clarify or retry.`;
    } else {
      finalResponse = "Tell me clearly what you'd like me to do (for example, which app/site and what action), and I'll handle it right away!";
    }
  }

  if (!req.toolExecutor && !awaitingApproval && toolsUsed.length > 0) {
    try {
      const succeededTools = toolsUsed.filter((t) => t.success).map((t) => t.name);
      const failedTools = toolsUsed.filter((t) => !t.success).map((t) => t.name);
      const allSucceeded = failedTools.length === 0 && succeededTools.length > 0;
      const recovered = failedTools.length > 0 && succeededTools.length > 0;
      const chain = toolsUsed.map((t) => t.name).join(" -> ");
      recordExecutionLesson({
        domain: toolsUsed[0]!.name,
        taskPattern: req.input,
        strategy: allSucceeded
          ? `Use tool sequence: ${chain}`
          : recovered
            ? `Recovered via ${succeededTools.join(" -> ")} after ${failedTools.join(", ")} failed`
            : `Attempted ${chain} (failed — verify parameters or alternate tool first)`,
        mistakeToAvoid:
          failedTools.length > 0
            ? `Avoid repeating failing tool call(s) [${failedTools.join(", ")}] with unchanged arguments.`
            : undefined,
        success: allSucceeded || recovered,
        toolName: toolsUsed[0]!.name,
      });
    } catch {
      /* never block agent response on lesson persistence */
    }
  }

  req.onToken?.(finalResponse);
  addMessage("user", req.input, req.channel, { intent: "tools_agent", sessionId: req.sessionId });
  addMessage("assistant", finalResponse, req.channel, { intent: "tools_agent", sessionId: req.sessionId });

  return {
    success: !awaitingApproval && (toolsUsed.length === 0 || toolsUsed.some((t) => t.success)),
    response: finalResponse,
    iterations,
    toolsUsed,
    awaitingApproval,
  };
}
