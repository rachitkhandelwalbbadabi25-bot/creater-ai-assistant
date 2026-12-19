// ════════════════════════════════════════════════════════════════════════════════
// src/orchestration/promptEvolver.ts
// Combines:
//   - #33 Auto-Evolving Agent Optimizer (rewrites & upgrades agent prompts from feedback)
//   - #57 "Dream Mode" Nightly Brain Consolidation (/dream)
// ════════════════════════════════════════════════════════════════════════════════

import {
  listCustomAgents,
  updateCustomAgent,
  addEvolutionRule,
  listEvolutionRules,
  reportAgentSpawned,
  reportAgentFinished,
} from "./agentTelemetry.js";
import { runForgettingCurveSweep, listTrackedMemories } from "@memory/memoryDecay.js";
import { listChatThreads } from "@memory/chatThreads.js";
import { chat } from "@llm/client.js";
import { env } from "@config/index.js";

export interface PromptEvolutionResult {
  agentId: string;
  agentName: string;
  previousPrompt: string;
  evolvedPrompt: string;
  reason: string;
  promoted: boolean;
}

export interface DreamModeReport {
  threadsReviewed: number;
  memoriesActive: number;
  memoriesPinned: number;
  memoriesArchived: number;
  rulesActive: number;
  insightSaved: string;
  durationMs: number;
  summary: string;
}

/**
 * #33 Auto-Evolving Agent Optimizer:
 * Takes a custom agent + user feedback/failure note, crafts a sharper upgraded
 * system prompt, and promotes it permanently in SQLite.
 */
export async function evolveCustomAgentPrompt(params: {
  agentId: string;
  feedback: string;
  useLlm?: boolean;
}): Promise<PromptEvolutionResult | null> {
  const agent = listCustomAgents().find((a) => a.id === params.agentId);
  if (!agent) return null;

  const started = Date.now();
  reportAgentSpawned({
    id: "evolutionEngine",
    name: "Self-Evolution Engine",
    role: "Prompt Optimizer",
    kind: "builtin",
    model: env.OLLAMA_FAST_MODEL,
    task: `Evolving @${agent.name} from feedback: ${params.feedback.slice(0, 80)}`,
  });

  let evolvedPrompt = `${agent.systemPrompt}\n\n[Evolved Improvement]: ${params.feedback.trim()}`;

  if (params.useLlm !== false) {
    try {
      const candidate = await chat({
        model: env.OLLAMA_FAST_MODEL,
        messages: [
          {
            role: "system",
            content:
              "You are a concise AI prompt engineer. Rewrite the given agent system prompt to incorporate the user's feedback clearly in under 120 words. Return ONLY the rewritten system prompt.",
          },
          {
            role: "user",
            content: `Current prompt:\n${agent.systemPrompt}\n\nFeedback / Failure to fix:\n${params.feedback}`,
          },
        ],
      });
      if (candidate.trim().length >= 20) {
        evolvedPrompt = candidate.trim();
      }
    } catch {
      // Offline/fast deterministic fallback already set above
    }
  }

  updateCustomAgent(agent.id, { systemPrompt: evolvedPrompt });
  addEvolutionRule(
    `Evolved @${agent.name}: ${params.feedback.trim().slice(0, 140)}`,
    "auto_lesson",
    "prompt-evolver"
  );

  reportAgentFinished({
    id: "evolutionEngine",
    ok: true,
    output: `Promoted evolved prompt for @${agent.name}`,
    durationMs: Date.now() - started,
  });

  return {
    agentId: agent.id,
    agentName: agent.name,
    previousPrompt: agent.systemPrompt,
    evolvedPrompt,
    reason: params.feedback.trim(),
    promoted: true,
  };
}

/**
 * #57 "Dream Mode" Nightly Brain Consolidation (/dream):
 * Sweeps forgetting-curve memory decay, reviews recent chat threads & rules,
 * distills a clean daily insight, and awards Evolution XP.
 */
export async function runDreamModeConsolidation(): Promise<DreamModeReport> {
  const started = Date.now();
  reportAgentSpawned({
    id: "dreamEngine",
    name: "Dream Mode Consolidator",
    role: "Nightly Brain Upgrade",
    kind: "builtin",
    model: "local-native",
    task: "Consolidating memories, threads, and evolution patterns",
  });

  const sweep = runForgettingCurveSweep();
  const threads = listChatThreads(undefined, 20);
  const rules = listEvolutionRules(30);
  const memories = listTrackedMemories({ limit: 25 });

  const topTopics = threads
    .slice(0, 5)
    .map((t) => t.title)
    .filter((t) => t && t !== "New Chat");

  const insightSaved =
    topTopics.length > 0
      ? `Dream consolidation: Active focus areas -> ${topTopics.join(", ")} (${sweep.activeCount} active memories, ${rules.length} rules).`
      : `Dream consolidation complete: ${sweep.activeCount} active memories, ${sweep.pinnedCount} pinned, ${rules.length} learned rules.`;

  addEvolutionRule(insightSaved, "auto_lesson", "dream-mode");

  const durationMs = Date.now() - started;
  reportAgentFinished({
    id: "dreamEngine",
    ok: true,
    output: insightSaved,
    durationMs,
  });

  const summary = [
    `🌙 **Dream Mode Brain Consolidation Complete** (${durationMs}ms)`,
    `• **Threads Reviewed:** ${threads.length}`,
    `• **Memories:** ${sweep.activeCount} active • ${sweep.pinnedCount} pinned • ${sweep.archivedCount} stale archived (total tracked: ${memories.length})`,
    `• **Self-Evolution Rules:** ${rules.length + 1} (+1 Dream Insight saved)`,
    topTopics.length > 0 ? `• **Recent Focus Topics:** ${topTopics.join(" | ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    threadsReviewed: threads.length,
    memoriesActive: sweep.activeCount,
    memoriesPinned: sweep.pinnedCount,
    memoriesArchived: sweep.archivedCount,
    rulesActive: rules.length + 1,
    insightSaved,
    durationMs,
    summary,
  };
}
