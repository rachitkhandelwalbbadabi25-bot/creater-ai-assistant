// ════════════════════════════════════════════════════════════════════════════════
// src/memory/chatThreads.ts — Multi-Chat Threads SQLite Store (#12)
// Supports ChatGPT-style multiple named conversations:
//   - Create, list, rename, pin/unpin, delete, search
//   - Save & load per-thread messages
//   - Export any thread as clean Markdown
// ════════════════════════════════════════════════════════════════════════════════

import { getDB, initDatabase } from "./db.js";

export interface ChatThread {
  id: string;
  title: string;
  pinned: boolean;
  messageCount: number;
  lastMessagePreview: string;
  createdAt: string;
  updatedAt: string;
}

export interface ThreadMessage {
  id: string;
  threadId: string;
  role: "user" | "assistant";
  content: string;
  confidence?: string;
  timestamp: string;
}

let threadTablesReady = false;
function ensureThreadTables(): void {
  if (threadTablesReady) return;
  try {
    initDatabase();
    const db = getDB();
    db.exec(`
      CREATE TABLE IF NOT EXISTS chat_threads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_thread_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        confidence TEXT,
        timestamp TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_thread_msgs_tid ON chat_thread_messages(thread_id, timestamp);
    `);
    threadTablesReady = true;
  } catch {
    // ignore
  }
}

export function createChatThread(title = "New Chat", id?: string): ChatThread {
  ensureThreadTables();
  const now = new Date().toISOString();
  const threadId = id ?? `thread_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const cleanTitle = title.trim() || "New Chat";

  const db = getDB();
  db.prepare(
    `INSERT INTO chat_threads (id, title, pinned, created_at, updated_at)
     VALUES (?, ?, 0, ?, ?)
     ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at`
  ).run(threadId, cleanTitle, now, now);

  return {
    id: threadId,
    title: cleanTitle,
    pinned: false,
    messageCount: 0,
    lastMessagePreview: "",
    createdAt: now,
    updatedAt: now,
  };
}

export function listChatThreads(search?: string, limit = 50): ChatThread[] {
  ensureThreadTables();
  const db = getDB();
  const q = search?.trim().toLowerCase();

  const rows = db
    .prepare(
      `SELECT t.id, t.title, t.pinned, t.created_at, t.updated_at,
              (SELECT COUNT(*) FROM chat_thread_messages m WHERE m.thread_id = t.id) as msg_count,
              (SELECT content FROM chat_thread_messages m WHERE m.thread_id = t.id ORDER BY timestamp DESC LIMIT 1) as last_msg
       FROM chat_threads t
       ORDER BY t.pinned DESC, t.updated_at DESC
       LIMIT ?`
    )
    .all(limit) as Array<{
    id: string;
    title: string;
    pinned: number;
    created_at: string;
    updated_at: string;
    msg_count: number;
    last_msg: string | null;
  }>;

  const mapped = rows.map((r) => ({
    id: r.id,
    title: r.title,
    pinned: r.pinned === 1,
    messageCount: r.msg_count ?? 0,
    lastMessagePreview: (r.last_msg ?? "").slice(0, 90),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));

  if (!q) return mapped;
  return mapped.filter(
    (t) =>
      t.title.toLowerCase().includes(q) ||
      t.lastMessagePreview.toLowerCase().includes(q)
  );
}

export function updateChatThread(
  id: string,
  patch: { title?: string; pinned?: boolean }
): boolean {
  ensureThreadTables();
  const db = getDB();
  const existing = db
    .prepare("SELECT title, pinned FROM chat_threads WHERE id = ?")
    .get(id) as { title: string; pinned: number } | undefined;
  if (!existing) return false;

  const nextTitle = patch.title?.trim() || existing.title;
  const nextPinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned;
  const res = db
    .prepare("UPDATE chat_threads SET title = ?, pinned = ?, updated_at = ? WHERE id = ?")
    .run(nextTitle, nextPinned, new Date().toISOString(), id) as { changes?: number };
  return (res?.changes ?? 0) > 0;
}

export function deleteChatThread(id: string): boolean {
  ensureThreadTables();
  const db = getDB();
  db.prepare("DELETE FROM chat_thread_messages WHERE thread_id = ?").run(id);
  const res = db.prepare("DELETE FROM chat_threads WHERE id = ?").run(id) as { changes?: number };
  return (res?.changes ?? 0) > 0;
}

export function appendThreadMessage(msg: {
  id?: string;
  threadId: string;
  role: "user" | "assistant";
  content: string;
  confidence?: string;
  timestamp?: string;
}): ThreadMessage {
  ensureThreadTables();
  const now = msg.timestamp ?? new Date().toISOString();
  const entry: ThreadMessage = {
    id: msg.id ?? `tmsg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    threadId: msg.threadId,
    role: msg.role,
    content: msg.content,
    confidence: msg.confidence,
    timestamp: now,
  };

  const db = getDB();
  // Ensure parent thread exists
  const exists = db.prepare("SELECT id, title FROM chat_threads WHERE id = ?").get(msg.threadId) as
    | { id: string; title: string }
    | undefined;
  if (!exists) {
    const autoTitle =
      msg.role === "user"
        ? msg.content.replace(/\s+/g, " ").trim().slice(0, 42) || "New Chat"
        : "New Chat";
    createChatThread(autoTitle, msg.threadId);
  } else if (exists.title === "New Chat" && msg.role === "user" && msg.content.trim()) {
    const autoTitle = msg.content.replace(/\s+/g, " ").trim().slice(0, 42);
    db.prepare("UPDATE chat_threads SET title = ?, updated_at = ? WHERE id = ?").run(
      autoTitle,
      now,
      msg.threadId
    );
  } else {
    db.prepare("UPDATE chat_threads SET updated_at = ? WHERE id = ?").run(now, msg.threadId);
  }

  db.prepare(
    `INSERT OR REPLACE INTO chat_thread_messages (id, thread_id, role, content, confidence, timestamp)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(entry.id, entry.threadId, entry.role, entry.content, entry.confidence ?? null, entry.timestamp);

  return entry;
}

export function getThreadMessages(threadId: string, limit = 100): ThreadMessage[] {
  ensureThreadTables();
  const db = getDB();
  const rows = db
    .prepare(
      "SELECT id, thread_id, role, content, confidence, timestamp FROM chat_thread_messages WHERE thread_id = ? ORDER BY timestamp ASC LIMIT ?"
    )
    .all(threadId, limit) as Array<{
    id: string;
    thread_id: string;
    role: "user" | "assistant";
    content: string;
    confidence: string | null;
    timestamp: string;
  }>;
  return rows.map((r) => ({
    id: r.id,
    threadId: r.thread_id,
    role: r.role,
    content: r.content,
    confidence: r.confidence ?? undefined,
    timestamp: r.timestamp,
  }));
}

export function exportThreadAsMarkdown(threadId: string): string {
  ensureThreadTables();
  const db = getDB();
  const thread = db
    .prepare("SELECT title, created_at FROM chat_threads WHERE id = ?")
    .get(threadId) as { title: string; created_at: string } | undefined;
  const msgs = getThreadMessages(threadId, 500);
  const header = `# ${thread?.title ?? "Creater Chat"}\n_Exported: ${new Date().toISOString()}_\n\n---\n\n`;
  const body = msgs
    .map((m) => `### ${m.role === "user" ? "You" : "Creater AI"}\n${m.content}\n`)
    .join("\n---\n\n");
  return header + body;
}
