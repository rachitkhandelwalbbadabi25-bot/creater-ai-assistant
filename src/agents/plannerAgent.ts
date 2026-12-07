// src/agents/plannerAgent.ts
import { nowMs, logPerf } from "@utils/perf.js";
import { createLogger } from "@utils/logger.js";
import type { AgentSharedContext } from "../orchestration/agentSharedContext.js";
import type { AgentResult } from "../orchestration/agentBus.js";
import {
  decomposeTask,
  validateExecutionPlan,
  type UniversalExecutionPlan,
} from "../orchestration/universalPlan.js";
import { getTaskContext } from "../conversation/taskContextStore.js";
import {
  tryDeterministicDagPlan,
  planMultiTaskDag,
  type DagPlanResult,
} from "../workflow/dagPlanner.js";

export { planMultiTaskDag, type DagPlanResult };

/**
 * Planner Agent – parses a user goal, estimates complexity, selects required agents, and
 * produces an ordered list of execution steps plus a structured UniversalExecutionPlan
 * and optional parallel multi-task DAG plan.
 */
export interface PlannerInput {
  userGoal: string;
}

export interface PlannerOutput {
  goal: string;
  complexity: "low" | "medium" | "high";
  requiredAgents: string[];
  steps: string[];
  universalPlan?: UniversalExecutionPlan;
  dagPlan?: DagPlanResult;
}

const log = createLogger("[PLANNER]");

/** Simple heuristic to estimate complexity based on token count and keyword presence */
function estimateComplexity(goal: string): "low" | "medium" | "high" {
  const wordCount = goal.split(/\s+/).length;
  const complexKeywords = ["plan", "design", "architecture", "create", "build", "analyze"];
  const hasKeyword = complexKeywords.some((kw) => goal.toLowerCase().includes(kw));
  if (wordCount > 30 || hasKeyword) return "high";
  if (wordCount > 15) return "medium";
  return "low";
}

/** Determine which agents are needed for a given complexity */
function selectAgents(complexity: "low" | "medium" | "high"): string[] {
  const base = ["memoryAgent", "reasoningAgent", "executionAgent", "verifierAgent", "responseComposer"];
  if (complexity === "low") return ["memoryAgent", "executionAgent", "responseComposer"];
  if (complexity === "medium") return ["memoryAgent", "reasoningAgent", "executionAgent", "responseComposer"];
  return base; // high complexity – include all agents
}

/** Parse user goal into concrete action-phrase steps the executionAgent keyword-router can match */
function generateSteps(goal: string, _agents: string[]): string[] {
  const g = goal.toLowerCase();

  // ── Browser research / search workflow ──────────────────────────────────────
  const isBrowserSearch =
    (g.includes("open") && (g.includes("google") || g.includes("browser"))) ||
    g.includes("search") ||
    g.includes("look up") ||
    g.includes("find on") ||
    g.includes("research");

  if (isBrowserSearch) {
    // Extract the search query from the goal
    let query = "";

    // Patterns: "search AI agents", "search for AI agents", "look up AI agents"
    const searchMatch =
      goal.match(/search\s+(?:for\s+)?["']?([^"'.]+)["']?/i) ||
      goal.match(/look\s+up\s+["']?([^"'.]+)["']?/i) ||
      goal.match(/research\s+["']?([^"'.]+)["']?/i);
    if (searchMatch) {
      query = searchMatch[1].replace(/\s+and\s+.*/i, "").trim();
    }

    // Detect target provider
    let url = "https://www.google.com";
    if (g.includes("youtube")) url = "https://www.youtube.com";
    else if (g.includes("github")) url = "https://www.github.com";

    const steps: string[] = [
      "open browser",
      `navigate to ${url}`,
    ];
    if (query) {
      steps.push(`search for "${query}"`);
    }
    steps.push("extract text and summarize findings");
    return steps;
  }

  // ── Generic fallback: one step per word-group ────────────────────────────────
  return [
    `process goal: ${goal}`,
    "final response will be composed",
  ];
}

export async function plannerAgent(context: AgentSharedContext & { userGoal: string }): Promise<AgentResult<PlannerOutput>> {
  log.info('[PLANNER_AGENT_START]');
  const started = nowMs();
  log.info('[LLM_CALL] none (plannerAgent)');
  const { userGoal } = context;
  const complexity = estimateComplexity(userGoal);
  log.info('[PLANNER_AGENT_AFTER_COMPLEXITY]', { complexity });
  const requiredAgents = selectAgents(complexity);
  const taskContext = getTaskContext(context.channel || "tui", context.sessionId);
  const universalPlan = decomposeTask(userGoal, {
    activeTarget: taskContext?.activeTarget,
    recentFiles: taskContext?.recentFiles,
    lastPlan: taskContext?.lastPlan,
  });
  const validation = validateExecutionPlan(universalPlan);
  if (!validation.valid) {
    log.warn("[PLANNER_VALIDATION_WARNINGS]", { errors: validation.errors });
  }
  const legacySteps = generateSteps(userGoal, requiredAgents);
  const dagPlan = tryDeterministicDagPlan(userGoal) ?? undefined;
  const steps =
    dagPlan && dagPlan.workflowParams.steps.length > 1
      ? dagPlan.workflowParams.steps.map((s) => s.name)
      : universalPlan.actions.length > 1 && legacySteps[0]?.startsWith("process goal:")
        ? universalPlan.actions.map((a) => a.expectedOutcome)
        : legacySteps;
  log.info('[PLANNER_AGENT_AFTER_STEPS]', {
    stepsCount: steps.length,
    universalActions: universalPlan.actions.length,
    dagParallelRoots: dagPlan?.parallelRoots ?? 0,
  });
  const output: PlannerOutput = {
    goal: userGoal,
    complexity,
    requiredAgents,
    steps,
    universalPlan,
    dagPlan,
  };
  logPerf(log, "Planner completed", started, { complexity, agents: requiredAgents.length });
  log.info('[PLANNER_AGENT_RETURN]');
  return { result: output, metadata: { timingMs: nowMs() - started } };
}


export default plannerAgent;
