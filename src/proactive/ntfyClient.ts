// ════════════════════════════════════════════════════════════════════════════════
// src/proactive/ntfyClient.ts — Instant Phone & Laptop Push Notifications (ntfy)
// Sends zero-dependency HTTP push alerts to your phone/laptop via ntfy.sh or any
// self-hosted ntfy server. Safe no-op if NTFY_TOPIC is not configured.
// ════════════════════════════════════════════════════════════════════════════════

import { env } from "@config/index.js";
import { createLogger } from "@utils/logger.js";

const log = createLogger("proactive/ntfy");

export type NtfyPriority = "min" | "low" | "default" | "high" | "urgent";

export interface NtfyMessageOptions {
  title?: string;
  message: string;
  priority?: NtfyPriority;
  tags?: string[];
  topic?: string;
  serverUrl?: string;
  /** Optional custom fetch function (useful for testing) */
  fetchFn?: typeof fetch;
}

export interface NtfySendResult {
  sent: boolean;
  skipped?: boolean;
  status?: number;
  error?: string;
}

/**
 * Sends a push notification to your phone/laptop via ntfy.
 */
export async function sendNtfyAlert(options: NtfyMessageOptions): Promise<NtfySendResult> {
  const topic = (options.topic ?? env.NTFY_TOPIC ?? "").trim();
  if (!topic) {
    return { sent: false, skipped: true };
  }

  const baseUrl = (options.serverUrl ?? env.NTFY_URL ?? "https://ntfy.sh").replace(/\/+$/, "");
  const endpoint = `${baseUrl}/${encodeURIComponent(topic)}`;
  const doFetch = options.fetchFn ?? fetch;

  const headers: Record<string, string> = {
    "Content-Type": "text/plain; charset=utf-8",
    Priority: options.priority ?? "default",
  };
  if (options.title) {
    headers["Title"] = options.title;
  }
  if (options.tags && options.tags.length > 0) {
    headers["Tags"] = options.tags.join(",");
  }

  try {
    const res = await doFetch(endpoint, {
      method: "POST",
      headers,
      body: options.message,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      log.warn("ntfy push alert returned non-OK status", { status: res.status, errText });
      return { sent: false, status: res.status, error: errText || `HTTP ${res.status}` };
    }
    log.info("ntfy push alert delivered", { topic, title: options.title });
    return { sent: true, status: res.status };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    log.warn("ntfy push alert failed", { error: errorMsg });
    return { sent: false, error: errorMsg };
  }
}
