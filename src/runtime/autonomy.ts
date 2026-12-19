// ════════════════════════════════════════════════════════════════════════════════
// src/runtime/autonomy.ts — 3-Level AI Autonomy Slider (#75)
// Modes:
//   - "safe"      : Ask confirmation before any write/delete/OS/browser action
//   - "copilot"   : Default — auto-run read/search/safe ops; confirm destructive ops
//   - "full_auto" : Execute multi-step goals, desktop & browser tasks autonomously
// ════════════════════════════════════════════════════════════════════════════════

import { getDB, initDatabase } from "@memory/db.js";

export type AutonomyLevel = "safe" | "copilot" | "full_auto";

export interface AutonomyState {
  level: AutonomyLevel;
  label: string;
  description: string;
  updatedAt: string;
}

const DESCRIPTIONS: Record<AutonomyLevel, { label: string; description: string }> = {
  safe: {
    label: "Safe",
    description: "Har file/OS/browser action se pehle confirmation poochega.",
  },
  copilot: {
    label: "Co-Pilot",
    description: "Safe read/search khud karega; sirf write/delete/send pe poochega.",
  },
  full_auto: {
    label: "Full Auto",
    description: "Goals, desktop aur browser tasks bina baar-baar roke autonomously finish karega.",
  },
};

let tableReady = false;
function ensureAutonomyTable(): void {
  if (tableReady) return;
  try {
    initDatabase();
    const db = getDB();
    db.exec(`
      CREATE TABLE IF NOT EXISTS runtime_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    tableReady = true;
  } catch {
    // ignore in minimal test environments
  }
}

export function getAutonomyLevel(): AutonomyLevel {
  ensureAutonomyTable();
  try {
    const db = getDB();
    const row = db
      .prepare("SELECT value FROM runtime_kv WHERE key = 'autonomy_level'")
      .get() as { value?: string } | undefined;
    if (row?.value === "safe" || row?.value === "copilot" || row?.value === "full_auto") {
      return row.value;
    }
  } catch {
    // fallback
  }
  return "copilot";
}

export function getAutonomyState(): AutonomyState {
  ensureAutonomyTable();
  let updatedAt = new Date().toISOString();
  const level = getAutonomyLevel();
  try {
    const db = getDB();
    const row = db
      .prepare("SELECT updated_at FROM runtime_kv WHERE key = 'autonomy_level'")
      .get() as { updated_at?: string } | undefined;
    if (row?.updated_at) updatedAt = row.updated_at;
  } catch {
    // fallback
  }
  return {
    level,
    label: DESCRIPTIONS[level].label,
    description: DESCRIPTIONS[level].description,
    updatedAt,
  };
}

export function setAutonomyLevel(level: AutonomyLevel): AutonomyState {
  ensureAutonomyTable();
  const now = new Date().toISOString();
  try {
    const db = getDB();
    db.prepare(
      `INSERT INTO runtime_kv (key, value, updated_at) VALUES ('autonomy_level', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(level, now);
  } catch {
    // ignore
  }
  return {
    level,
    label: DESCRIPTIONS[level].label,
    description: DESCRIPTIONS[level].description,
    updatedAt: now,
  };
}

/**
 * Checks whether an action of given risk level requires explicit user confirmation
 * under the currently active Autonomy Level.
 */
export function requiresConfirmationForRisk(risk: "read" | "write" | "destructive"): boolean {
  const level = getAutonomyLevel();
  if (level === "full_auto") return false;
  if (level === "safe") return risk !== "read";
  // copilot
  return risk === "destructive";
}
