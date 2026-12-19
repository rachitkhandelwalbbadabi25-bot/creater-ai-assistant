// ════════════════════════════════════════════════════════════════════════════════
// src/tools/powerTools.ts — Unified Power Tools Registry (Phases 1–6)
// Exposes all newly built local-first superpowers through one clean, typed
// registry so plannerAgent, executionAgent, and voiceSession can invoke them.
// ════════════════════════════════════════════════════════════════════════════════

import { runInCodeSandbox } from "./codeSandbox.js";
import { readLocalDocument } from "./documentReader.js";
import { fetchCleanWebPage } from "./webReader.js";
import {
  instantFileSearch,
  listVisibleWindows,
  focusWindowByTitle,
} from "./instantSearchAndWindow.js";
import { analyzeTabularFile } from "./dataAnalyst.js";
import { summarizeYouTubeVideo } from "./youtubeIntelligence.js";
import { decomposeAndRunParallel } from "../orchestration/dynamicSwarm.js";
import { runFabricPattern, listFabricPatterns } from "../skills/fabricPatterns.js";
import { sendNtfyAlert } from "../proactive/ntfyClient.js";
import { fetchLocalWeather, getLaptopDoctorReport } from "../proactive/smartContext.js";
import { getRamSnapshot } from "../runtime/ramGuard.js";
import { llmSemanticCache } from "../llm/semanticCache.js";
import { getVectorBackendInfo, initVectorStore } from "../memory/vector.js";
import {
  getComposioStatus,
  listComposioTools,
  callComposioTool,
} from "../mcp/composioBridge.js";
import { runBrainBackup } from "./memoryBackup.js";
import { generateWeeklyReview } from "../proactive/weeklyReview.js";
import { readScreenTextWinRt, readActiveWindowUiTree } from "./screenVisionLite.js";
import { playFocusMusic, stopFocusMusic, getMediaStatus } from "./mediaPlayer.js";
import { getSkillPromotionSummary } from "../skills/skillPromoter.js";
import { runPcRamBoost, runSelfOptimizer } from "./systemBooster.js";
import { saveTrackedMemory, runForgettingCurveSweep } from "@memory/memoryDecay.js";
import { runDesktopAutonomousAction } from "./desktopAutonomousAgent.js";
import { runVisibleBrowserCopilot } from "./browserCopilot.js";
import { listMcpHubServers } from "../mcp/universalMcpHub.js";
import { getDB, initDatabase } from "@memory/db.js";

export interface PowerToolConfigRow {
  toolName: string;
  enabled: boolean;
  customDescription?: string;
  customTrigger?: string;
  updatedAt?: string;
}

export interface PowerToolPublicInfo {
  name: string;
  description: string;
  defaultDescription: string;
  category: "compute" | "files" | "web" | "windows" | "proactive" | "swarm" | "skills";
  enabled: boolean;
  customTrigger?: string;
  chatExample: string;
}

const DEFAULT_CHAT_EXAMPLES: Record<string, string> = {
  run_code_sandbox: "/sandbox 2 + 2 * 10",
  read_document: "read C:\\path\\to\\file.pdf",
  analyze_spreadsheet: "analyze C:\\path\\to\\sales.csv",
  read_web_page: "read https://example.com",
  summarize_youtube: "summarize https://youtu.be/dQw4w9WgXcQ",
  search_pc_files: "/find resume",
  list_windows: "/windows",
  focus_window: "/focus chrome",
  run_parallel_swarm: "/parallel Compare Bun vs Node and give 3 tips",
  run_fabric_skill: "/fabric summarize_hinglish Paste your text here",
  send_phone_alert: "/doctor",
  get_weather: "/weather",
  laptop_doctor: "/doctor",
  composio_apps: "/apps",
  backup_brain: "/backup",
  weekly_review: "/weekly",
  read_screen_ocr: "/ocr",
  read_active_ui_tree: "/ui",
  play_focus_music: "/music lofi",
  list_skill_promotions: "/promotions",
  pc_ram_boost: "/boost",
  self_optimize: "/optimize",
  pin_memory: "/pin Always prefer Bun over Node",
  desktop_autonomous_agent: "/desktop inspect",
  visible_browser_copilot: "/browse best mechanical keyboard under 3000",
  universal_mcp_hub: "/mcp",
};

let powerToolTableReady = false;
function ensurePowerToolSettingsTable(): void {
  if (powerToolTableReady) return;
  try {
    initDatabase();
    const db = getDB();
    db.exec(`
      CREATE TABLE IF NOT EXISTS power_tool_settings (
        tool_name TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        custom_description TEXT,
        custom_trigger TEXT,
        updated_at TEXT NOT NULL
      );
    `);
    powerToolTableReady = true;
  } catch {
    // Allow running in test contexts even if DB isn't initialized yet
  }
}

export function getAllPowerToolSettings(): Map<string, PowerToolConfigRow> {
  ensurePowerToolSettingsTable();
  const map = new Map<string, PowerToolConfigRow>();
  try {
    const db = getDB();
    const rows = db
      .prepare("SELECT tool_name, enabled, custom_description, custom_trigger, updated_at FROM power_tool_settings")
      .all() as Array<{
      tool_name: string;
      enabled: number;
      custom_description: string | null;
      custom_trigger: string | null;
      updated_at: string;
    }>;
    for (const r of rows) {
      map.set(r.tool_name, {
        toolName: r.tool_name,
        enabled: r.enabled !== 0,
        customDescription: r.custom_description ?? undefined,
        customTrigger: r.custom_trigger ?? undefined,
        updatedAt: r.updated_at,
      });
    }
  } catch {
    // fallback to defaults
  }
  return map;
}

export function isPowerToolEnabled(toolName: string): boolean {
  const settings = getAllPowerToolSettings();
  const row = settings.get(toolName);
  return row ? row.enabled : true;
}

export function updatePowerToolSettings(
  toolName: string,
  patch: { enabled?: boolean; customDescription?: string | null; customTrigger?: string | null }
): PowerToolPublicInfo | null {
  const def = POWER_TOOLS[toolName];
  if (!def) return null;
  ensurePowerToolSettingsTable();
  const current = getAllPowerToolSettings().get(toolName);
  const nextEnabled = patch.enabled !== undefined ? patch.enabled : (current?.enabled ?? true);
  const nextDesc =
    patch.customDescription !== undefined
      ? (patch.customDescription?.trim() || null)
      : (current?.customDescription ?? null);
  const nextTrigger =
    patch.customTrigger !== undefined
      ? (patch.customTrigger?.trim() || null)
      : (current?.customTrigger ?? null);

  try {
    const db = getDB();
    db.prepare(
      `INSERT INTO power_tool_settings (tool_name, enabled, custom_description, custom_trigger, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(tool_name) DO UPDATE SET
         enabled = excluded.enabled,
         custom_description = excluded.custom_description,
         custom_trigger = excluded.custom_trigger,
         updated_at = excluded.updated_at`
    ).run(toolName, nextEnabled ? 1 : 0, nextDesc, nextTrigger, new Date().toISOString());
  } catch {
    // ignore
  }

  return listPowerTools().find((t) => t.name === toolName) ?? null;
}

export function resetPowerToolSettings(toolName: string): boolean {
  ensurePowerToolSettingsTable();
  try {
    const db = getDB();
    db.prepare("DELETE FROM power_tool_settings WHERE tool_name = ?").run(toolName);
    return true;
  } catch {
    return false;
  }
}

export interface PowerToolDefinition {
  name: string;
  description: string;
  category: "compute" | "files" | "web" | "windows" | "proactive" | "swarm" | "skills";
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

const POWER_TOOLS: Record<string, PowerToolDefinition> = {
  run_code_sandbox: {
    name: "run_code_sandbox",
    category: "compute",
    description: "Safely execute JavaScript in an isolated QuickJS WASM sandbox (32MB RAM cap, timeout protected).",
    execute: async (args) =>
      runInCodeSandbox(String(args.code ?? ""), {
        input: args.input,
        timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : 3000,
      }),
  },
  read_document: {
    name: "read_document",
    category: "files",
    description: "Read local PDF, Word (.docx), Excel (.xlsx/.csv), or text/Markdown files natively in TypeScript.",
    execute: async (args) =>
      readLocalDocument(String(args.filePath ?? ""), {
        maxChars: typeof args.maxChars === "number" ? args.maxChars : 15_000,
      }),
  },
  analyze_spreadsheet: {
    name: "analyze_spreadsheet",
    category: "files",
    description: "Run instant local stats, totals, averages, and category group-by analysis on Excel/CSV/JSON files.",
    execute: async (args) =>
      analyzeTabularFile(String(args.filePath ?? ""), {
        sheetName: typeof args.sheetName === "string" ? args.sheetName : undefined,
        groupByColumn: typeof args.groupByColumn === "string" ? args.groupByColumn : undefined,
        valueColumn: typeof args.valueColumn === "string" ? args.valueColumn : undefined,
      }),
  },
  read_web_page: {
    name: "read_web_page",
    category: "web",
    description: "Fetch and extract clean ad-free Markdown from any URL using Defuddle (zero browser RAM).",
    execute: async (args) =>
      fetchCleanWebPage(String(args.url ?? ""), {
        maxChars: typeof args.maxChars === "number" ? args.maxChars : 12_000,
      }),
  },
  summarize_youtube: {
    name: "summarize_youtube",
    category: "web",
    description: "Extract YouTube captions and generate a Hinglish summary, wisdom takeaways, or study flashcards.",
    execute: async (args) =>
      summarizeYouTubeVideo(
        String(args.url ?? ""),
        (args.pattern as "summarize_hinglish" | "extract_wisdom" | "create_quiz") ?? "summarize_hinglish"
      ),
  },
  search_pc_files: {
    name: "search_pc_files",
    category: "files",
    description: "Instant whole-PC file search via Everything CLI (es.exe) with fast-glob fallback.",
    execute: async (args) =>
      instantFileSearch(String(args.query ?? ""), {
        directory: typeof args.directory === "string" ? args.directory : undefined,
        extension: typeof args.extension === "string" ? args.extension : undefined,
        limit: typeof args.limit === "number" ? args.limit : 15,
      }),
  },
  list_windows: {
    name: "list_windows",
    category: "windows",
    description: "List currently visible top-level Windows applications.",
    execute: async () => listVisibleWindows(),
  },
  focus_window: {
    name: "focus_window",
    category: "windows",
    description: "Focus a visible Windows application window by title or process name.",
    execute: async (args) => ({
      focused: await focusWindowByTitle(String(args.title ?? "")),
    }),
  },
  run_parallel_swarm: {
    name: "run_parallel_swarm",
    category: "swarm",
    description: "Decompose a compound multi-task request and run dynamically spawned specialist agents in parallel.",
    execute: async (args) =>
      decomposeAndRunParallel(String(args.goal ?? ""), {
        maxConcurrency: typeof args.maxConcurrency === "number" ? args.maxConcurrency : 2,
      }),
  },
  run_fabric_skill: {
    name: "run_fabric_skill",
    category: "skills",
    description: "Run one of the built-in Fabric skill patterns (summarize_hinglish, extract_wisdom, analyze_logs, review_code, create_quiz, etc.).",
    execute: async (args) => {
      if (args.listOnly) return listFabricPatterns();
      return runFabricPattern(String(args.patternId ?? "summarize_hinglish"), String(args.input ?? ""));
    },
  },
  send_phone_alert: {
    name: "send_phone_alert",
    category: "proactive",
    description: "Send an instant push notification to phone/laptop via ntfy.",
    execute: async (args) =>
      sendNtfyAlert({
        title: typeof args.title === "string" ? args.title : "Creater AI",
        message: String(args.message ?? ""),
        priority: (args.priority as "min" | "low" | "default" | "high" | "urgent") ?? "default",
      }),
  },
  laptop_doctor: {
    name: "laptop_doctor",
    category: "proactive",
    description: "Run a live 16 GB RAM, CPU, vector-store, semantic-cache, and open-apps health check.",
    execute: async () => {
      initVectorStore();
      return {
        doctor: await getLaptopDoctorReport(),
        ram: getRamSnapshot(),
        vectorStore: getVectorBackendInfo(),
        semanticCache: llmSemanticCache.getStats(),
      };
    },
  },
  get_weather: {
    name: "get_weather",
    category: "proactive",
    description: "Fetch free zero-API-key live weather via Open-Meteo.",
    execute: async (args) =>
      fetchLocalWeather({
        latitude: typeof args.latitude === "number" ? args.latitude : undefined,
        longitude: typeof args.longitude === "number" ? args.longitude : undefined,
        locationName: typeof args.locationName === "string" ? args.locationName : undefined,
      }),
  },
  composio_apps: {
    name: "composio_apps",
    category: "web",
    description: "List or call connected Composio MCP apps (Gmail, Calendar, Notion, GitHub, Spotify) with safety confirmation.",
    execute: async (args) => {
      const action = String(args.action ?? "status");
      if (action === "status") return getComposioStatus();
      if (action === "list") return listComposioTools();
      if (action === "call") {
        return callComposioTool(
          String(args.toolName ?? ""),
          (args.arguments as Record<string, unknown>) ?? {},
          { confirmed: Boolean(args.confirmed) }
        );
      }
      return getComposioStatus();
    },
  },
  backup_brain: {
    name: "backup_brain",
    category: "proactive",
    description: "Run an atomic local backup of Creater AI SQLite + sqlite-vec memory databases.",
    execute: async (args) =>
      runBrainBackup({
        maxBackups: typeof args.maxBackups === "number" ? args.maxBackups : 7,
        rcloneRemote: typeof args.rcloneRemote === "string" ? args.rcloneRemote : undefined,
      }),
  },
  weekly_review: {
    name: "weekly_review",
    category: "proactive",
    description: "Generate a Hinglish Weekly Life & Mood Review from the past 7 days of tasks and emotion logs.",
    execute: async (args) =>
      generateWeeklyReview(typeof args.periodDays === "number" ? args.periodDays : 7),
  },
  read_screen_ocr: {
    name: "read_screen_ocr",
    category: "windows",
    description: "Zero-RAM Windows built-in WinRT OCR to read text/errors from the current screen or an image file (<0.4s).",
    execute: async (args) =>
      readScreenTextWinRt(typeof args.imagePath === "string" ? args.imagePath : undefined),
  },
  read_active_ui_tree: {
    name: "read_active_ui_tree",
    category: "windows",
    description: "Read the active foreground Windows app's native UI Accessibility Tree (buttons, labels, dialogs) with ~5MB RAM.",
    execute: async (args) =>
      readActiveWindowUiTree(typeof args.maxElements === "number" ? args.maxElements : 40),
  },
  play_focus_music: {
    name: "play_focus_music",
    category: "proactive",
    description: "Play or stop zero-RAM background focus/lofi music via mpv (presets: lofi, coding, rain, chill).",
    execute: async (args) => {
      if (args.stop) return { stopped: stopFocusMusic() };
      if (args.status) return getMediaStatus();
      return playFocusMusic(typeof args.preset === "string" ? args.preset : "lofi", {
        dryRun: Boolean(args.dryRun),
      });
    },
  },
  list_skill_promotions: {
    name: "list_skill_promotions",
    category: "skills",
    description: "List repeated workflows ready for 1-click promotion into permanent reusable skills.",
    execute: async (args) =>
      getSkillPromotionSummary(typeof args.limit === "number" ? args.limit : 5),
  },
  pc_ram_boost: {
    name: "pc_ram_boost",
    category: "proactive",
    description: "Unload idle Ollama models, inspect top RAM hogs, and free up RAM instantly (/boost).",
    execute: async () => runPcRamBoost(),
  },
  self_optimize: {
    name: "self_optimize",
    category: "proactive",
    description: "Run SQLite VACUUM, prune semantic cache, sweep memory decay, and check Ollama health (/optimize).",
    execute: async () => runSelfOptimizer(),
  },
  pin_memory: {
    name: "pin_memory",
    category: "proactive",
    description: "Pin an important fact forever in Creater's forgetting-curve memory (/pin <fact>).",
    execute: async (args) => {
      if (args.sweep) return runForgettingCurveSweep();
      return saveTrackedMemory({
        content: String(args.content ?? args.input ?? ""),
        category: typeof args.category === "string" ? args.category : "pinned",
        pinned: true,
      });
    },
  },
  desktop_autonomous_agent: {
    name: "desktop_autonomous_agent",
    category: "windows",
    description: "Inspect, click, or type inside any Windows app via native UIA Tree + WinRT OCR (/desktop).",
    execute: async (args) =>
      runDesktopAutonomousAction({
        action: (args.action as "inspect" | "click_element" | "type_text" | "press_keys") ?? "inspect",
        targetName: typeof args.targetName === "string" ? args.targetName : undefined,
        text: typeof args.text === "string" ? args.text : undefined,
        confirmed: Boolean(args.confirmed),
        dryRun: Boolean(args.dryRun),
      }),
  },
  visible_browser_copilot: {
    name: "visible_browser_copilot",
    category: "web",
    description: "Open a visible on-screen Chromium browser to search/compare and return a clean table (/browse <query>).",
    execute: async (args) =>
      runVisibleBrowserCopilot(String(args.query ?? args.input ?? ""), {
        maxResults: typeof args.maxResults === "number" ? args.maxResults : 5,
        dryRun: Boolean(args.dryRun),
        forceLightweight: Boolean(args.forceLightweight),
      }),
  },
  universal_mcp_hub: {
    name: "universal_mcp_hub",
    category: "proactive",
    description: "List all connected external MCP plugin servers and their discovered tools (/mcp).",
    execute: async () => ({ servers: listMcpHubServers() }),
  },
};

export function listPowerTools(): PowerToolPublicInfo[] {
  const settings = getAllPowerToolSettings();
  return Object.values(POWER_TOOLS).map(({ execute: _exec, ...meta }) => {
    const cfg = settings.get(meta.name);
    return {
      name: meta.name,
      category: meta.category,
      defaultDescription: meta.description,
      description: cfg?.customDescription || meta.description,
      enabled: cfg ? cfg.enabled : true,
      customTrigger: cfg?.customTrigger,
      chatExample: cfg?.customTrigger || DEFAULT_CHAT_EXAMPLES[meta.name] || `/${meta.name}`,
    };
  });
}

export async function invokePowerTool(
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ ok: boolean; tool: string; result?: unknown; error?: string }> {
  const tool = POWER_TOOLS[name];
  if (!tool) {
    return {
      ok: false,
      tool: name,
      error: `Unknown power tool "${name}". Available: ${Object.keys(POWER_TOOLS).join(", ")}`,
    };
  }
  if (!isPowerToolEnabled(name)) {
    return {
      ok: false,
      tool: name,
      error: `Tool "${name}" is currently disabled in Power Tools Manager. Re-enable it to use it.`,
    };
  }
  try {
    const result = await tool.execute(args);
    return { ok: true, tool: name, result };
  } catch (err) {
    return {
      ok: false,
      tool: name,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
