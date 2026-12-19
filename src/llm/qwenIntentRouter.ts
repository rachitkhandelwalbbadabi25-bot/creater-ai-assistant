// ════════════════════════════════════════════════════════════════════════════════
// src/llm/qwenIntentRouter.ts — Structured Intent Router (qwen3:4b, zero regex)
// Uses Ollama `qwen3:4b` with `think: false`, `format: "json"`, and strict Zod
// validation to route ANY natural English, Hinglish, or typo-heavy user message
// directly to OS / CUA tools — replacing fragile hardcoded keyword/regex rules.
// ════════════════════════════════════════════════════════════════════════════════

import { z } from "zod";
import { env } from "@config/index.js";
import { createLogger } from "@utils/logger.js";
import { executeFastOsControl, type OsControlAction } from "../tools/osFastControls.js";
import { advancedCuaEngine } from "../cua/cuaEngine.js";
import { pressDesktopKey } from "../tools/laptop/desktopControl.js";
import {
  resolveNumberedElement,
  scanNumberedUiElements,
  showOverlayBoxes,
} from "../cua/showNumbersOverlay.js";

const log = createLogger("llm/qwenIntentRouter");

export const DEFAULT_ROUTER_MODEL = process.env.OLLAMA_ROUTER_MODEL?.trim() || "qwen3:4b";
export const MIN_INTENT_CONFIDENCE = 0.75;

const REFLEX_KEYS = {
  scroll_down: "{PGDN}",
  scroll_up: "{PGUP}",
  page_bottom: "^{END}",
  page_top: "^{HOME}",
  go_back: "%{LEFT}",
  go_forward: "%{RIGHT}",
  close_tab: "^w",
  reopen_tab: "^+t",
  next_tab: "^{TAB}",
  prev_tab: "^+{TAB}",
  switch_window: "%{TAB}",
  refresh: "{F5}",
} as const;

export const RoutedIntentSchema = z.object({
  tool: z.enum([
    "volume_set",
    "volume_step",
    "volume_mute",
    "brightness_set",
    "media_control",
    "lock_screen",
    "screenshot",
    "cua_reflex",
    "cua_show_numbers",
    "cua_click_number",
    "chat",
  ]),
  confidence: z.number().min(0).max(1),
  value: z.number().optional(),
  delta: z.number().optional(),
  command: z.enum(["play_pause", "next", "prev"]).optional(),
  reflex: z
    .enum([
      "scroll_down",
      "scroll_up",
      "page_bottom",
      "page_top",
      "go_back",
      "go_forward",
      "close_tab",
      "reopen_tab",
      "next_tab",
      "prev_tab",
      "switch_window",
      "refresh",
    ])
    .optional(),
  number: z.number().int().positive().optional(),
});

export type RoutedIntent = z.infer<typeof RoutedIntentSchema>;

export interface QwenRouterOptions {
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  minConfidence?: number;
  fetchImpl?: typeof fetch;
}

export interface QwenRouteExecutionResult {
  handled: boolean;
  toolName?: string;
  reply: string;
  intent?: RoutedIntent;
}

const ROUTER_SYSTEM_PROMPT = `You are a strict intent classifier for a Windows personal AI assistant (supports English, Hinglish, and typos).
Given the user message, respond ONLY with a valid JSON object matching:
{
  "tool": "volume_set" | "volume_step" | "volume_mute" | "brightness_set" | "media_control" | "lock_screen" | "screenshot" | "cua_reflex" | "cua_show_numbers" | "cua_click_number" | "chat",
  "confidence": 0.0 to 1.0,
  "value": number (optional, 0-100 for volume_set, 5-100 for brightness_set),
  "delta": number (optional, +10 or -10 for volume_step),
  "command": "play_pause" | "next" | "prev" (optional, for media_control),
  "reflex": "scroll_down" | "scroll_up" | "page_bottom" | "page_top" | "go_back" | "go_forward" | "close_tab" | "reopen_tab" | "next_tab" | "prev_tab" | "switch_window" | "refresh" (optional, for cua_reflex),
  "number": integer (optional, for cua_click_number)
}

Rules:
- Understand ANY typo or Hinglish phrasing (e.g. "increaes vlomume to 90" -> volume_set value=90, "awaaz thodi badhao" -> volume_step delta=10, "screen dim kar" -> brightness_set value=25, "tab band karo" -> cua_reflex close_tab).
- If the user is asking a question, chatting, coding, or talking ABOUT volume/brightness conceptually (e.g. "how do I increase YouTube volume?"), ALWAYS return {"tool":"chat","confidence":1.0}.
- If unsure, return {"tool":"chat","confidence":0.0}.`;

/**
 * Strips Qwen3 `<think>...</think>` blocks if any leak into model output.
 */
export function stripThinkTags(raw: string): string {
  return raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

/**
 * Parses and strictly validates raw LLM JSON text into a RoutedIntent.
 * Falls back safely to `{ tool: "chat", confidence: 0 }` on any parse/schema error.
 */
export function parseRoutedIntentJson(
  rawText: string,
  minConfidence = MIN_INTENT_CONFIDENCE
): RoutedIntent {
  const cleaned = stripThinkTags(rawText);
  if (!cleaned) return { tool: "chat", confidence: 0 };

  try {
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return { tool: "chat", confidence: 0 };
    const parsed = JSON.parse(jsonMatch[0]) as unknown;
    const validated = RoutedIntentSchema.safeParse(parsed);
    if (!validated.success) return { tool: "chat", confidence: 0 };
    if (validated.data.confidence < minConfidence) {
      return { tool: "chat", confidence: validated.data.confidence };
    }
    return validated.data;
  } catch {
    return { tool: "chat", confidence: 0 };
  }
}

/**
 * Classifies a user message using Ollama `qwen3:4b` with `think: false` and `format: "json"`.
 */
export async function routeIntentWithQwen(
  message: string,
  options?: QwenRouterOptions
): Promise<RoutedIntent> {
  const trimmed = message.trim();
  if (!trimmed || trimmed.startsWith("/")) {
    return { tool: "chat", confidence: 0 };
  }

  const model = options?.model ?? DEFAULT_ROUTER_MODEL;
  const baseUrl = (options?.baseUrl ?? env.OLLAMA_BASE_URL).replace(/\/+$/, "");
  const timeoutMs = options?.timeoutMs ?? 8000;
  const minConfidence = options?.minConfidence ?? MIN_INTENT_CONFIDENCE;
  const fetchFn = options?.fetchImpl ?? fetch;

  try {
    const response = await fetchFn(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        model,
        think: false,
        format: "json",
        stream: false,
        keep_alive: env.OLLAMA_KEEP_ALIVE,
        options: {
          temperature: 0,
          num_ctx: 1024,
          num_predict: 80,
        },
        messages: [
          { role: "system", content: ROUTER_SYSTEM_PROMPT },
          { role: "user", content: trimmed },
        ],
      }),
    });

    if (!response.ok) {
      log.warn(`Qwen intent router HTTP ${response.status}; falling back to chat.`);
      return { tool: "chat", confidence: 0 };
    }

    const data = (await response.json()) as {
      message?: { content?: string };
      response?: string;
    };
    const rawContent = data?.message?.content ?? data?.response ?? "";
    const intent = parseRoutedIntentJson(rawContent, minConfidence);
    log.info("Qwen intent routed", { model, tool: intent.tool, confidence: intent.confidence });
    return intent;
  } catch (err) {
    log.warn("Qwen intent router failed; falling back to chat", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { tool: "chat", confidence: 0 };
  }
}

/**
 * Executes a validated RoutedIntent using native OS / CUA modules.
 */
export async function executeRoutedIntent(
  intent: RoutedIntent
): Promise<QwenRouteExecutionResult> {
  if (intent.tool === "chat") {
    return { handled: false, reply: "", intent };
  }

  let osAction: OsControlAction | null = null;
  if (intent.tool === "volume_set" && typeof intent.value === "number") {
    osAction = { type: "volume_set", value: Math.max(0, Math.min(100, Math.round(intent.value))) };
  } else if (intent.tool === "volume_step") {
    osAction = { type: "volume_step", delta: intent.delta ?? 10 };
  } else if (intent.tool === "volume_mute") {
    osAction = { type: "volume_mute" };
  } else if (intent.tool === "brightness_set" && typeof intent.value === "number") {
    osAction = { type: "brightness_set", value: Math.max(5, Math.min(100, Math.round(intent.value))) };
  } else if (intent.tool === "media_control" && intent.command) {
    osAction = { type: "media", command: intent.command };
  } else if (intent.tool === "lock_screen") {
    osAction = { type: "lock_screen" };
  } else if (intent.tool === "screenshot") {
    osAction = { type: "screenshot" };
  }

  if (osAction) {
    const res = await executeFastOsControl(osAction);
    return {
      handled: res.handled,
      toolName: `os_${res.action ?? intent.tool}`,
      reply: res.reply,
      intent,
    };
  }

  if (intent.tool === "cua_reflex" && intent.reflex) {
    const keySeq = REFLEX_KEYS[intent.reflex];
    const res = await pressDesktopKey(keySeq);
    return {
      handled: res.success,
      toolName: `cua_${intent.reflex}`,
      reply: res.success
        ? `⚡ ${intent.reflex.replace(/_/g, " ")} kar diya bro!`
        : `⚠️ ${intent.reflex} failed: ${res.error ?? res.message ?? "unknown error"}`,
      intent,
    };
  }

  if (intent.tool === "cua_show_numbers") {
    const scan = await scanNumberedUiElements();
    if (!scan.ok || scan.elements.length === 0) {
      return {
        handled: true,
        toolName: "cua_show_numbers",
        reply: scan.error
          ? `⚠️ Screen scan failed: ${scan.error}`
          : "ℹ️ Active window me koi clickable UIA elements nahi mile.",
        intent,
      };
    }
    showOverlayBoxes(
      scan.elements.map((el) => ({
        index: el.index,
        x: el.bounds.x,
        y: el.bounds.y,
        width: el.bounds.width,
        height: el.bounds.height,
      }))
    );
    const preview = scan.elements
      .slice(0, 12)
      .map((el) => `[${el.index}] ${el.type}: ${el.name}`)
      .join("\n");
    return {
      handled: true,
      toolName: "cua_show_numbers",
      reply: `🔢 **${scan.elements.length} controls numbered on "${scan.windowTitle}"**\n${preview}`,
      intent,
    };
  }

  if (intent.tool === "cua_click_number" && typeof intent.number === "number") {
    const target = await resolveNumberedElement(intent.number);
    if (!target) {
      return {
        handled: true,
        toolName: "cua_click_number",
        reply: `⚠️ Control #${intent.number} nahi mila. Pehle "show numbers" bolo bro.`,
        intent,
      };
    }
    const execRes = await advancedCuaEngine.execute({
      action: "click",
      mode: "background",
      target: {
        controlName: target.name,
        bounds: target.bounds,
      },
    });
    return {
      handled: true,
      toolName: "cua_click_number",
      reply: execRes.success
        ? `✅ Clicked #${target.index} (${target.name})!`
        : `⚠️ Click #${target.index} failed: ${execRes.error ?? "unknown error"}`,
      intent,
    };
  }

  return { handled: false, reply: "", intent };
}

/**
 * Convenience wrapper: routes with `qwen3:4b` and executes if confident.
 */
export async function routeAndExecuteWithQwen(
  message: string,
  options?: QwenRouterOptions
): Promise<QwenRouteExecutionResult> {
  const intent = await routeIntentWithQwen(message, options);
  return executeRoutedIntent(intent);
}
