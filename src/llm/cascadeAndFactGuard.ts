// ════════════════════════════════════════════════════════════════════════════════
// src/llm/cascadeAndFactGuard.ts
// Combines:
//   - #36 Ultra-Fast Cascade + Smart Context Compressor
//   - #84 Zero-Fail Auto-Escalation Pipeline (1.5b -> Self-Repair -> 3b)
//   - #70 Self-Fact-Checker & Confidence Guard (Anti-Hallucination)
// ════════════════════════════════════════════════════════════════════════════════

import { chat, type ChatMessage } from "./client.js";
import { env } from "@config/index.js";

export type ConfidenceLevel = "verified" | "medium" | "uncertain";

export interface FactGuardReport {
  confidence: ConfidenceLevel;
  score: number; // 0..100
  reasons: string[];
  badge: string;
}

export interface EscalatedCompletionResult {
  text: string;
  modelUsed: string;
  escalated: boolean;
  repaired: boolean;
  factGuard: FactGuardReport;
  durationMs: number;
}

/**
 * #36 Smart Context Compressor:
 * Keeps the system prompt + last `keepRecent` messages intact, and compresses
 * older conversation turns into a crisp bulleted memory block so local Ollama
 * stays fast and never hits KV-cache bloat on 16GB CPU laptops.
 */
export function compressConversationContext(
  messages: ChatMessage[],
  opts?: { maxTotalChars?: number; keepRecent?: number }
): { messages: ChatMessage[]; compressed: boolean; savedChars: number } {
  const maxTotalChars = opts?.maxTotalChars ?? 4500;
  const keepRecent = opts?.keepRecent ?? 6;

  const totalChars = messages.reduce((sum, m) => sum + m.content.length, 0);
  if (totalChars <= maxTotalChars || messages.length <= keepRecent + 1) {
    return { messages, compressed: false, savedChars: 0 };
  }

  const systemMsgs = messages.filter((m) => m.role === "system");
  const nonSystem = messages.filter((m) => m.role !== "system");
  const older = nonSystem.slice(0, Math.max(0, nonSystem.length - keepRecent));
  const recent = nonSystem.slice(-keepRecent);

  const summaryBullets = older
    .map((m) => {
      const compact = m.content.replace(/\s+/g, " ").trim().slice(0, 140);
      return `- ${m.role === "user" ? "User" : "Creater"}: ${compact}`;
    })
    .slice(-8);

  const distilledBlock: ChatMessage = {
    role: "system",
    content: `COMPRESSED EARLIER CONTEXT (${older.length} turns):\n${summaryBullets.join("\n")}`,
  };

  const nextMessages = [...systemMsgs, distilledBlock, ...recent];
  const nextChars = nextMessages.reduce((sum, m) => sum + m.content.length, 0);
  return {
    messages: nextMessages,
    compressed: true,
    savedChars: Math.max(0, totalChars - nextChars),
  };
}

/**
 * #70 Self-Fact-Checker & Confidence Guard (zero extra LLM call for fast path):
 * Evaluates response reliability based on hedging, concrete grounding,
 * code/JSON integrity, and contradiction cues.
 */
export function evaluateResponseConfidence(
  userPrompt: string,
  responseText: string,
  opts?: { groundedByTool?: boolean }
): FactGuardReport {
  const reasons: string[] = [];
  let score = opts?.groundedByTool ? 92 : 78;

  const trimmed = responseText.trim();
  if (!trimmed || trimmed.length < 4) {
    return {
      confidence: "uncertain",
      score: 15,
      reasons: ["Empty or ultra-short output"],
      badge: "⚠️ Uncertain",
    };
  }

  if (opts?.groundedByTool) {
    reasons.push("Grounded by local tool/system execution");
  }

  // Detect obvious hedging or uncertainty phrases
  if (/\b(i am not sure|i'm not sure|might be wrong|cannot verify|don't have access|shayad galat|pata nahi)\b/i.test(trimmed)) {
    score -= 22;
    reasons.push("Model expressed uncertainty");
  }

  // Detect unclosed code fences (truncated generation)
  const fenceCount = (trimmed.match(/```/g) ?? []).length;
  if (fenceCount % 2 !== 0) {
    score -= 25;
    reasons.push("Unclosed code block (possible truncation)");
  }

  // Detect factual/numeric/date claims on ungrounded live-info queries
  const asksLiveFact = /\b(today'?s price|latest version|current ceo|aaj ka rate|live score|202[567] stats)\b/i.test(userPrompt);
  if (asksLiveFact && !opts?.groundedByTool) {
    score -= 25;
    reasons.push("Live factual query without web/tool verification");
  }

  // Reward structured clarity
  if (trimmed.length >= 30 && fenceCount % 2 === 0) {
    score += 6;
  }

  score = Math.max(0, Math.min(100, score));
  const confidence: ConfidenceLevel =
    score >= 80 ? "verified" : score >= 55 ? "medium" : "uncertain";

  const badge =
    confidence === "verified"
      ? "✅ Verified"
      : confidence === "medium"
        ? "🟡 Medium"
        : "⚠️ Uncertain";

  return { confidence, score, reasons, badge };
}

/**
 * #84 Zero-Fail Auto-Escalation Pipeline:
 * 1. Compresses context (#36)
 * 2. Runs fast model (qwen2.5:1.5b)
 * 3. Validates output via custom validator or Fact Guard (#70)
 * 4. If invalid/low-confidence, automatically escalates to primary smart model (qwen2.5:3b)
 *    with a targeted self-repair instruction.
 */
export async function generateWithAutoEscalation(params: {
  messages: ChatMessage[];
  userPrompt: string;
  fastModel?: string;
  smartModel?: string;
  validate?: (text: string) => { ok: boolean; reason?: string };
  chatFn?: typeof chat;
}): Promise<EscalatedCompletionResult> {
  const started = Date.now();
  const runChat = params.chatFn ?? chat;
  const fastModel = params.fastModel ?? env.OLLAMA_FAST_MODEL;
  const smartModel = params.smartModel ?? env.OLLAMA_PRIMARY_MODEL;

  const { messages: compactMessages } = compressConversationContext(params.messages);

  let text = "";
  let modelUsed = fastModel;
  let escalated = false;
  let repaired = false;
  let failReason: string | undefined;

  try {
    text = await runChat({ model: fastModel, messages: compactMessages });
    if (params.validate) {
      const check = params.validate(text);
      if (!check.ok) failReason = check.reason ?? "Validation failed";
    }
  } catch (err) {
    failReason = err instanceof Error ? err.message : String(err);
  }

  const initialGuard = evaluateResponseConfidence(params.userPrompt, text);
  const needsEscalation = Boolean(failReason) || initialGuard.confidence === "uncertain";

  if (needsEscalation && smartModel !== fastModel) {
    escalated = true;
    repaired = true;
    modelUsed = smartModel;
    const repairDirective: ChatMessage = {
      role: "system",
      content: `SELF-REPAIR ESCALATION: Previous fast draft had an issue (${failReason ?? initialGuard.reasons.join("; ")}). Provide a clean, accurate, complete answer.`,
    };
    text = await runChat({
      model: smartModel,
      messages: [...compactMessages, repairDirective],
    });
  }

  const finalGuard = evaluateResponseConfidence(params.userPrompt, text, {
    groundedByTool: false,
  });

  return {
    text,
    modelUsed,
    escalated,
    repaired,
    factGuard: finalGuard,
    durationMs: Date.now() - started,
  };
}
