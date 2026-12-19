// ════════════════════════════════════════════════════════════════════════════════
// src/proactive/webhookHub.ts — Local Webhook & Phone-Shortcut Trigger (#69)
// Provides a token-protected local webhook receiver so Android Tasker, iOS
// Shortcuts, GitHub, or forms can trigger Creater AI actions & alerts!
// ════════════════════════════════════════════════════════════════════════════════

import { getDB, initDatabase } from "@memory/db.js";
import crypto from "node:crypto";

export interface WebhookEventRecord {
  id: string;
  source: string;
  event: string;
  payloadPreview: string;
  actionTaken: string;
  receivedAt: string;
}

let whTableReady = false;
function ensureWebhookTables(): void {
  if (whTableReady) return;
  try {
    initDatabase();
    const db = getDB();
    db.exec(`
      CREATE TABLE IF NOT EXISTS webhook_events (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        event TEXT NOT NULL,
        payload_preview TEXT NOT NULL,
        action_taken TEXT NOT NULL,
        received_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    whTableReady = true;
  } catch {
    // ignore
  }
}

export function getOrCreateWebhookToken(): string {
  ensureWebhookTables();
  const db = getDB();
  const row = db
    .prepare("SELECT value FROM runtime_kv WHERE key = 'webhook_secret_token'")
    .get() as { value?: string } | undefined;
  if (row?.value) return row.value;

  const token = `wh_${crypto.randomBytes(12).toString("hex")}`;
  db.prepare(
    `INSERT INTO runtime_kv (key, value, updated_at) VALUES ('webhook_secret_token', ?, ?)`
  ).run(token, new Date().toISOString());
  return token;
}

export function verifyWebhookToken(candidate: string | null | undefined): boolean {
  if (!candidate) return false;
  const expected = getOrCreateWebhookToken();
  return candidate.trim() === expected;
}

export function recordWebhookEvent(params: {
  source: string;
  event: string;
  payload: unknown;
  actionTaken: string;
}): WebhookEventRecord {
  ensureWebhookTables();
  const rec: WebhookEventRecord = {
    id: `whev_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    source: params.source.trim() || "external",
    event: params.event.trim() || "trigger",
    payloadPreview:
      typeof params.payload === "string"
        ? params.payload.slice(0, 240)
        : JSON.stringify(params.payload ?? {}).slice(0, 240),
    actionTaken: params.actionTaken,
    receivedAt: new Date().toISOString(),
  };

  const db = getDB();
  db.prepare(
    `INSERT INTO webhook_events (id, source, event, payload_preview, action_taken, received_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(rec.id, rec.source, rec.event, rec.payloadPreview, rec.actionTaken, rec.receivedAt);

  return rec;
}

export function listWebhookEvents(limit = 25): WebhookEventRecord[] {
  ensureWebhookTables();
  try {
    const db = getDB();
    const rows = db
      .prepare("SELECT * FROM webhook_events ORDER BY received_at DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      source: String(r.source),
      event: String(r.event),
      payloadPreview: String(r.payload_preview),
      actionTaken: String(r.action_taken),
      receivedAt: String(r.received_at),
    }));
  } catch {
    return [];
  }
}
