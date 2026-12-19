// ════════════════════════════════════════════════════════════════════════════════
// src/skills/runner.ts — Shared Skill Execution Engine (used by SkillAgent & Web API)
// ════════════════════════════════════════════════════════════════════════════════

import { dispatchTool } from "@tools/dispatcher.js";
import { createLogger } from "@utils/logger.js";
import { recordSkillUsage, type Skill } from "./manager.js";
import { runFabricPattern } from "./fabricPatterns.js";

const log = createLogger("skills/runner");

export interface SkillStepRunResult {
  index: number;
  step: string;
  mode: "tool" | "prompt" | "fabric";
  status: "success" | "failed";
  output: string;
  durationMs: number;
  error?: string;
}

export interface SkillExecutionReport {
  skillId: string;
  skillName: string;
  success: boolean;
  totalDurationMs: number;
  stepResults: SkillStepRunResult[];
  summary: string;
}

function formatStepOutput(value: unknown): string {
  if (value === null || value === undefined) return "OK";
  if (typeof value === "string") {
    return value.length > 1200 ? `${value.slice(0, 1200)}...` : value;
  }
  try {
    const json = JSON.stringify(value, null, 2);
    return json.length > 1200 ? `${json.slice(0, 1200)}...` : json;
  } catch {
    return String(value);
  }
}

function parseStepArgs(argsRaw: string): Record<string, unknown> {
  const trimmed = argsRaw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    // Attempt forgiving JS-object-like key quoting: { path: "./" } -> { "path": "./" }
    try {
      const fixed = trimmed
        .replace(/([{,]\s*)([a-zA-Z0-9_]+)\s*:/g, '$1"$2":')
        .replace(/'/g, '"');
      const parsed = JSON.parse(fixed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through
    }
    throw new Error(`Invalid JSON arguments: ${trimmed}`);
  }
}

/**
 * Executes every step of a Skill sequentially, supporting both:
 * 1) Tool calls: `category.tool_name({ "arg": "value" })`
 * 2) AI Prompt / Natural instructions: `prompt: Do X` or plain text instruction
 */
export async function executeSkill(
  skill: Skill,
  options?: { channel?: "tui" | "web" | "telegram" | "voice"; inputText?: string }
): Promise<SkillExecutionReport> {
  const startedAll = Date.now();
  const stepResults: SkillStepRunResult[] = [];
  let allSucceeded = true;

  log.info(`Running skill: ${skill.name} (${skill.steps.length} step(s))`);

  for (let i = 0; i < skill.steps.length; i++) {
    const rawStep = skill.steps[i]!.trim();
    if (!rawStep) continue;

    const stepStart = Date.now();
    const fabricMatch = rawStep.match(/^fabric:([a-zA-Z0-9_-]+)$/i);
    const toolMatch = rawStep.match(/^([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+)\(([\s\S]*)\)$/);

    if (fabricMatch) {
      const patternId = fabricMatch[1]!;
      const payload = (options?.inputText || "").trim() || `${skill.name}: ${skill.description}`;
      const fabricRes = await runFabricPattern(patternId, payload);
      if (fabricRes.ok && fabricRes.output) {
        stepResults.push({
          index: i + 1,
          step: rawStep,
          mode: "fabric",
          status: "success",
          output: formatStepOutput(fabricRes.output),
          durationMs: Date.now() - stepStart,
        });
      } else {
        allSucceeded = false;
        stepResults.push({
          index: i + 1,
          step: rawStep,
          mode: "fabric",
          status: "failed",
          output: "",
          error: fabricRes.error || `Fabric pattern "${patternId}" failed.`,
          durationMs: Date.now() - stepStart,
        });
        break;
      }
    } else if (toolMatch) {
      const [, category, toolId, argsRaw] = toolMatch;
      try {
        const args = parseStepArgs(argsRaw || "");
        const result = await dispatchTool(`${category}.${toolId}`, args);
        stepResults.push({
          index: i + 1,
          step: rawStep,
          mode: "tool",
          status: "success",
          output: formatStepOutput(result),
          durationMs: Date.now() - stepStart,
        });
      } catch (err) {
        allSucceeded = false;
        const errMsg = err instanceof Error ? err.message : String(err);
        log.error(`Skill step failed: ${rawStep}`, err);
        stepResults.push({
          index: i + 1,
          step: rawStep,
          mode: "tool",
          status: "failed",
          output: "",
          error: errMsg,
          durationMs: Date.now() - stepStart,
        });
        break;
      }
    } else {
      // Natural language / prompt step -> delegate lazily to supervisor processMessage
      const promptText = rawStep.replace(/^prompt:\s*/i, "").trim();
      try {
        const { processMessage } = await import("@graph/supervisor.js");
        const reply = await processMessage(promptText, options?.channel || "web");
        stepResults.push({
          index: i + 1,
          step: rawStep,
          mode: "prompt",
          status: "success",
          output: formatStepOutput(reply),
          durationMs: Date.now() - stepStart,
        });
      } catch (err) {
        allSucceeded = false;
        const errMsg = err instanceof Error ? err.message : String(err);
        log.error(`Skill prompt step failed: ${rawStep}`, err);
        stepResults.push({
          index: i + 1,
          step: rawStep,
          mode: "prompt",
          status: "failed",
          output: "",
          error: errMsg,
          durationMs: Date.now() - stepStart,
        });
        break;
      }
    }
  }

  recordSkillUsage(skill);

  const totalDurationMs = Date.now() - startedAll;
  const lines = [
    `⚡ Executed skill **${skill.name}** (${allSucceeded ? "Success" : "Partial / Failed"} • ${totalDurationMs}ms)`,
    "",
    ...stepResults.map((r) => {
      const icon = r.status === "success" ? "✅" : "❌";
      const detail = r.status === "success" ? r.output.slice(0, 400) : r.error || "Unknown error";
      return `${icon} **Step ${r.index}** \`${r.step}\` (${r.durationMs}ms)\n${detail}`;
    }),
  ];

  return {
    skillId: skill.id,
    skillName: skill.name,
    success: allSucceeded,
    totalDurationMs,
    stepResults,
    summary: lines.join("\n"),
  };
}
