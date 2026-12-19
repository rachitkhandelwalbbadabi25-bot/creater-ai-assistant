// ════════════════════════════════════════════════════════════════════════════════
// src/graph/skillAgent.ts — Orchestrates the execution of pre-defined skills
// ════════════════════════════════════════════════════════════════════════════════

import type { GraphState } from "./state.js";
import { findMatchingSkill } from "@skills/manager.js";
import { executeSkill } from "@skills/runner.js";
import { createLogger } from "@utils/logger.js";

const log = createLogger("graph/skillAgent");

/**
 * Skill Agent Node — Executes a sequence of predefined steps via the shared Skill Runner.
 */
export async function skillAgentNode(state: GraphState): Promise<GraphState> {
  log.info("Executing Skill Agent Node...");

  const skill = findMatchingSkill(state.currentInput);
  if (!skill) {
    log.warn("No matching skill found for input");
    return {
      ...state,
      currentStep: "responding",
      response: "I found a trigger for a skill, but the skill file is missing or invalid.",
    };
  }

  const report = await executeSkill(skill, {
    channel: state.channel,
    inputText: state.currentInput,
  });

  return {
    ...state,
    response: report.summary,
    currentStep: "responding",
  };
}
