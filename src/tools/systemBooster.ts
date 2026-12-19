// ════════════════════════════════════════════════════════════════════════════════
// src/tools/systemBooster.ts
// Combines:
//   - #64 1-Click PC / RAM Turbo Booster (/boost)
//   - #22 Self-Healing & Auto-Optimizer (/optimize)
// 100% local, zero heavy daemons, 16GB RAM laptop friendly.
// ════════════════════════════════════════════════════════════════════════════════

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getRamSnapshot } from "../runtime/ramGuard.js";
import { env } from "@config/index.js";
import { getDB, initDatabase } from "@memory/db.js";
import { llmSemanticCache } from "@llm/semanticCache.js";
import { getVectorBackendInfo, initVectorStore } from "@memory/vector.js";
import { runForgettingCurveSweep } from "@memory/memoryDecay.js";

const execFileAsync = promisify(execFile);

export interface RamHogProcess {
  name: string;
  pid: number;
  ramMb: number;
}

export interface BoostReport {
  ramBeforeMb: number;
  ramAfterMb: number;
  ramFreedMb: number;
  unloadedOllamaModels: string[];
  topRamHogs: RamHogProcess[];
  summary: string;
  durationMs: number;
}

export interface OptimizeReport {
  sqliteVacuumed: boolean;
  cacheClearedEntries: number;
  vectorBackend: string;
  vectorCount: number;
  memorySweep: { decayedCount: number; archivedCount: number; activeCount: number; pinnedCount: number };
  ollamaReachable: boolean;
  ollamaLatencyMs: number | null;
  ramFreeMb: number;
  ramStatus: string;
  summary: string;
  durationMs: number;
}

async function listTopRamHogs(limit = 6): Promise<RamHogProcess[]> {
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        `Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First ${limit} ProcessName, Id, @{N='RamMb';E={[math]::Round($_.WorkingSet64/1MB)}} | ConvertTo-Json -Compress`,
      ],
      { timeout: 5000 }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed) as unknown;
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr.map((p: Record<string, unknown>) => ({
      name: String(p.ProcessName ?? "unknown"),
      pid: Number(p.Id ?? 0),
      ramMb: Number(p.RamMb ?? 0),
    }));
  } catch {
    return [];
  }
}

async function unloadLoadedOllamaModels(): Promise<string[]> {
  const unloaded: string[] = [];
  const host = env.OLLAMA_BASE_URL.replace(/\/+$/, "");
  try {
    const psRes = await fetch(`${host}/api/ps`, { signal: AbortSignal.timeout(2500) });
    if (!psRes.ok) return unloaded;
    const psJson = (await psRes.json()) as { models?: Array<{ name?: string }> };
    const loaded = (psJson.models ?? []).map((m) => m.name).filter((n): n is string => Boolean(n));
    for (const model of loaded) {
      try {
        await fetch(`${host}/api/generate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, keep_alive: 0 }),
          signal: AbortSignal.timeout(3000),
        });
        unloaded.push(model);
      } catch {
        // ignore individual unload failure
      }
    }
  } catch {
    // Ollama offline — skip cleanly
  }
  return unloaded;
}

/**
 * #64 PC / RAM Turbo Booster (/boost)
 */
export async function runPcRamBoost(opts?: { skipUnload?: boolean }): Promise<BoostReport> {
  const started = Date.now();
  const before = getRamSnapshot();
  const unloadedOllamaModels = opts?.skipUnload ? [] : await unloadLoadedOllamaModels();
  const topRamHogs = await listTopRamHogs(6);
  const after = getRamSnapshot();
  const ramFreedMb = Math.max(0, after.freeMb - before.freeMb);

  const hogsLines = topRamHogs
    .map((h) => `• **${h.name}** (PID ${h.pid}): ${h.ramMb} MB`)
    .join("\n");

  const summary = [
    `🚀 **PC / RAM Turbo Boost Complete** (${Date.now() - started}ms)`,
    `• **Free RAM:** ${before.freeMb} MB → **${after.freeMb} MB** (${ramFreedMb > 0 ? `+${ramFreedMb} MB freed` : "steady"}, ${after.usedPercent}% used)`,
    `• **Unloaded Idle Ollama Models:** ${unloadedOllamaModels.length > 0 ? unloadedOllamaModels.join(", ") : "None loaded"}`,
    topRamHogs.length > 0 ? `\n**Top RAM Consumers:**\n${hogsLines}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    ramBeforeMb: before.freeMb,
    ramAfterMb: after.freeMb,
    ramFreedMb,
    unloadedOllamaModels,
    topRamHogs,
    summary,
    durationMs: Date.now() - started,
  };
}

/**
 * #22 Self-Healing & Auto-Optimizer (/optimize)
 */
export async function runSelfOptimizer(): Promise<OptimizeReport> {
  const started = Date.now();
  initDatabase();
  await initVectorStore();

  let sqliteVacuumed = false;
  try {
    const db = getDB();
    db.exec("PRAGMA optimize;");
    db.exec("VACUUM;");
    sqliteVacuumed = true;
  } catch {
    sqliteVacuumed = false;
  }

  const prevCache = llmSemanticCache.getStats().size;
  llmSemanticCache.clear();

  const memorySweep = runForgettingCurveSweep();
  const vec = getVectorBackendInfo();
  const ram = getRamSnapshot();

  // Check Ollama reachability & ping latency
  let ollamaReachable = false;
  let ollamaLatencyMs: number | null = null;
  const pingStart = Date.now();
  try {
    const host = env.OLLAMA_BASE_URL.replace(/\/+$/, "");
    const res = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      ollamaReachable = true;
      ollamaLatencyMs = Date.now() - pingStart;
    }
  } catch {
    ollamaReachable = false;
  }

  const summary = [
    `🔧 **Self-Healing & Auto-Optimize Report** (${Date.now() - started}ms)`,
    `• **SQLite VACUUM & PRAGMA optimize:** ${sqliteVacuumed ? "✅ Done" : "⚠️ Skipped"}`,
    `• **Semantic Cache Pruned:** ${prevCache} stale entries cleared`,
    `• **Vector Brain:** ${vec.backend} (${vec.count} vectors, ${vec.dims}d)`,
    `• **Memory Forgetting Curve:** ${memorySweep.activeCount} active, ${memorySweep.pinnedCount} pinned, ${memorySweep.archivedCount} archived`,
    `• **Ollama Health:** ${ollamaReachable ? `🟢 Online (${ollamaLatencyMs}ms ping)` : "🔴 Offline"}`,
    `• **RAM Status:** ${ram.freeMb} MB free (${ram.usedPercent}% used — ${ram.status})`,
  ].join("\n");

  return {
    sqliteVacuumed,
    cacheClearedEntries: prevCache,
    vectorBackend: vec.backend,
    vectorCount: vec.count,
    memorySweep,
    ollamaReachable,
    ollamaLatencyMs,
    ramFreeMb: ram.freeMb,
    ramStatus: ram.status,
    summary,
    durationMs: Date.now() - started,
  };
}
