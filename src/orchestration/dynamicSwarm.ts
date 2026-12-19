// ════════════════════════════════════════════════════════════════════════════════
// src/orchestration/dynamicSwarm.ts — Dynamic Self-Spawning Parallel Agent Swarm
// Lets Creater AI dynamically spawn specialized ephemeral worker agents on the fly
// and execute multiple independent tasks in true parallel using p-queue + ramGuard.
// ════════════════════════════════════════════════════════════════════════════════

import PQueue from "p-queue";
import { chat } from "@llm/client.js";
import { Models } from "@config/models.js";
import { canSpawnParallelWorker, getAllowedOllamaConcurrency } from "../runtime/ramGuard.js";
import {
  reportAgentSpawned,
  reportAgentFinished,
  listEvolutionRules,
} from "./agentTelemetry.js";
import { createLogger } from "@utils/logger.js";
import { generateId } from "@utils/helpers.js";

const log = createLogger("orchestration/dynamicSwarm");

export interface DynamicAgentSpec {
  id?: string;
  name: string;
  role: string;
  task: string;
  systemPrompt?: string;
  model?: string;
  /** Optional direct tool/code executor instead of LLM chat */
  execute?: (task: string, agent: DynamicAgentSpec) => Promise<string>;
}

export interface DynamicWorkerResult {
  agentId: string;
  name: string;
  role: string;
  task: string;
  ok: boolean;
  output?: string;
  error?: string;
  durationMs: number;
}

export interface ParallelSwarmResult {
  results: DynamicWorkerResult[];
  succeeded: number;
  failed: number;
  wallClockMs: number;
  sumWorkerMs: number;
  effectiveConcurrency: number;
  mergedSummary: string;
}

export interface ParallelSwarmOptions {
  /** Requested max parallel workers (automatically clamped by ramGuard for 16 GB safety) */
  maxConcurrency?: number;
  /** Whether workers use local LLM inference (applies RAM-aware LLM concurrency cap) */
  usesLlm?: boolean;
  /** Per-worker timeout in ms (default 60s) */
  timeoutMs?: number;
}

/**
 * Deterministic <1 ms splitter for compound Hinglish / English multi-task requests.
 * Example: "downloads me latest pdf check kar aur git status dekh" → 2 parallel sub-tasks.
 */
export function splitCompoundTasks(userGoal: string): string[] {
  const trimmed = userGoal.trim();
  if (!trimmed) return [];

  // 1. Explicit numbered/bulleted lists (e.g. "1. foo 2. bar" or newline bullets)
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim())
    .filter((l) => l.length > 0);
  if (lines.length >= 2) {
    return lines;
  }

  // 2. Compound connectors in Hinglish & English ("aur sath me", "and also", "aur", "and", ";")
  const parts = trimmed
    .split(/\s+(?:aur\s+sath\s+me|and\s+also|sath\s+me|aur\s+fir|aur|and)\s+|\s*;\s*/i)
    .map((p) => p.trim())
    .filter((p) => p.length >= 4);

  // Only treat as multi-task if each clause looks like a meaningful independent instruction
  if (parts.length >= 2 && parts.every((p) => p.split(/\s+/).length >= 2)) {
    return parts;
  }

  return [trimmed];
}

/**
 * Auto-infers a lightweight specialist role for a dynamically spawned worker.
 */
export function inferSpecialistRole(task: string): { name: string; role: string; systemPrompt: string } {
  const lower = task.toLowerCase();
  if (/\b(code|bug|error|git|typescript|python|script|refactor|fix)\b/.test(lower)) {
    return {
      name: "dynamic-coder",
      role: "Code & Dev Specialist",
      systemPrompt: "You are a concise coding specialist sub-agent. Solve the coding sub-task directly and accurately.",
    };
  }
  if (/\b(search|research|compare|find|web|chrome|youtube|website|news)\b/.test(lower)) {
    return {
      name: "dynamic-researcher",
      role: "Research Specialist",
      systemPrompt: "You are a focused research sub-agent. Gather and summarize key facts concisely.",
    };
  }
  if (/\b(file|folder|pdf|excel|doc|downloads|notes|summarize|summary)\b/.test(lower)) {
    return {
      name: "dynamic-analyst",
      role: "Document & File Analyst",
      systemPrompt: "You are a sharp document analyst sub-agent. Extract structured key points clearly.",
    };
  }
  return {
    name: "dynamic-worker",
    role: "General Task Worker",
    systemPrompt: "You are a fast, helpful sub-agent. Complete your assigned sub-task clearly and concisely.",
  };
}

/**
 * Spawns and executes a single ephemeral dynamic worker agent.
 */
export async function spawnDynamicWorker(
  spec: DynamicAgentSpec,
  timeoutMs = 60_000
): Promise<DynamicWorkerResult> {
  const agentId = spec.id ?? `dyn_${generateId().slice(0, 8)}`;
  const start = performance.now();
  const model = spec.model ?? Models.PRIMARY;

  reportAgentSpawned({
    id: agentId,
    name: spec.name,
    role: spec.role,
    kind: "dynamic",
    model,
    task: spec.task,
  });

  log.info("Spawning dynamic worker agent", {
    agentId,
    name: spec.name,
    role: spec.role,
    model,
  });

  const runWork = async (): Promise<string> => {
    if (spec.execute) {
      return await spec.execute(spec.task, spec);
    }
    const learnedRules = listEvolutionRules(5);
    const rulesBlock =
      learnedRules.length > 0
        ? `\n\nFollow these learned user preferences:\n${learnedRules.map((r) => `- ${r.rule}`).join("\n")}`
        : "";
    return await chat({
      model,
      priority: "active",
      messages: [
        {
          role: "system",
          content:
            (spec.systemPrompt ??
              `You are ${spec.name} (${spec.role}), a focused specialist sub-agent. Reply concisely.`) +
            rulesBlock,
        },
        { role: "user", content: spec.task },
      ],
      options: { temperature: 0.3, num_predict: 512 },
    });
  };

  try {
    const output = await Promise.race<string>([
      runWork(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Dynamic worker "${spec.name}" timed out after ${timeoutMs}ms`)), timeoutMs)
      ),
    ]);

    const durationMs = Math.round(performance.now() - start);
    reportAgentFinished({ id: agentId, ok: true, output, durationMs });

    return {
      agentId,
      name: spec.name,
      role: spec.role,
      task: spec.task,
      ok: true,
      output,
      durationMs,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    const durationMs = Math.round(performance.now() - start);
    reportAgentFinished({ id: agentId, ok: false, error: errorMsg, durationMs });
    log.warn("Dynamic worker failed (isolated from siblings)", {
      agentId,
      name: spec.name,
      error: errorMsg,
    });
    return {
      agentId,
      name: spec.name,
      role: spec.role,
      task: spec.task,
      ok: false,
      error: errorMsg,
      durationMs,
    };
  }
}

/**
 * Runs multiple dynamic worker specs in true bounded parallel with 16 GB RAM protection.
 * Sibling failures are isolated so completed workers always return their results.
 */
export async function runParallelSwarm(
  specs: DynamicAgentSpec[],
  options: ParallelSwarmOptions = {}
): Promise<ParallelSwarmResult> {
  const wallStart = performance.now();
  const usesLlm = options.usesLlm ?? true;
  const requested = Math.max(1, Math.min(6, options.maxConcurrency ?? (usesLlm ? 1 : 4)));

  let effectiveConcurrency = requested;
  if (usesLlm) {
    effectiveConcurrency = Math.min(requested, getAllowedOllamaConcurrency(requested));
  } else {
    const ramCheck = canSpawnParallelWorker(256);
    if (!ramCheck.allowed) {
      effectiveConcurrency = 1;
      log.warn("RAM Guard throttling parallel IO swarm to 1", { freeMb: ramCheck.freeMb });
    }
  }

  const queue = new PQueue({ concurrency: effectiveConcurrency });
  const timeoutMs = options.timeoutMs ?? 60_000;

  const promises = specs.map((spec) =>
    queue.add(() => spawnDynamicWorker(spec, timeoutMs))
  );

  const results = (await Promise.all(promises)) as DynamicWorkerResult[];
  const wallClockMs = Math.round(performance.now() - wallStart);
  const sumWorkerMs = results.reduce((acc, r) => acc + r.durationMs, 0);
  const succeeded = results.filter((r) => r.ok).length;
  const failed = results.length - succeeded;

  const mergedSummary = results
    .map((r, i) =>
      r.ok
        ? `[${i + 1}. ${r.role}] ${r.output ?? ""}`
        : `[${i + 1}. ${r.role} — FAILED] ${r.error ?? "Unknown error"}`
    )
    .join("\n\n");

  log.info("Parallel dynamic swarm completed", {
    total: results.length,
    succeeded,
    failed,
    effectiveConcurrency,
    wallClockMs,
    sumWorkerMs,
  });

  return {
    results,
    succeeded,
    failed,
    wallClockMs,
    sumWorkerMs,
    effectiveConcurrency,
    mergedSummary,
  };
}

/**
 * High-level helper: automatically decomposes a compound user goal into specialist
 * dynamic agents and executes them in parallel!
 */
export async function decomposeAndRunParallel(
  userGoal: string,
  options: ParallelSwarmOptions & {
    customExecutor?: (task: string, agent: DynamicAgentSpec) => Promise<string>;
  } = {}
): Promise<ParallelSwarmResult> {
  const subTasks = splitCompoundTasks(userGoal);
  const specs: DynamicAgentSpec[] = subTasks.map((task, idx) => {
    const inferred = inferSpecialistRole(task);
    return {
      name: `${inferred.name}-${idx + 1}`,
      role: inferred.role,
      systemPrompt: inferred.systemPrompt,
      task,
      model: Models.FAST,
      execute: options.customExecutor,
    };
  });

  return runParallelSwarm(specs, options);
}
