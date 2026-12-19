// ════════════════════════════════════════════════════════════════════════════════
// src/llm/structuredOutput.ts — Strict Zod Structured-Output Engine (BAML-style)
// Guarantees valid typed JSON outputs even from small local 1.5B / 3B models by:
//   1. Extracting JSON cleanly from markdown fences or prose wrappers
//   2. Auto-repairing common small-model syntax glitches (trailing commas)
//   3. Validating with Zod & running 1 targeted self-correction retry on mismatch
// ════════════════════════════════════════════════════════════════════════════════

import type { ZodType, ZodError } from "zod";
import { chat, type ChatMessage } from "./client.js";
import { Models } from "@config/models.js";
import { createLogger } from "@utils/logger.js";

const log = createLogger("llm/structuredOutput");

export interface StructuredGenerateOptions<T> {
  schema: ZodType<T>;
  schemaHint: string;
  systemPrompt?: string;
  userPrompt: string;
  model?: string;
  maxRetries?: number;
  temperature?: number;
  /** Optional custom LLM invoker (useful for testing or custom backends) */
  invokeLlm?: (messages: ChatMessage[]) => Promise<string>;
}

export interface StructuredGenerateResult<T> {
  ok: boolean;
  data?: T;
  raw?: string;
  attempts: number;
  error?: string;
}

/**
 * Extracts and parses the first valid JSON object or array from noisy LLM output.
 */
export function extractAndRepairJson(raw: string): unknown {
  const trimmed = raw.trim();

  // 1. Direct parse fast-path
  try {
    return JSON.parse(trimmed);
  } catch {
    // continue to extraction
  }

  // 2. Markdown code fence extraction (```json ... ``` or ``` ... ```)
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch?.[1]?.trim() ?? trimmed;

  // 3. Slice outermost { ... } or [ ... ]
  const firstObj = candidate.indexOf("{");
  const firstArr = candidate.indexOf("[");
  let startIdx = -1;
  let openChar = "{";
  let closeChar = "}";

  if (firstObj !== -1 && (firstArr === -1 || firstObj < firstArr)) {
    startIdx = firstObj;
    openChar = "{";
    closeChar = "}";
  } else if (firstArr !== -1) {
    startIdx = firstArr;
    openChar = "[";
    closeChar = "]";
  }

  const sliced =
    startIdx !== -1
      ? candidate.slice(startIdx, candidate.lastIndexOf(closeChar) + 1 || candidate.length)
      : candidate;

  // 4. Repair common small-model JSON glitches (trailing commas before } or ])
  const repaired = sliced
    .replace(/,\s*([}\]])/g, "$1")
    .replace(/^\uFEFF/, "")
    .trim();

  if (!repaired.startsWith(openChar)) {
    throw new Error("No JSON object or array found in model output");
  }

  return JSON.parse(repaired);
}

function formatZodIssues(err: ZodError): string {
  return err.issues
    .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
    .join("; ");
}

/**
 * Generates and strictly validates a typed object from a local or cloud LLM.
 */
export async function generateStructured<T>(
  opts: StructuredGenerateOptions<T>
): Promise<StructuredGenerateResult<T>> {
  const maxRetries = Math.max(0, Math.min(3, opts.maxRetries ?? 1));
  const model = opts.model ?? Models.FAST;

  const systemContent = [
    opts.systemPrompt?.trim() || "You are a precise structured data generator.",
    "Respond ONLY with valid JSON matching this schema (no markdown, no explanation):",
    opts.schemaHint,
  ].join("\n\n");

  const messages: ChatMessage[] = [
    { role: "system", content: systemContent },
    { role: "user", content: opts.userPrompt },
  ];

  let lastRaw = "";
  let lastError = "Unknown validation error";

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const raw = opts.invokeLlm
        ? await opts.invokeLlm(messages)
        : await chat({
            model,
            messages,
            format: "json",
            options: {
              temperature: opts.temperature ?? 0.1,
              num_predict: 1024,
            },
          });

      lastRaw = raw;
      const parsedJson = extractAndRepairJson(raw);
      const validation = opts.schema.safeParse(parsedJson);

      if (validation.success) {
        return {
          ok: true,
          data: validation.data,
          raw,
          attempts: attempt,
        };
      }

      lastError = `Schema validation failed: ${formatZodIssues(validation.error)}`;
      log.warn("Structured output schema mismatch — requesting targeted fix", {
        attempt,
        model,
        error: lastError,
      });

      messages.push({ role: "assistant", content: raw });
      messages.push({
        role: "user",
        content: `Your JSON failed validation (${lastError}). Output ONLY the corrected valid JSON matching:\n${opts.schemaHint}`,
      });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      log.warn("Structured output parse failed", { attempt, model, error: lastError });
      if (attempt <= maxRetries) {
        messages.push({
          role: "user",
          content: `Invalid JSON (${lastError}). Output ONLY valid JSON matching:\n${opts.schemaHint}`,
        });
      }
    }
  }

  return {
    ok: false,
    raw: lastRaw,
    attempts: maxRetries + 1,
    error: lastError,
  };
}
