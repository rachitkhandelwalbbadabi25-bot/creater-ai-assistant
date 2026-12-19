/* src/orchestration/complexityDetector.ts */

import { logPerf } from "@utils/perf.js";
import { createLogger } from "@utils/logger.js";

export type ComplexityLevel = "low" | "medium" | "high";
export type Mode = "legacy" | "multi-agent";

export interface ComplexityResult {
  complexity: ComplexityLevel;
  score: number; // 0‑100 score
  mode: Mode;
}

const log = createLogger("[COMPLEXITY_DETECTOR]");

// Legacy protection matchers
const legacyPhrases = [
  "hello",
  "hi",
  "hey",
  "how are you",
  "thanks",
  "thank you",
  "good morning",
  "good night",
  "what are you doing",
  "help"
];

// Keyword sets
const planningKeywords = ["plan", "design", "architecture", "create", "build", "develop"];
const researchKeywords = ["research", "study", "analyze", "investigate", "explore"];
const projectKeywords = ["project", "prototype", "product", "feature", "module"];

/**
 * Deterministic complexity detection engine.
 * Protects casual conversations and greetings to remain in legacy mode.
 */
export function detectComplexity(input: string): ComplexityResult {
  const start = Date.now();
  const cleanedInput = input.trim().toLowerCase().replace(/[!.?]+$/g, "");

  // Legacy Path Protection: Greetings, casual conversation, emotional support
  const isLegacyPhrase = legacyPhrases.some((phrase) => cleanedInput === phrase || cleanedInput.startsWith(phrase + " "));
  const words = input.trim().split(/\s+/);
  const wordCount = words.length;

  if (isLegacyPhrase || wordCount < 4) {
    logPerf(log, "Complexity detection completed (forced legacy)", start, { wordCount, complexity: "low", mode: "legacy" });
    return {
      complexity: "low",
      score: 10,
      mode: "legacy",
    };
  }

  // Count occurrences of keyword groups
  const countKeywords = (list: string[]) =>
    words.filter((w) => list.includes(w.toLowerCase())).length;

  const planningScore = countKeywords(planningKeywords);
  const researchScore = countKeywords(researchKeywords);
  const projectScore = countKeywords(projectKeywords);

  // Detect compound multi-step action workflows (e.g. "search X and save summary into file.txt",
  // "write HTML page in a.html, then check what files exist in dir")
  const hasCompoundChain =
    /\b(?:and|then|aur)\s+(?:please\s+)?(?:save|write|create|summarize|list|check|read|verify|send|post|put|show)\b/i.test(cleanedInput) ||
    (/\b(?:search|research|find|look\s+up)\b/i.test(cleanedInput) &&
      /\b(?:save|write|summary|summarize|file|document|report|html)\b/i.test(cleanedInput)) ||
    (/\b(?:write|create|save)\b/i.test(cleanedInput) &&
      /\b[a-z0-9_.-]+\/[a-z0-9_./-]+\.[a-z0-9]{1,6}\b/i.test(input));

  // Simple weighted score (0‑100)
  let score = 0;
  score += Math.min(wordCount, 50) * 1; // each word up to 50 contributes 1 point
  score += planningScore * 15;
  score += researchScore * 10;
  score += projectScore * 12;
  if (hasCompoundChain) score += 25;

  // Determine level
  let complexity: ComplexityLevel = "low";
  if (score > 40) complexity = "high";
  else if (score > 20) complexity = "medium";

  // Only escalate to multi-agent orchestration when an actual planning/research/project/compound
  // task signal is present — never force 21+ word casual Hinglish/English chat into runAgentBus!
  const hasActionOrTaskSignal =
    hasCompoundChain || planningScore > 0 || researchScore > 0 || projectScore > 0;
  const mode: Mode = complexity !== "low" && hasActionOrTaskSignal ? "multi-agent" : "legacy";

  logPerf(log, "Complexity detection completed", start, { wordCount, score, complexity, mode });
  return { complexity, score, mode };
}
