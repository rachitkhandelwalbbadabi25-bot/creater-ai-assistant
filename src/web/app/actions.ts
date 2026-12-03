"use server";

import { processMessageStreaming } from "@graph/supervisor.js";
import { getAppStats } from "@utils/stats.js";
import { getSystemInfo } from "@tools/laptop/system.js";
import { db, initDatabase } from "@memory/db.js";
import { env } from "@config/index.js";
import { loadPersistedSettings, setSetting } from "@config/settings.js";

export interface MemoryFactRow {
  id: string;
  category: string;
  key: string;
  value: string;
  confidence: number;
  created_at: string;
  updated_at?: string;
}

export interface MoodLogRow {
  mood: string;
  created_at: string;
}

export interface ActivityLogRow {
  date: string;
  count: number;
}

export interface MemoryNodeRow {
  id: string;
  type: string;
  label: string;
  description: string | null;
  importance: number;
  access_count: number;
  tags: string | null;
}

export interface MemoryEdgeRow {
  id?: string;
  from_id?: string;
  to_id?: string;
  relation: string;
  weight: number;
  target_label: string;
  target_type: string;
}

export interface GraphStatsRow {
  nodeCount: number;
  edgeCount: number;
  archivedCount: number;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Sends a message to the AI supervisor and returns the final response.
 */
export async function chatAction(message: string, onPartial?: (text: string) => void) {
  try {
    // Use streaming version if a callback is provided, otherwise also stream without callback
    const final = await processMessageStreaming(message, "web", onPartial);
    return { success: true, response: final };
  } catch (error: unknown) {
    console.error("Chat Action Error:", error);
    let errorMessage = getErrorMessage(error);
    if (errorMessage && errorMessage.toLowerCase().includes("not found")) {
      errorMessage = `Model not found error: ${errorMessage}. Please check your model configuration.`;
    }
    return { success: false, error: errorMessage };
  }
}

/**
 * Fetches current system metrics and app stats.
 */
export async function getStatusAction() {
  try {
    const [systemInfo, appStats] = await Promise.all([
      getSystemInfo(),
      getAppStats(),
    ]);

    return {
      success: true,
      data: {
        system: systemInfo,
        stats: appStats,
      },
    };
  } catch (error: unknown) {
    return { success: false, error: getErrorMessage(error) };
  }
}

/**
 * Fetches long-term memories (facts) with optional search.
 */
export async function getMemoriesAction(query?: string) {
  try {
    let sql = "SELECT * FROM facts";
    const params: string[] = [];

    if (query) {
      sql += " WHERE value LIKE ? OR category LIKE ? OR key LIKE ?";
      const p = `%${query}%`;
      params.push(p, p, p);
    }

    sql += " ORDER BY updated_at DESC LIMIT 100";
    const rows = db.prepare(sql).all(...params) as MemoryFactRow[];
    return { success: true, data: rows };
  } catch (error: unknown) {
    return { success: false, error: getErrorMessage(error) };
  }
}

/**
 * Fetches analytics data: mood trends and activity.
 */
export async function getAnalyticsAction() {
  try {
    // 1. Mood Trends (last 7 days)
    const moodRows = db.prepare(`
      SELECT mood, created_at 
      FROM emotion_log 
      WHERE created_at >= date('now', '-7 days')
      ORDER BY created_at ASC
    `).all() as MoodLogRow[];

    // 2. Activity (messages per day for last 7 days)
    const activityRows = db.prepare(`
      SELECT date(created_at) as date, COUNT(*) as count
      FROM messages
      WHERE created_at >= date('now', '-7 days')
      GROUP BY date(created_at)
      ORDER BY date ASC
    `).all() as ActivityLogRow[];

    return {
      success: true,
      data: {
        moods: moodRows,
        activity: activityRows,
      }
    };
  } catch (error: unknown) {
    return { success: false, error: getErrorMessage(error) };
  }
}

export interface AssistantSettingsPayload {
  llmProvider?: string;
  defaultModel?: string;
  safetyMode?: string;
  proactive?: boolean;
  anthropicApiKey?: string;
  openaiApiKey?: string;
  geminiApiKey?: string;
  deepseekApiKey?: string;
  grokApiKey?: string;
}

/**
 * Reads current persisted settings without exposing raw API key secrets.
 */
export async function getSettingsAction() {
  try {
    initDatabase();
    loadPersistedSettings();
    return {
      success: true,
      data: {
        llmProvider: env.LLM_PROVIDER || "local",
        defaultModel: env.DEFAULT_MODEL || "",
        safetyMode: env.SAFETY_MODE || "strict",
        proactive: Boolean(env.PROACTIVE_ENABLED),
        keysConfigured: {
          anthropic: Boolean(env.ANTHROPIC_API_KEY),
          openai: Boolean(env.OPENAI_API_KEY),
          gemini: Boolean(env.GEMINI_API_KEY),
          deepseek: Boolean(env.DEEPSEEK_API_KEY),
          grok: Boolean(env.GROK_API_KEY),
        },
      },
    };
  } catch (error: unknown) {
    return { success: false, error: getErrorMessage(error) };
  }
}

/**
 * Updates application settings and persists them to SQLite + runtime env.
 */
export async function updateSettingsAction(settings: AssistantSettingsPayload) {
  try {
    initDatabase();
    if (typeof settings.llmProvider === "string" && settings.llmProvider.trim()) {
      setSetting("LLM_PROVIDER", settings.llmProvider.trim());
    }
    if (typeof settings.defaultModel === "string") {
      const normalized =
        settings.defaultModel === "Auto-Routing (Smart)" ? "" : settings.defaultModel.trim();
      setSetting("DEFAULT_MODEL", normalized);
    }
    if (typeof settings.safetyMode === "string" && settings.safetyMode.trim()) {
      setSetting("SAFETY_MODE", settings.safetyMode.toLowerCase());
    }
    if (typeof settings.proactive === "boolean") {
      setSetting("PROACTIVE_ENABLED", String(settings.proactive));
    }
    if (settings.anthropicApiKey?.trim()) {
      setSetting("ANTHROPIC_API_KEY", settings.anthropicApiKey.trim());
    }
    if (settings.openaiApiKey?.trim()) {
      setSetting("OPENAI_API_KEY", settings.openaiApiKey.trim());
    }
    if (settings.geminiApiKey?.trim()) {
      setSetting("GEMINI_API_KEY", settings.geminiApiKey.trim());
    }
    if (settings.deepseekApiKey?.trim()) {
      setSetting("DEEPSEEK_API_KEY", settings.deepseekApiKey.trim());
    }
    if (settings.grokApiKey?.trim()) {
      setSetting("GROK_API_KEY", settings.grokApiKey.trim());
    }
    return { success: true };
  } catch (error: unknown) {
    return { success: false, error: getErrorMessage(error) };
  }
}

/**
 * Fetches the Memory Graph: top nodes with their edges, plus graph stats.
 * Optional search query filters by label / description.
 */
export async function getGraphAction(query?: string) {
  try {
    let nodeRows: MemoryNodeRow[];
    if (query) {
      const q = `%${query}%`;
      nodeRows = db.prepare(
        `SELECT * FROM memory_nodes WHERE label LIKE ? OR description LIKE ? ORDER BY importance DESC LIMIT 60`
      ).all(q, q) as MemoryNodeRow[];
    } else {
      nodeRows = db.prepare(
        `SELECT * FROM memory_nodes ORDER BY importance DESC, access_count DESC LIMIT 60`
      ).all() as MemoryNodeRow[];
    }

    // Attach edges to each node
    const edgeStmt = db.prepare(
      `SELECT e.*, n.label as target_label, n.type as target_type
       FROM memory_edges e
       JOIN memory_nodes n ON e.to_id = n.id
       WHERE e.from_id = ?
       ORDER BY e.weight DESC LIMIT 8`
    );

    const nodes = nodeRows.map(node => {
      const edges = (edgeStmt.all(node.id) as MemoryEdgeRow[]).map(e => ({
        relation: e.relation,
        weight: e.weight,
        target: { label: e.target_label, type: e.target_type },
      }));
      return {
        ...node,
        tags: ((): string[] => { try { return JSON.parse(node.tags || "[]") as string[]; } catch { return []; } })(),
        edges,
      };
    });

    const stats = db.prepare(
      `SELECT
        (SELECT COUNT(*) FROM memory_nodes)    as nodeCount,
        (SELECT COUNT(*) FROM memory_edges)    as edgeCount,
        (SELECT COUNT(*) FROM memory_archives) as archivedCount`
    ).get() as GraphStatsRow;

    return { success: true, data: { nodes, stats } };
  } catch (error: unknown) {
    return { success: false, error: getErrorMessage(error) };
  }
}
