// ════════════════════════════════════════════════════════════════════════════════
// src/memory/shortTerm.ts — Short-term memory: recent conversation messages
// ════════════════════════════════════════════════════════════════════════════════

import { getDB } from "./db.js";
import { createLogger } from "@utils/logger.js";
import { generateId, estimateTokens } from "@utils/helpers.js";
import { env } from "@config/index.js";

const log = createLogger("memory/shortTerm");

export interface Message {
  id: string;
  rowid?: number;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  channel: string;
  sessionId?: string;
  isDefective?: boolean;
  emotion?: string;
  intent?: string;
  tokensEstimated: number;
  createdAt: string;
  expiresAt: string | null;
}

export interface HistoryOrderingDiagnostics {
  hasHistory: boolean;
  messageCount: number;
  chronologicalValid: boolean;
  orderingValid: boolean;
  hasLeadingOrphanAssistant: boolean;
  hasConsecutiveUserWithoutReply: boolean;
  hasLegitimateConsecutiveAssistantOrTool: boolean;
  issues: string[];
}

// ─── Active Session Tracking per Channel (Non-Destructive Isolation) ─────────────
const activeChannelSessions = new Map<string, string>();

export function getActiveSessionId(channel = "tui"): string {
  return activeChannelSessions.get(channel) ?? "default";
}

export function setActiveSessionId(channel: string, sessionId: string): void {
  const cleanSession = sessionId.trim() || "default";
  activeChannelSessions.set(channel, cleanSession);
}

/**
 * Rotates the active session ID for a channel without deleting any historical messages.
 * Subsequent reads/writes on that channel are isolated to the new session.
 */
export function startNewConversationSession(channel = "web", explicitSessionId?: string): string {
  const nextSessionId =
    explicitSessionId?.trim() || `sess_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  activeChannelSessions.set(channel, nextSessionId);
  log.info("Started new isolated conversation session", { channel, sessionId: nextSessionId });
  return nextSessionId;
}

interface SqlPreparedStatement {
  run: (...params: unknown[]) => { changes: number };
  get: (...params: unknown[]) => unknown;
  all: (...params: unknown[]) => unknown[];
}

interface RawMessageRow {
  rowid?: number;
  id: string;
  role: string;
  content: string;
  channel: string;
  session_id?: string | null;
  is_defective?: number | null;
  emotion?: string | null;
  intent?: string | null;
  tokens_estimated?: number | null;
  created_at: string;
  expires_at?: string | null;
}

interface PreparedShortTermStatements {
  insertStmt: SqlPreparedStatement;
  insertWithTimestampStmt: SqlPreparedStatement;
  recentStmt: SqlPreparedStatement;
  byChannelStmt: SqlPreparedStatement;
  byChannelAndSessionStmt: SqlPreparedStatement;
  lastAssistantStmt: SqlPreparedStatement;
  markDefectiveStmt: SqlPreparedStatement;
  deleteExpiredStmt: SqlPreparedStatement;
  countStmt: SqlPreparedStatement;
}

// ─── Prepared Statements (cached for performance) ─────────────────────────────────
let preparedStatements: PreparedShortTermStatements | undefined;

function ensureMessagesColumns(db: { exec: (sql: string) => void }): void {
  try {
    db.exec("ALTER TABLE messages ADD COLUMN session_id TEXT DEFAULT 'default'");
  } catch {
    /* already exists */
  }
  try {
    db.exec("ALTER TABLE messages ADD COLUMN is_defective INTEGER DEFAULT 0");
  } catch {
    /* already exists */
  }
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_messages_channel_session ON messages(channel, session_id)");
  } catch {
    /* already exists */
  }
}

function statements(): PreparedShortTermStatements {
  if (!preparedStatements) {
    const db = getDB() as {
      exec: (sql: string) => void;
      prepare: (sql: string) => SqlPreparedStatement;
    };
    ensureMessagesColumns(db);
    preparedStatements = {
      insertStmt: db.prepare(`
        INSERT INTO messages (id, role, content, channel, session_id, is_defective, emotion, intent, tokens_estimated, expires_at)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, datetime('now', '+' || ? || ' hours'))
      `),
      insertWithTimestampStmt: db.prepare(`
        INSERT INTO messages (id, role, content, channel, session_id, is_defective, emotion, intent, tokens_estimated, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, datetime('now', '+' || ? || ' hours'))
      `),
      recentStmt: db.prepare(`
        SELECT rowid, * FROM messages
        WHERE (expires_at IS NULL OR expires_at > datetime('now'))
          AND COALESCE(is_defective, 0) = 0
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?
      `),
      byChannelStmt: db.prepare(`
        SELECT rowid, * FROM messages
        WHERE channel = ?
          AND (expires_at IS NULL OR expires_at > datetime('now'))
          AND COALESCE(is_defective, 0) = 0
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?
      `),
      byChannelAndSessionStmt: db.prepare(`
        SELECT rowid, * FROM messages
        WHERE channel = ?
          AND COALESCE(session_id, 'default') = ?
          AND (expires_at IS NULL OR expires_at > datetime('now'))
          AND COALESCE(is_defective, 0) = 0
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?
      `),
      lastAssistantStmt: db.prepare(`
        SELECT rowid, * FROM messages
        WHERE channel = ?
          AND COALESCE(session_id, 'default') = ?
          AND role = 'assistant'
          AND COALESCE(is_defective, 0) = 0
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
      `),
      markDefectiveStmt: db.prepare(`
        UPDATE messages
        SET is_defective = 1
        WHERE id = ?
      `),
      deleteExpiredStmt: db.prepare(`
        DELETE FROM messages WHERE expires_at IS NOT NULL AND expires_at <= datetime('now')
      `),
      countStmt: db.prepare(`
        SELECT COUNT(*) as count FROM messages
        WHERE (expires_at IS NULL OR expires_at > datetime('now'))
      `),
    };
  }
  return preparedStatements;
}

function mapRowToMessage(raw: RawMessageRow): Message {
  const effectiveRole: Message["role"] =
    raw.intent === "__tool_message__" ? "tool" : (raw.role as Message["role"]);
  return {
    id: raw.id,
    rowid: typeof raw.rowid === "number" ? raw.rowid : undefined,
    role: effectiveRole,
    content: raw.content,
    channel: raw.channel,
    sessionId: raw.session_id ?? "default",
    isDefective: Boolean(raw.is_defective),
    emotion: raw.emotion ?? undefined,
    intent: raw.intent === "__tool_message__" ? "tool" : (raw.intent ?? undefined),
    tokensEstimated: raw.tokens_estimated ?? 0,
    createdAt: raw.created_at,
    expiresAt: raw.expires_at ?? null,
  };
}

// ─── Operations ───────────────────────────────────────────────────────────────────

/**
 * Store a new message in short-term memory.
 * Preserves backward compatibility with existing callers while supporting sessionId
 * and deterministic same-second timestamp testing.
 */
export function addMessage(
  role: Message["role"],
  content: string,
  channel = "tui",
  metadata?: {
    emotion?: string;
    intent?: string;
    sessionId?: string;
    createdAtOverride?: string;
  }
): Message {
  const id = generateId();
  const tokens = estimateTokens(content);
  const ttl = env.SHORT_TERM_TTL_HOURS;
  const sessionId = metadata?.sessionId?.trim() || getActiveSessionId(channel);

  // SQLite schema constrains role IN ('user', 'assistant', 'system'); map 'tool' safely
  const dbRole = role === "tool" ? "assistant" : role;
  const dbIntent = role === "tool" ? "__tool_message__" : (metadata?.intent ?? null);

  if (metadata?.createdAtOverride) {
    statements().insertWithTimestampStmt.run(
      id,
      dbRole,
      content,
      channel,
      sessionId,
      metadata?.emotion ?? null,
      dbIntent,
      tokens,
      metadata.createdAtOverride,
      ttl.toString()
    );
  } else {
    statements().insertStmt.run(
      id,
      dbRole,
      content,
      channel,
      sessionId,
      metadata?.emotion ?? null,
      dbIntent,
      tokens,
      ttl.toString()
    );
  }

  log.mem(`Stored ${role} message (${tokens} tokens)`, { id, channel, sessionId });

  return {
    id,
    role,
    content,
    channel,
    sessionId,
    isDefective: false,
    emotion: metadata?.emotion,
    intent: metadata?.intent,
    tokensEstimated: tokens,
    createdAt: metadata?.createdAtOverride ?? new Date().toISOString(),
    expiresAt: null,
  };
}

/**
 * Get recent messages across all channels (newest first, ordered by created_at DESC, rowid DESC).
 */
export function getRecentMessages(limit = 20): Message[] {
  const rows = statements().recentStmt.all(limit) as RawMessageRow[];
  return rows.map(mapRowToMessage);
}

/**
 * Get recent messages for a specific channel and active/explicit session (newest first).
 */
export function getChannelMessages(channel: string, limit = 20, sessionId?: string): Message[] {
  const effectiveSession = sessionId?.trim() || getActiveSessionId(channel);
  const rows = statements().byChannelAndSessionStmt.all(channel, effectiveSession, limit) as RawMessageRow[];
  return rows.map(mapRowToMessage);
}

/**
 * Get messages formatted as chat history for LLM consumption.
 * Returns in chronological order (oldest first).
 * Preserves legitimate consecutive assistant and tool messages without blindly forcing alternating roles.
 */
export function getChatHistory(limit = 10): Array<{ role: string; content: string }> {
  const messages = getRecentMessages(limit);
  return messages
    .reverse() // chronological order (guaranteed by ORDER BY created_at DESC, rowid DESC)
    .map((m) => ({ role: m.role, content: m.content }));
}

export function getChannelChatHistory(
  channel: string,
  limit = 10,
  sessionId?: string
): Array<{ role: string; content: string }> {
  const messages = getChannelMessages(channel, limit, sessionId);
  return messages
    .reverse() // chronological order (guaranteed by ORDER BY created_at DESC, rowid DESC)
    .map((m) => ({ role: m.role, content: m.content }));
}

/**
 * Marks the most recent assistant message in the channel/session as defective
 * so it is excluded from subsequent conversational context (Complaint Recovery).
 */
export function markLastAssistantMessageDefective(channel = "web", sessionId?: string): Message | null {
  const effectiveSession = sessionId?.trim() || getActiveSessionId(channel);
  const row = statements().lastAssistantStmt.get(channel, effectiveSession) as RawMessageRow | null;
  if (!row) return null;
  statements().markDefectiveStmt.run(row.id);
  log.info("Marked defective assistant message for complaint recovery", {
    id: row.id,
    channel,
    sessionId: effectiveSession,
  });
  return mapRowToMessage({ ...row, is_defective: 1 });
}

const COMPLAINT_RECOVERY_CUE_REGEX =
  /\b(?:what\s+are\s+you\s+(?:writing|saying)|nonsense|gibberish|rubbish|makes?\s+no\s+sense|ye\s+kya\s+(?:likh|bol)|pagal\s+(?:ha|hai)|bakwas|wrong\s+answer)\b/i;

/**
 * Inspects a chronological message sequence for ordering and continuity diagnostics.
 * Explicitly allows legitimate consecutive assistant or tool messages and complaint turns
 * whose intervening defective assistant turn was excluded, while detecting missing history,
 * timestamp/rowid inversions, or unanswered consecutive user turns.
 */
export function inspectHistoryOrderingDiagnostics(
  messages: Array<{
    role: string;
    content: string;
    createdAt?: string;
    rowid?: number;
  }>
): HistoryOrderingDiagnostics {
  const issues: string[] = [];
  const hasHistory = messages.length > 0;
  if (!hasHistory) {
    issues.push("Conversation history is empty");
  }

  let chronologicalValid = true;
  for (let i = 1; i < messages.length; i++) {
    const prev = messages[i - 1]!;
    const curr = messages[i]!;
    if (prev.createdAt && curr.createdAt && prev.createdAt > curr.createdAt) {
      chronologicalValid = false;
      issues.push(`Timestamp inversion at index ${i}: '${prev.createdAt}' > '${curr.createdAt}'`);
    } else if (
      prev.createdAt &&
      curr.createdAt &&
      prev.createdAt === curr.createdAt &&
      typeof prev.rowid === "number" &&
      typeof curr.rowid === "number" &&
      prev.rowid > curr.rowid
    ) {
      chronologicalValid = false;
      issues.push(`Same-second rowid inversion at index ${i}: rowid ${prev.rowid} > ${curr.rowid}`);
    }
  }

  const hasLeadingOrphanAssistant =
    messages.length >= 2 &&
    messages[0]?.role === "assistant" &&
    messages[1]?.role === "user" &&
    messages[messages.length - 1]?.role === "user";

  if (hasLeadingOrphanAssistant) {
    issues.push("History begins with an orphan assistant reply followed by inverted user turns");
  }

  let hasConsecutiveUserWithoutReply = false;
  let hasLegitimateConsecutiveAssistantOrTool = false;

  for (let i = 1; i < messages.length; i++) {
    const prevRole = messages[i - 1]!.role;
    const curr = messages[i]!;
    const currRole = curr.role;
    if (prevRole === "user" && currRole === "user") {
      // Allow user -> user ONLY when the second user message is an answered complaint turn
      // whose intervening defective assistant turn was intentionally excluded
      const isAnsweredComplaintTurn =
        COMPLAINT_RECOVERY_CUE_REGEX.test(curr.content) &&
        i + 1 < messages.length &&
        messages[i + 1]?.role === "assistant";
      if (!isAnsweredComplaintTurn) {
        hasConsecutiveUserWithoutReply = true;
        issues.push(`Consecutive unanswered user messages detected at indices ${i - 1} and ${i}`);
      }
    }
    if ((prevRole === "assistant" || prevRole === "tool") && (currRole === "assistant" || currRole === "tool")) {
      hasLegitimateConsecutiveAssistantOrTool = true;
    }
  }

  const orderingValid = chronologicalValid && !hasLeadingOrphanAssistant && !hasConsecutiveUserWithoutReply;

  return {
    hasHistory,
    messageCount: messages.length,
    chronologicalValid,
    orderingValid,
    hasLeadingOrphanAssistant,
    hasConsecutiveUserWithoutReply,
    hasLegitimateConsecutiveAssistantOrTool,
    issues,
  };
}

/**
 * Get total active message count.
 */
export function getMessageCount(): number {
  const result = statements().countStmt.get() as { count: number };
  return result.count;
}

/**
 * Clean up expired messages. Called periodically.
 */
export function cleanExpired(): number {
  const result = statements().deleteExpiredStmt.run();
  if (result.changes > 0) {
    log.info(`Cleaned ${result.changes} expired messages`);
  }
  return result.changes;
}
