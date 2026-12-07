// ════════════════════════════════════════════════════════════════════════════════
// src/workflow/dagPlanner.ts — 1-Call Schema-Locked Multi-Task DAG Planner
// Converts a compound Hinglish/English multi-task user request into a validated
// parallel DAG (CreateWorkflowParams) directly runnable on Phase 6.5 WorkflowEngine.
//
// Strategy for 100% Local LLM speed:
//   1. Fast 0-LLM Deterministic Clause Splitter for clear parallel tasks
//   2. Optional 1-call Ollama JSON-Schema-Locked Planner (format: DAG_PLAN_SCHEMA)
//   3. Strict validateDag() cycle/dependency check + automatic Resource Lane tagging
// ════════════════════════════════════════════════════════════════════════════════

import { chat } from "../llm/client.js";
import { Models } from "../config/models.js";
import { createLogger } from "@utils/logger.js";
import { validateDag } from "./dagEvaluator.js";
import type { CreateWorkflowParams, Workflow, WorkflowStep } from "./types.js";

const log = createLogger("workflow/dagPlanner");

export type ResourceLaneKind = "native_io" | "browser" | "desktop_cua" | "llm";

export interface PlannedDagStepSpec {
  id: string;
  name: string;
  toolId: string;
  lane: ResourceLaneKind;
  dependsOn: string[];
  params: Record<string, unknown>;
}

export interface DagPlanResult {
  workflowParams: CreateWorkflowParams;
  source: "deterministic" | "llm_schema";
  parallelRoots: number;
  lanesUsed: ResourceLaneKind[];
}

const ALLOWED_DAG_TOOLS = [
  "git.status",
  "fs.list_directory",
  "fs.read_file",
  "fs.write_file",
  "fs.search_files",
  "system.info",
  "browser.navigate",
  "browser.extract_text",
  "browser.autonomous_act",
  "shell.execute",
  "cua.click",
] as const;

export function classifyToolLane(toolId: string): ResourceLaneKind {
  if (toolId.startsWith("browser.") || toolId.startsWith("computer.")) return "browser";
  if (toolId.startsWith("cua.")) return "desktop_cua";
  return "native_io";
}

export const DAG_PLAN_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    name: { type: "string" },
    steps: {
      type: "array",
      minItems: 1,
      maxItems: 8,
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          toolId: { type: "string", enum: [...ALLOWED_DAG_TOOLS] },
          dependsOn: { type: "array", items: { type: "string" } },
          params: { type: "object" },
        },
        required: ["id", "name", "toolId", "dependsOn", "params"],
      },
    },
  },
  required: ["name", "steps"],
};

const STATIC_DAG_PLANNER_PROMPT = `You are Creater AI's Multi-Task DAG Planner.
Convert the user's multi-step request into a compact parallel DAG JSON matching the schema.
Rules:
1. Give independent tasks empty dependsOn:[] so they execute in PARALLEL (e.g., git.status and browser.autonomous_web_task run concurrently).
2. If a final step summarizes or writes results from earlier steps, set dependsOn to those step IDs and reference {{steps.<id>.output}}.
3. Use short step IDs: s1, s2, s3...
4. Output ONLY valid JSON.`;

/**
 * 0-LLM Deterministic Clause Parser for clear compound requests
 * (e.g. "git status check kar, internshala pe react internship search kar, aur summary save kar").
 */
export function tryDeterministicDagPlan(userGoal: string): DagPlanResult | null {
  const raw = userGoal.trim();
  const words = raw.split(/\s+/).filter(Boolean);
  // Only intercept short, genuinely simple 0-LLM utility chains (<= 25 words, single sentence)
  if (words.length > 25) return null;
  if (/\r?\n/.test(raw)) return null;
  if (/(?:[.!?]\s+[A-Za-z0-9])/.test(raw)) return null;
  if (
    /\b(?:compare|comparison|synthesiz\w*|multi[- ]?tab|\btabs?\b|research|report|architecture|project|scaffold|validat\w*|fallback|unavailable|recover\w*|pause|resume|cite|citation|official\s+docs?|parallel|subtasks?|merge|deduplicat\w*|follow[- ]?up|step\s+\d+|reopen|verify)\b/i.test(
      raw
    )
  ) {
    return null;
  }

  // Split numbered lists or explicit Hinglish/English multi-task conjunctions
  const clauses = raw
    .split(/(?:\s*(?:,|;|\band\b|\baur\b|\bthen\b|\bfir\b|\bphir\b)\s+|\s*\d+\)\s*)/i)
    .map((c) => c.trim())
    .filter((c) => c.length >= 4);

  if (clauses.length < 2) return null;

  const specs: PlannedDagStepSpec[] = [];
  let seq = 0;

  for (const clause of clauses) {
    const lower = clause.toLowerCase();
    const id = `s${++seq}`;

    if (/\bgit\s+status\b|\brepo\s+status\b/.test(lower)) {
      specs.push({
        id,
        name: "Check Git Status",
        toolId: "git.status",
        lane: "native_io",
        dependsOn: [],
        params: {},
      });
    } else if (/\bsystem\s+info\b|\bcpu\b|\bram\b|\bbattery\b/.test(lower)) {
      specs.push({
        id,
        name: "Inspect System Info",
        toolId: "system.info",
        lane: "native_io",
        dependsOn: [],
        params: {},
      });
    } else if (
      (/\b(list|show|dikha|bata)\b/.test(lower) && /\b(files?|folder|dir|directory|project)\b/.test(lower)) ||
      /\bfiles?\s+list\b/.test(lower)
    ) {
      specs.push({
        id,
        name: "List Directory Files",
        toolId: "fs.list_directory",
        lane: "native_io",
        dependsOn: [],
        params: { path: "." },
      });
    } else if (
      /\b(search|find|open|fill|apply|form|internshala|linkedin|github|amazon|youtube|google|website|portal)\b/.test(lower)
    ) {
      specs.push({
        id,
        name: `Web Task: ${clause.slice(0, 48)}`,
        toolId: "browser.autonomous_act",
        lane: "browser",
        dependsOn: [],
        params: { goal: clause },
      });
    } else if (
      /\b(save|write|likh|store)\b/i.test(lower) &&
      (/\b(summary|notes?|report|file|result)\b/i.test(lower) || /\.[a-z0-9]{2,4}\b/i.test(lower))
    ) {
      const priorIds = specs.map((s) => s.id);
      const outputTemplate =
        priorIds.length > 0
          ? priorIds.map((pid) => `## ${pid}\n{{steps.${pid}.output}}`).join("\n\n")
          : clause;
      const fileMatch = /([a-z0-9_.\-/\\]+\.(?:md|txt|json))/i.exec(clause);
      specs.push({
        id,
        name: "Save Combined Summary",
        toolId: "fs.write_file",
        lane: "native_io",
        dependsOn: priorIds,
        params: {
          path: fileMatch ? fileMatch[1] : "data/summary.md",
          content: outputTemplate,
        },
      });
    }
  }

  if (specs.length < 2) return null;

  // Require at least one known native utility tool so pure browser/research/write chains
  // flow into runAgentBus -> universalPlan / universalExecutor instead of naive 2-step DAGs.
  const hasNativeUtility = specs.some(
    (s) => s.toolId === "git.status" || s.toolId === "system.info" || s.toolId === "fs.list_directory"
  );
  if (!hasNativeUtility) return null;

  return buildValidatedDagResult(raw, specs, "deterministic");
}

function buildValidatedDagResult(
  goal: string,
  specs: PlannedDagStepSpec[],
  source: "deterministic" | "llm_schema"
): DagPlanResult {
  const validIds = new Set(specs.map((s) => s.id));
  const steps: CreateWorkflowParams["steps"] = specs.map((s) => ({
    id: s.id,
    name: s.name,
    type: "TOOL",
    dependsOn: (s.dependsOn || []).filter((d) => validIds.has(d) && d !== s.id),
    input: {
      toolId: s.toolId,
      params: {
        ...s.params,
        __lane: s.lane,
      },
    },
    metadata: {
      lane: s.lane,
    },
  }));

  // Validate DAG (reject cycles / broken refs using Phase 6.5 dagEvaluator)
  const checkWorkflow: Workflow = {
    id: "dag_preview",
    name: goal.slice(0, 60),
    status: "PENDING",
    currentStepIndex: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    steps: steps.map(
      (s, idx): WorkflowStep => ({
        id: s.id || `s${idx + 1}`,
        name: s.name,
        type: s.type,
        status: "PENDING",
        input: s.input,
        dependsOn: s.dependsOn,
        retryCount: 0,
        metadata: s.metadata,
      })
    ),
  };

  try {
    validateDag(checkWorkflow);
  } catch (err) {
    log.warn("Planned DAG had dependency issues; normalizing to safe linear order", {
      error: err instanceof Error ? err.message : String(err),
    });
    for (let i = 0; i < steps.length; i++) {
      steps[i]!.dependsOn = i === 0 ? [] : [steps[i - 1]!.id!];
    }
  }

  const parallelRoots = steps.filter((s) => !s.dependsOn || s.dependsOn.length === 0).length;
  const lanesUsed = Array.from(new Set(specs.map((s) => s.lane)));

  return {
    workflowParams: {
      name: `DAG: ${goal.slice(0, 60)}`,
      description: goal,
      steps,
      metadata: {
        plannerSource: source,
        parallelRoots,
        lanesUsed,
        maxConcurrency: 4,
      },
    },
    source,
    parallelRoots,
    lanesUsed,
  };
}

/**
 * Plans a multi-task parallel DAG using 0-LLM deterministic parsing first,
 * falling back to 1 schema-locked local Ollama call for free-form multi-step goals.
 */
export async function planMultiTaskDag(
  userGoal: string,
  options?: { allowLlm?: boolean }
): Promise<DagPlanResult | null> {
  // 1. Fast 0-LLM deterministic path
  const det = tryDeterministicDagPlan(userGoal);
  if (det) {
    log.info("Compiled multi-task DAG deterministically (0 LLM calls)", {
      steps: det.workflowParams.steps.length,
      parallelRoots: det.parallelRoots,
      lanesUsed: det.lanesUsed,
    });
    return det;
  }

  if (options?.allowLlm === false) return null;

  // 2. Single Schema-Locked Local Ollama Call
  try {
    const raw = await chat({
      model: Models.PRIMARY,
      messages: [
        { role: "system", content: STATIC_DAG_PLANNER_PROMPT },
        { role: "user", content: `USER REQUEST: "${userGoal}"` },
      ],
      format: DAG_PLAN_JSON_SCHEMA,
      priority: "active",
      options: { temperature: 0, num_predict: 380 },
    });

    const match = /\{[\s\S]*\}/.exec(raw);
    if (!match) return null;
    const parsed = JSON.parse(match[0]) as {
      name?: string;
      steps?: Array<{
        id?: string;
        name?: string;
        toolId?: string;
        dependsOn?: string[];
        params?: Record<string, unknown>;
      }>;
    };

    if (!Array.isArray(parsed.steps) || parsed.steps.length === 0) return null;

    const specs: PlannedDagStepSpec[] = parsed.steps.map((s, idx) => {
      const toolId = s.toolId && (ALLOWED_DAG_TOOLS as readonly string[]).includes(s.toolId)
        ? s.toolId
        : "shell.execute";
      return {
        id: s.id || `s${idx + 1}`,
        name: s.name || `Step ${idx + 1}`,
        toolId,
        lane: classifyToolLane(toolId),
        dependsOn: Array.isArray(s.dependsOn) ? s.dependsOn : [],
        params: s.params && typeof s.params === "object" ? s.params : {},
      };
    });

    return buildValidatedDagResult(userGoal, specs, "llm_schema");
  } catch (err) {
    log.warn("Schema DAG planner failed cleanly", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
