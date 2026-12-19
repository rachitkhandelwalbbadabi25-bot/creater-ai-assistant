// ════════════════════════════════════════════════════════════════════════════════
// src/memory/vector.ts — Local vector store for semantic memory (sqlite-vec + JSON fallback)
// ════════════════════════════════════════════════════════════════════════════════

import { existsSync, mkdirSync, writeFileSync, readFileSync } from "fs";
import { join } from "path";
import { env } from "@config/index.js";
import { embedSingle, embed } from "@llm/ollama.js";
import { createLogger } from "@utils/logger.js";
import { generateId } from "@utils/helpers.js";
import { executeTool } from "../agents/toolExecutor.js";

const log = createLogger("memory/vector");

const metrics = {
  retryCount: 0,
  timeoutCount: 0,
  failedEmbeddings: 0,
  failedVectorWrites: 0,
  totalLatencyMs: 0,
  totalOperations: 0,
};

export function getMemoryMetrics() {
  return {
    retryCount: metrics.retryCount,
    timeoutCount: metrics.timeoutCount,
    failedEmbeddings: metrics.failedEmbeddings,
    failedVectorWrites: metrics.failedVectorWrites,
    averageLatencyMs: metrics.totalOperations > 0 ? metrics.totalLatencyMs / metrics.totalOperations : 0,
    backend: vecDb && sqliteVecEnabled ? "sqlite-vec" : "json-fallback",
  };
}

// ─── Types ────────────────────────────────────────────────────────────────────────
export interface VectorEntry {
  id: string;
  text: string;
  vector: number[];
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface SearchResult {
  entry: VectorEntry;
  score: number; // cosine similarity 0..1
}

// ─── Storage State ────────────────────────────────────────────────────────────────
const DEFAULT_DIMS = 768;
const STORE_PATH = join(env.VECTOR_DB_PATH, "vectors.json");
const VEC_DB_PATH = join(env.VECTOR_DB_PATH, "vectors.db");

let entries: VectorEntry[] = [];
let vecDb: any = null;
let sqliteVecEnabled = false;
let initialized = false;
let activeDims = DEFAULT_DIMS;

let DatabaseCtor: any = null;
let sqliteVecModule: any = null;

async function loadSqliteDrivers(): Promise<boolean> {
  if (DatabaseCtor && sqliteVecModule) return true;
  try {
    DatabaseCtor = (await import("bun:sqlite")).Database;
  } catch {
    try {
      DatabaseCtor = (await import("better-sqlite3")).default;
    } catch {
      return false;
    }
  }
  try {
    sqliteVecModule = await import("sqlite-vec");
    return true;
  } catch {
    return false;
  }
}

// Pre-warm drivers at module load (non-blocking if unavailable)
const driverReadyPromise = loadSqliteDrivers();

function toFloat32Bytes(vec: number[], expectedDims = activeDims): Uint8Array {
  const arr = new Float32Array(expectedDims);
  const len = Math.min(vec.length, expectedDims);
  for (let i = 0; i < len; i++) {
    arr[i] = vec[i] ?? 0;
  }
  return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
}

function initSqliteVecSync(): boolean {
  if (!env.ENABLE_SQLITE_VEC || !DatabaseCtor || !sqliteVecModule) {
    return false;
  }
  try {
    const db = new DatabaseCtor(VEC_DB_PATH);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA busy_timeout = 5000");
    sqliteVecModule.load(db);

    db.exec(`
      CREATE TABLE IF NOT EXISTS vector_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS vector_entries (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        text TEXT NOT NULL,
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_vector_entries_id ON vector_entries(id);
    `);

    const savedDimRow = db.prepare("SELECT value FROM vector_meta WHERE key = 'dims'").get() as
      | { value?: string }
      | null;
    if (savedDimRow?.value) {
      const parsed = Number(savedDimRow.value);
      if (Number.isInteger(parsed) && parsed > 0) {
        activeDims = parsed;
      }
    } else {
      db.prepare("INSERT OR REPLACE INTO vector_meta (key, value) VALUES ('dims', ?)").run(
        String(activeDims)
      );
    }

    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS vec_entries USING vec0(
        embedding float[${activeDims}] distance_metric=cosine
      );
    `);

    vecDb = db;
    sqliteVecEnabled = true;

    const countRow = db.prepare("SELECT COUNT(*) as c FROM vector_entries").get() as { c?: number } | null;
    const dbCount = countRow?.c ?? 0;

    // One-time automatic migration from legacy vectors.json if sqlite-vec table is empty
    if (dbCount === 0 && existsSync(STORE_PATH)) {
      try {
        const raw = readFileSync(STORE_PATH, "utf-8");
        const legacyEntries = JSON.parse(raw) as VectorEntry[];
        if (Array.isArray(legacyEntries) && legacyEntries.length > 0) {
          insertEntriesIntoSqlite(legacyEntries);
          log.info(`Migrated ${legacyEntries.length} legacy vectors from vectors.json into sqlite-vec`);
        }
      } catch (migErr) {
        log.warn("Failed migrating legacy vectors.json to sqlite-vec", { error: String(migErr) });
      }
    }

    const finalCount = (db.prepare("SELECT COUNT(*) as c FROM vector_entries").get() as { c?: number } | null)?.c ?? 0;
    log.info(`sqlite-vec vector store initialized (${finalCount} vectors, dims=${activeDims})`, {
      path: VEC_DB_PATH,
    });
    return true;
  } catch (err) {
    log.warn("sqlite-vec initialization failed — falling back to JSON vector store", {
      error: err instanceof Error ? err.message : String(err),
    });
    vecDb = null;
    sqliteVecEnabled = false;
    return false;
  }
}

function insertEntriesIntoSqlite(items: VectorEntry[]): void {
  if (!vecDb || !sqliteVecEnabled || items.length === 0) return;

  const insertMeta = vecDb.prepare(
    "INSERT OR REPLACE INTO vector_entries (id, text, metadata, created_at) VALUES (?, ?, ?, ?)"
  );
  const getRowId = vecDb.prepare("SELECT rowid FROM vector_entries WHERE id = ?");
  const deleteVec = vecDb.prepare("DELETE FROM vec_entries WHERE rowid = ?");
  const insertVec = vecDb.prepare("INSERT INTO vec_entries (rowid, embedding) VALUES (?, ?)");

  vecDb.exec("BEGIN");
  try {
    for (const item of items) {
      insertMeta.run(item.id, item.text, JSON.stringify(item.metadata ?? {}), item.createdAt);
      const row = getRowId.get(item.id) as { rowid?: number } | null;
      if (row?.rowid != null) {
        deleteVec.run(BigInt(row.rowid));
        insertVec.run(BigInt(row.rowid), toFloat32Bytes(item.vector));
      }
    }
    vecDb.exec("COMMIT");
  } catch (err) {
    vecDb.exec("ROLLBACK");
    throw err;
  }
}

export function getVectorBackendInfo(): {
  backend: "sqlite-vec" | "json-fallback";
  count: number;
  dims: number;
} {
  return {
    backend: vecDb && sqliteVecEnabled ? "sqlite-vec" : "json-fallback",
    count: getEntryCount(),
    dims: activeDims,
  };
}

/**
 * Initialize vector store — prefers native sqlite-vec, falls back to vectors.json.
 */
export function initVectorStore(): void {
  const dir = env.VECTOR_DB_PATH;
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    log.info(`Created vector store directory: ${dir}`);
  }

  if (initSqliteVecSync()) {
    initialized = true;
    return;
  }

  if (existsSync(STORE_PATH)) {
    try {
      const raw = readFileSync(STORE_PATH, "utf-8");
      entries = JSON.parse(raw) as VectorEntry[];
      log.info(`Loaded ${entries.length} vectors from disk (JSON fallback)`);
    } catch (e) {
      log.warn("Failed to load vector store — starting fresh", { error: String(e) });
      entries = [];
    }
  }
  initialized = true;
}

async function ensureReady(): Promise<void> {
  await driverReadyPromise;
  if (!initialized || (env.ENABLE_SQLITE_VEC && !sqliteVecEnabled && DatabaseCtor && sqliteVecModule)) {
    initVectorStore();
  }
}

/**
 * Persist current vector store to disk (no-op for sqlite-vec since writes are durable).
 */
export function saveVectorStore(): void {
  if (vecDb && sqliteVecEnabled) {
    return;
  }
  try {
    writeFileSync(STORE_PATH, JSON.stringify(entries), "utf-8");
    log.mem(`Saved ${entries.length} vectors to disk`);
  } catch (e) {
    log.error("Failed to persist vector store to disk", {
      success: false,
      operation: "saveVectorStore",
      error: String(e),
    });
  }
}

// ─── Core Operations ──────────────────────────────────────────────────────────────

/**
 * Add a text entry to the vector store (generates embedding via Ollama).
 */
export async function addEntry(
  text: string,
  metadata: Record<string, unknown> = {}
): Promise<VectorEntry> {
  await ensureReady();

  let vector: number[];
  const start = Date.now();
  console.log("[VECTOR_WRITE_START]", "addEntry");
  console.log("[MEMORY_RETRY_START]", "embedSingle");

  const res = await executeTool(
    async () => await embedSingle(text),
    {
      maxAttempts: 3,
      baseDelayMs: 300,
      timeoutMs: 30000,
    }
  );

  const duration = Date.now() - start;
  metrics.totalLatencyMs += duration;
  metrics.totalOperations++;

  if (res.success) {
    console.log("[MEMORY_RETRY_SUCCESS]", "embedSingle");
    console.log("[VECTOR_WRITE_SUCCESS]", "addEntry");
    vector = res.result as number[];
    if (res.attempts > 1) {
      metrics.retryCount += res.attempts - 1;
    }
  } else {
    console.log("[MEMORY_RETRY_FAILED]", "embedSingle");
    metrics.failedEmbeddings++;
    metrics.failedVectorWrites++;
    if (res.error?.includes("timeout")) {
      metrics.timeoutCount++;
    }
    log.error("Failed to generate embedding for vector entry", {
      success: false,
      operation: "addEntry",
      error: res.error,
    });
    vector = new Array(activeDims).fill(0);
  }

  const entry: VectorEntry = {
    id: generateId(),
    text,
    vector,
    metadata,
    createdAt: new Date().toISOString(),
  };

  if (vecDb && sqliteVecEnabled) {
    try {
      insertEntriesIntoSqlite([entry]);
      log.mem(`Added sqlite-vec entry`, { id: entry.id, textLen: text.length });
      return entry;
    } catch (err) {
      log.warn("sqlite-vec insert failed, falling back to JSON array", { error: String(err) });
    }
  }

  entries.push(entry);
  log.mem(`Added vector entry`, { id: entry.id, textLen: text.length });
  if (entries.length % 10 === 0) saveVectorStore();

  return entry;
}

/**
 * Batch-add multiple texts at once (more efficient — single embed call).
 */
export async function addEntries(
  items: Array<{ text: string; metadata?: Record<string, unknown> }>
): Promise<VectorEntry[]> {
  await ensureReady();

  const texts = items.map((i) => i.text);
  let vectors: number[][];
  const start = Date.now();
  console.log("[VECTOR_WRITE_START]", "addEntries");
  console.log("[MEMORY_RETRY_START]", "embed");

  const res = await executeTool(
    async () => await embed(texts),
    {
      maxAttempts: 3,
      baseDelayMs: 300,
      timeoutMs: 30000,
    }
  );

  const duration = Date.now() - start;
  metrics.totalLatencyMs += duration;
  metrics.totalOperations++;

  if (res.success) {
    console.log("[MEMORY_RETRY_SUCCESS]", "embed");
    console.log("[VECTOR_WRITE_SUCCESS]", "addEntries");
    vectors = res.result as number[][];
    if (res.attempts > 1) {
      metrics.retryCount += res.attempts - 1;
    }
  } else {
    console.log("[MEMORY_RETRY_FAILED]", "embed");
    metrics.failedEmbeddings++;
    metrics.failedVectorWrites += items.length;
    if (res.error?.includes("timeout")) {
      metrics.timeoutCount++;
    }
    log.error("Failed to generate batch embedding", {
      success: false,
      operation: "addEntries",
      error: res.error,
    });
    vectors = items.map(() => new Array(activeDims).fill(0));
  }

  const newEntries: VectorEntry[] = items.map((item, i) => ({
    id: generateId(),
    text: item.text,
    vector: vectors[i] || new Array(activeDims).fill(0),
    metadata: item.metadata ?? {},
    createdAt: new Date().toISOString(),
  }));

  if (vecDb && sqliteVecEnabled) {
    try {
      insertEntriesIntoSqlite(newEntries);
      log.mem(`Batch-added ${newEntries.length} sqlite-vec entries`);
      return newEntries;
    } catch (err) {
      log.warn("sqlite-vec batch insert failed, falling back to JSON array", { error: String(err) });
    }
  }

  entries.push(...newEntries);
  saveVectorStore();
  log.mem(`Batch-added ${newEntries.length} vector entries`);

  return newEntries;
}

/**
 * Semantic search — find the most similar entries to a query.
 * Uses native sqlite-vec KNN when available, with automatic JSON cosine fallback.
 */
export async function search(
  query: string,
  topK = 5,
  minScore = 0.3
): Promise<SearchResult[]> {
  await ensureReady();

  if (getEntryCount() === 0) return [];

  const start = Date.now();
  console.log("[VECTOR_SEARCH_START]", query);

  const res = await executeTool(
    async () => await embedSingle(query),
    {
      maxAttempts: 2,
      baseDelayMs: 200,
      timeoutMs: 10000,
    }
  );

  const duration = Date.now() - start;
  metrics.totalLatencyMs += duration;
  metrics.totalOperations++;

  let queryVector: number[];
  if (res.success) {
    console.log("[VECTOR_SEARCH_SUCCESS]", query);
    queryVector = res.result as number[];
    if (res.attempts > 1) {
      metrics.retryCount += res.attempts - 1;
    }
  } else {
    metrics.failedEmbeddings++;
    if (res.error?.includes("timeout")) {
      metrics.timeoutCount++;
    }
    log.error("Failed to generate embedding for search query", {
      success: false,
      operation: "vector_search",
      error: res.error,
    });
    return [];
  }

  if (vecDb && sqliteVecEnabled) {
    try {
      const k = Math.max(1, Math.min(topK * 2, getEntryCount()));
      const rows = vecDb
        .prepare(
          `SELECT e.id, e.text, e.metadata, e.created_at, v.distance
           FROM vec_entries v
           JOIN vector_entries e ON e.rowid = v.rowid
           WHERE v.embedding MATCH ? AND k = ?
           ORDER BY v.distance ASC`
        )
        .all(toFloat32Bytes(queryVector), k) as Array<{
        id: string;
        text: string;
        metadata: string;
        created_at: string;
        distance: number;
      }>;

      const results: SearchResult[] = rows
        .map((row) => {
          // sqlite-vec cosine distance = 1 - cosine_similarity
          const score = Math.max(0, Math.min(1, 1 - Number(row.distance ?? 1)));
          let parsedMeta: Record<string, unknown> = {};
          try {
            parsedMeta = JSON.parse(row.metadata || "{}");
          } catch {
            parsedMeta = {};
          }
          return {
            entry: {
              id: row.id,
              text: row.text,
              vector: [],
              metadata: parsedMeta,
              createdAt: row.created_at,
            },
            score,
          };
        })
        .filter((r) => r.score >= minScore)
        .slice(0, topK);

      log.mem(`sqlite-vec search: "${query.slice(0, 60)}" → ${results.length} results`);
      return results;
    } catch (err) {
      log.warn("sqlite-vec search failed, falling back to JSON cosine search", { error: String(err) });
    }
  }

  const scored: SearchResult[] = entries
    .map((entry) => ({
      entry,
      score: cosineSimilarity(queryVector, entry.vector),
    }))
    .filter((r) => r.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  log.mem(`Vector search: "${query.slice(0, 60)}" → ${scored.length} results`);
  return scored;
}

/**
 * Delete an entry by ID.
 */
export function deleteEntry(id: string): boolean {
  if (vecDb && sqliteVecEnabled) {
    try {
      const row = vecDb.prepare("SELECT rowid FROM vector_entries WHERE id = ?").get(id) as
        | { rowid?: number }
        | null;
      if (!row?.rowid) return false;
      vecDb.exec("BEGIN");
      vecDb.prepare("DELETE FROM vec_entries WHERE rowid = ?").run(BigInt(row.rowid));
      vecDb.prepare("DELETE FROM vector_entries WHERE id = ?").run(id);
      vecDb.exec("COMMIT");
      return true;
    } catch (err) {
      try {
        vecDb.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      log.warn("sqlite-vec delete failed", { id, error: String(err) });
      return false;
    }
  }

  const before = entries.length;
  entries = entries.filter((e) => e.id !== id);
  if (entries.length < before) {
    saveVectorStore();
    return true;
  }
  return false;
}

/**
 * Get total entry count.
 */
export function getEntryCount(): number {
  if (vecDb && sqliteVecEnabled) {
    try {
      const row = vecDb.prepare("SELECT COUNT(*) as c FROM vector_entries").get() as { c?: number } | null;
      return row?.c ?? 0;
    } catch {
      return 0;
    }
  }
  return entries.length;
}

// ─── Math ─────────────────────────────────────────────────────────────────────────
function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    magA += a[i]! * a[i]!;
    magB += b[i]! * b[i]!;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}
