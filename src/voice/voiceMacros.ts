// ════════════════════════════════════════════════════════════════════════════════
// src/voice/voiceMacros.ts — Custom Wake-Word & Hinglish Voice Macro Studio (#61)
// Lets the user define custom wake phrases (e.g. "oye jarvis", "suno bro") and
// 1-line Hinglish voice macros (e.g. "night mode" -> brightness 20 + volume 15 + chill music).
// ════════════════════════════════════════════════════════════════════════════════

import { getDB, initDatabase } from "@memory/db.js";

export interface VoiceMacro {
  id: string;
  phrase: string; // e.g. "night mode"
  steps: string[]; // e.g. ["brightness 20", "volume 15", "/music chill"]
  enabled: boolean;
  createdAt: string;
}

const DEFAULT_WAKE_PHRASES = ["hey creater", "hi creater", "ok creater", "oye creater", "suno creater"];

let voiceTablesReady = false;
function ensureVoiceMacroTables(): void {
  if (voiceTablesReady) return;
  try {
    initDatabase();
    const db = getDB();
    db.exec(`
      CREATE TABLE IF NOT EXISTS voice_macros (
        id TEXT PRIMARY KEY,
        phrase TEXT NOT NULL,
        steps_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    voiceTablesReady = true;
  } catch {
    // ignore
  }
}

export function getCustomWakePhrases(): string[] {
  ensureVoiceMacroTables();
  try {
    const db = getDB();
    const row = db
      .prepare("SELECT value FROM runtime_kv WHERE key = 'custom_wake_phrases'")
      .get() as { value?: string } | undefined;
    if (row?.value) {
      const parsed = JSON.parse(row.value) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
      }
    }
  } catch {
    // fallback
  }
  return [...DEFAULT_WAKE_PHRASES];
}

export function setCustomWakePhrases(phrases: string[]): string[] {
  ensureVoiceMacroTables();
  const clean = Array.from(
    new Set(phrases.map((p) => p.trim().toLowerCase()).filter((p) => p.length >= 2))
  );
  const finalList = clean.length > 0 ? clean : [...DEFAULT_WAKE_PHRASES];
  const db = getDB();
  db.prepare(
    `INSERT INTO runtime_kv (key, value, updated_at) VALUES ('custom_wake_phrases', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(JSON.stringify(finalList), new Date().toISOString());
  return finalList;
}

export function listVoiceMacros(): VoiceMacro[] {
  ensureVoiceMacroTables();
  try {
    const db = getDB();
    const rows = db
      .prepare("SELECT id, phrase, steps_json, enabled, created_at FROM voice_macros ORDER BY created_at DESC")
      .all() as Array<{
      id: string;
      phrase: string;
      steps_json: string;
      enabled: number;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      phrase: r.phrase,
      steps: safeParseSteps(r.steps_json),
      enabled: r.enabled !== 0,
      createdAt: r.created_at,
    }));
  } catch {
    return [];
  }
}

export function saveVoiceMacro(input: { phrase: string; steps: string[]; id?: string }): VoiceMacro {
  ensureVoiceMacroTables();
  const macro: VoiceMacro = {
    id: input.id ?? `vm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    phrase: input.phrase.trim().toLowerCase(),
    steps: input.steps.map((s) => s.trim()).filter(Boolean),
    enabled: true,
    createdAt: new Date().toISOString(),
  };
  const db = getDB();
  db.prepare(
    `INSERT INTO voice_macros (id, phrase, steps_json, enabled, created_at)
     VALUES (?, ?, ?, 1, ?)
     ON CONFLICT(id) DO UPDATE SET phrase = excluded.phrase, steps_json = excluded.steps_json`
  ).run(macro.id, macro.phrase, JSON.stringify(macro.steps), macro.createdAt);
  return macro;
}

export function deleteVoiceMacro(id: string): boolean {
  ensureVoiceMacroTables();
  const db = getDB();
  const res = db.prepare("DELETE FROM voice_macros WHERE id = ?").run(id) as { changes?: number };
  return (res?.changes ?? 0) > 0;
}

export function matchVoiceMacro(rawInput: string): VoiceMacro | null {
  const norm = rawInput.trim().toLowerCase();
  if (!norm) return null;
  const macros = listVoiceMacros().filter((m) => m.enabled);
  for (const m of macros) {
    if (norm === m.phrase || norm === `${m.phrase} on` || norm === `start ${m.phrase}`) {
      return m;
    }
  }
  return null;
}

function safeParseSteps(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
