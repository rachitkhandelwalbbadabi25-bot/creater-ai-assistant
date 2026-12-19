// ════════════════════════════════════════════════════════════════════════════════
// src/memory/memoryDecay.ts — Human-Like Forgetting Curve & Memory Pinning (#77)
// Keeps Creater's long-term memory sharp by reinforcing frequently accessed
// memories, pinning vital facts forever, and archiving unused low-strength clutter.
// ════════════════════════════════════════════════════════════════════════════════

import { getDB, initDatabase } from "./db.js";

export interface MemoryStrengthItem {
  id: string;
  content: string;
  category: string;
  pinned: boolean;
  strength: number; // 0..100
  accessCount: number;
  archived: boolean;
  lastAccessedAt: string;
  createdAt: string;
}

let decayTableReady = false;
function ensureDecayTable(): void {
  if (decayTableReady) return;
  try {
    initDatabase();
    const db = getDB();
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_strength (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'general',
        pinned INTEGER NOT NULL DEFAULT 0,
        strength REAL NOT NULL DEFAULT 70,
        access_count INTEGER NOT NULL DEFAULT 1,
        archived INTEGER NOT NULL DEFAULT 0,
        last_accessed_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    decayTableReady = true;
  } catch {
    // ignore
  }
}

export function saveTrackedMemory(params: {
  id?: string;
  content: string;
  category?: string;
  pinned?: boolean;
  initialStrength?: number;
}): MemoryStrengthItem {
  ensureDecayTable();
  const now = new Date().toISOString();
  const item: MemoryStrengthItem = {
    id: params.id ?? `mem_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    content: params.content.trim(),
    category: params.category?.trim() || "general",
    pinned: Boolean(params.pinned),
    strength: params.pinned ? 100 : (params.initialStrength ?? 75),
    accessCount: 1,
    archived: false,
    lastAccessedAt: now,
    createdAt: now,
  };

  const db = getDB();
  db.prepare(
    `INSERT INTO memory_strength (id, content, category, pinned, strength, access_count, archived, last_accessed_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       content = excluded.content,
       category = excluded.category,
       pinned = excluded.pinned,
       strength = excluded.strength,
       last_accessed_at = excluded.last_accessed_at`
  ).run(
    item.id,
    item.content,
    item.category,
    item.pinned ? 1 : 0,
    item.strength,
    item.accessCount,
    item.lastAccessedAt,
    item.createdAt
  );

  return item;
}

export function reinforceMemory(id: string, boost = 15): MemoryStrengthItem | null {
  ensureDecayTable();
  const db = getDB();
  const row = db
    .prepare("SELECT * FROM memory_strength WHERE id = ?")
    .get(id) as Record<string, unknown> | undefined;
  if (!row) return null;

  const nextStrength = Math.min(100, Number(row.strength ?? 50) + boost);
  const nextCount = Number(row.access_count ?? 0) + 1;
  const now = new Date().toISOString();

  db.prepare(
    "UPDATE memory_strength SET strength = ?, access_count = ?, archived = 0, last_accessed_at = ? WHERE id = ?"
  ).run(nextStrength, nextCount, now, id);

  return mapRow({ ...row, strength: nextStrength, access_count: nextCount, archived: 0, last_accessed_at: now });
}

export function setMemoryPinned(id: string, pinned: boolean): boolean {
  ensureDecayTable();
  const db = getDB();
  const res = db
    .prepare(
      "UPDATE memory_strength SET pinned = ?, strength = CASE WHEN ? = 1 THEN 100 ELSE strength END, archived = 0 WHERE id = ?"
    )
    .run(pinned ? 1 : 0, pinned ? 1 : 0, id) as { changes?: number };
  return (res?.changes ?? 0) > 0;
}

/**
 * Applies Ebbinghaus exponential forgetting decay to unpinned memories.
 * Memories whose strength drops below `archiveThreshold` are cleanly archived (never lost).
 */
export function runForgettingCurveSweep(opts?: {
  halfLifeDays?: number;
  archiveThreshold?: number;
  nowMs?: number;
}): { decayedCount: number; archivedCount: number; activeCount: number; pinnedCount: number } {
  ensureDecayTable();
  const halfLifeDays = opts?.halfLifeDays ?? 14;
  const archiveThreshold = opts?.archiveThreshold ?? 20;
  const nowMs = opts?.nowMs ?? Date.now();

  const db = getDB();
  const rows = db
    .prepare("SELECT * FROM memory_strength WHERE archived = 0")
    .all() as Array<Record<string, unknown>>;

  let decayedCount = 0;
  let archivedCount = 0;
  let pinnedCount = 0;

  for (const r of rows) {
    if (Number(r.pinned) === 1) {
      pinnedCount++;
      continue;
    }
    const lastMs = Date.parse(String(r.last_accessed_at ?? r.created_at ?? new Date().toISOString()));
    const elapsedDays = Math.max(0, (nowMs - lastMs) / (1000 * 60 * 60 * 24));
    if (elapsedDays < 0.5) continue;

    // Reinforcement slows decay: each extra access extends effective half-life
    const accesses = Math.max(1, Number(r.access_count ?? 1));
    const effectiveHalfLife = halfLifeDays * (1 + Math.log2(accesses));
    const factor = Math.pow(0.5, elapsedDays / effectiveHalfLife);
    const prevStrength = Number(r.strength ?? 70);
    const nextStrength = Number((prevStrength * factor).toFixed(2));
    const shouldArchive = nextStrength < archiveThreshold ? 1 : 0;

    db.prepare("UPDATE memory_strength SET strength = ?, archived = ? WHERE id = ?").run(
      nextStrength,
      shouldArchive,
      String(r.id)
    );
    decayedCount++;
    if (shouldArchive) archivedCount++;
  }

  const activeRow = db
    .prepare("SELECT COUNT(*) as cnt FROM memory_strength WHERE archived = 0")
    .get() as { cnt?: number };

  return {
    decayedCount,
    archivedCount,
    activeCount: activeRow?.cnt ?? 0,
    pinnedCount,
  };
}

export function listTrackedMemories(opts?: { includeArchived?: boolean; limit?: number }): MemoryStrengthItem[] {
  ensureDecayTable();
  const db = getDB();
  const limit = opts?.limit ?? 50;
  const sql = opts?.includeArchived
    ? "SELECT * FROM memory_strength ORDER BY pinned DESC, strength DESC, last_accessed_at DESC LIMIT ?"
    : "SELECT * FROM memory_strength WHERE archived = 0 ORDER BY pinned DESC, strength DESC, last_accessed_at DESC LIMIT ?";
  const rows = db.prepare(sql).all(limit) as Array<Record<string, unknown>>;
  return rows.map(mapRow);
}

function mapRow(r: Record<string, unknown>): MemoryStrengthItem {
  return {
    id: String(r.id),
    content: String(r.content),
    category: String(r.category ?? "general"),
    pinned: Number(r.pinned) === 1,
    strength: Number(r.strength ?? 70),
    accessCount: Number(r.access_count ?? 1),
    archived: Number(r.archived) === 1,
    lastAccessedAt: String(r.last_accessed_at),
    createdAt: String(r.created_at),
  };
}
