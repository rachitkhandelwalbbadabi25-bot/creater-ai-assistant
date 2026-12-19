// ════════════════════════════════════════════════════════════════════════════════
// src/tools/selfCodingToolMaker.ts — Self-Coding Tool Maker (#17)
// Lets Creater write a new QuickJS-sandboxed tool, test-run it safely, and
// persist it into SQLite (`dynamic_power_tools`) so it becomes a permanent
// Power Tool usable right from Chat!
// ════════════════════════════════════════════════════════════════════════════════

import { getDB, initDatabase } from "@memory/db.js";
import { runInCodeSandbox } from "./codeSandbox.js";
import { chat } from "@llm/client.js";
import { env } from "@config/index.js";

export interface DynamicPowerTool {
  id: string;
  name: string;
  description: string;
  trigger: string;
  code: string;
  enabled: boolean;
  lastTestOutput?: string;
  createdAt: string;
}

let dynTableReady = false;
function ensureDynamicToolsTable(): void {
  if (dynTableReady) return;
  try {
    initDatabase();
    const db = getDB();
    db.exec(`
      CREATE TABLE IF NOT EXISTS dynamic_power_tools (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        description TEXT NOT NULL,
        trigger TEXT NOT NULL,
        code TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_test_output TEXT,
        created_at TEXT NOT NULL
      );
    `);
    dynTableReady = true;
  } catch {
    // ignore
  }
}

export function listDynamicPowerTools(): DynamicPowerTool[] {
  ensureDynamicToolsTable();
  try {
    const db = getDB();
    const rows = db
      .prepare("SELECT * FROM dynamic_power_tools ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description),
      trigger: String(r.trigger),
      code: String(r.code),
      enabled: Number(r.enabled) !== 0,
      lastTestOutput: r.last_test_output ? String(r.last_test_output) : undefined,
      createdAt: String(r.created_at),
    }));
  } catch {
    return [];
  }
}

export async function createAndTestDynamicTool(params: {
  name: string;
  description: string;
  trigger?: string;
  code: string;
  sampleInput?: unknown;
}): Promise<{ ok: boolean; tool?: DynamicPowerTool; testResult?: unknown; error?: string }> {
  ensureDynamicToolsTable();
  const cleanName = params.name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_");
  if (!cleanName) return { ok: false, error: "Invalid tool name" };

  // Test inside isolated QuickJS WASM sandbox first (32MB cap, timeout protected)
  const testRun = await runInCodeSandbox(params.code, {
    input: params.sampleInput ?? "",
    timeoutMs: 3000,
  });
  if (!testRun.ok) {
    return { ok: false, error: `Sandbox test failed: ${testRun.error}` };
  }

  const trigger = (params.trigger?.trim() || `/${cleanName}`).toLowerCase();
  const tool: DynamicPowerTool = {
    id: `dyntool_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: cleanName,
    description: params.description.trim() || `Custom self-coded tool (${cleanName})`,
    trigger,
    code: params.code,
    enabled: true,
    lastTestOutput: JSON.stringify(testRun.value),
    createdAt: new Date().toISOString(),
  };

  const db = getDB();
  db.prepare(
    `INSERT INTO dynamic_power_tools (id, name, description, trigger, code, enabled, last_test_output, created_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT(name) DO UPDATE SET
       description = excluded.description,
       trigger = excluded.trigger,
       code = excluded.code,
       last_test_output = excluded.last_test_output`
  ).run(
    tool.id,
    tool.name,
    tool.description,
    tool.trigger,
    tool.code,
    tool.lastTestOutput ?? null,
    tool.createdAt
  );

  return { ok: true, tool, testResult: testRun.value };
}

export async function runDynamicPowerTool(
  nameOrTrigger: string,
  input: unknown
): Promise<{ ok: boolean; tool?: DynamicPowerTool; value?: unknown; logs?: string[]; error?: string }> {
  const norm = nameOrTrigger.trim().toLowerCase();
  const tool = listDynamicPowerTools().find(
    (t) => t.enabled && (t.name === norm || t.trigger === norm)
  );
  if (!tool) return { ok: false, error: `Dynamic tool not found: ${nameOrTrigger}` };

  const res = await runInCodeSandbox(tool.code, { input, timeoutMs: 3000 });
  if (!res.ok) return { ok: false, tool, error: res.error };
  return { ok: true, tool, value: res.value, logs: res.logs };
}

export function deleteDynamicPowerTool(nameOrId: string): boolean {
  ensureDynamicToolsTable();
  const db = getDB();
  const res = db
    .prepare("DELETE FROM dynamic_power_tools WHERE id = ? OR name = ?")
    .run(nameOrId, nameOrId) as { changes?: number };
  return (res?.changes ?? 0) > 0;
}

/**
 * Generates JavaScript code for a QuickJS tool from a plain Hinglish/English spec,
 * tests it in the sandbox, and saves it on success.
 */
export async function synthesizeDynamicToolFromSpec(spec: string): Promise<{
  ok: boolean;
  tool?: DynamicPowerTool;
  testResult?: unknown;
  error?: string;
}> {
  const cleanSpec = spec.trim();
  const slug = cleanSpec
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 22) || `tool_${Date.now().toString().slice(-4)}`;

  let code = `const text = String(input ?? ""); return { length: text.length, words: text.trim() ? text.trim().split(/\\s+/).length : 0, preview: text.slice(0, 80) };`;

  try {
    const raw = await chat({
      model: env.OLLAMA_FAST_MODEL,
      messages: [
        {
          role: "system",
          content:
            "Write a short pure JavaScript function body (NO imports, NO require, NO fetch) that reads variable `input` and ends with `return ...;`. Return ONLY raw JS code without markdown fences.",
        },
        { role: "user", content: `Build a tool for: ${cleanSpec}` },
      ],
    });
    const stripped = raw
      .replace(/^```(?:js|javascript|ts)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    if (stripped.includes("return")) {
      code = stripped;
    }
  } catch {
    // Fallback safe template if Ollama is offline
  }

  return createAndTestDynamicTool({
    name: slug,
    description: cleanSpec,
    trigger: `/${slug}`,
    code,
    sampleInput: "sample test input 123",
  });
}
