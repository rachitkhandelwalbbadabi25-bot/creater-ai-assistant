// ════════════════════════════════════════════════════════════════════════════════
// src/intelligence/proceduralMemory.ts — Real SQLite Self-Evolution Playbook
// Persists execution outcomes, working strategies, and mistakes-to-avoid across
// sessions so ToolsAgent, UniversalWebOperator, and UniversalExecutor genuinely
// learn from past runs instead of repeating errors.
// ════════════════════════════════════════════════════════════════════════════════

import { db, initDatabase } from "@memory/db.js";
import { createLogger } from "@utils/logger.js";
import { processExperience } from "./learningEngine.js";

const log = createLogger("intelligence/proceduralMemory");

export interface LearnedLesson {
  id: string;
  domain: string;
  taskPattern: string;
  strategy: string;
  mistakeToAvoid: string;
  successCount: number;
  failCount: number;
  confidence: number;
  promotedSkill: boolean;
  lastError: string;
  updatedAt: string;
}

export interface RecordLessonInput {
  domain: string;
  taskPattern: string;
  strategy: string;
  mistakeToAvoid?: string;
  success: boolean;
  errorDetail?: string;
  toolName?: string;
}

interface LessonRow {
  id: string;
  domain: string;
  task_pattern: string;
  strategy: string;
  mistake_to_avoid: string | null;
  success_count: number;
  fail_count: number;
  confidence: number;
  promoted_skill: number;
  last_error: string | null;
  updated_at: string;
}

function ensureLessonsTable(): void {
  try {
    initDatabase();
    db.exec(`
      CREATE TABLE IF NOT EXISTS learned_lessons (
        id TEXT PRIMARY KEY,
        domain TEXT NOT NULL,
        task_pattern TEXT NOT NULL,
        strategy TEXT NOT NULL,
        mistake_to_avoid TEXT DEFAULT '',
        success_count INTEGER NOT NULL DEFAULT 0,
        fail_count INTEGER NOT NULL DEFAULT 0,
        confidence REAL NOT NULL DEFAULT 0.5,
        promoted_skill INTEGER NOT NULL DEFAULT 0,
        last_error TEXT DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(domain, task_pattern)
      );
    `);
  } catch (err) {
    log.warn("Could not ensure learned_lessons table", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function normalizeTaskPattern(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/https?:\/\/[^\s]+/g, "<url>")
    .replace(/["'“”][^"'“”]{1,60}["'“”]/g, "<text>")
    .replace(/\b[a-z0-9_.-]+[\\/][a-z0-9_./-]+\.[a-z0-9]{1,6}\b/gi, "<file>")
    .replace(/\b\d+\b/g, "<num>")
    .replace(/[^a-z0-9<>_\s.-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function rowToLesson(row: LessonRow): LearnedLesson {
  return {
    id: row.id,
    domain: row.domain,
    taskPattern: row.task_pattern,
    strategy: row.strategy,
    mistakeToAvoid: row.mistake_to_avoid || "",
    successCount: Number(row.success_count || 0),
    failCount: Number(row.fail_count || 0),
    confidence: Number(row.confidence ?? 0.5),
    promotedSkill: Boolean(row.promoted_skill),
    lastError: row.last_error || "",
    updatedAt: row.updated_at || new Date().toISOString(),
  };
}

/**
 * Records a real execution outcome (working strategy or mistake-to-avoid) in SQLite
 * and feeds the live in-memory experience/learning engine.
 */
export function recordExecutionLesson(input: RecordLessonInput): LearnedLesson | null {
  const domain = (input.domain || "general").toLowerCase().trim().slice(0, 48);
  const taskPattern = normalizeTaskPattern(input.taskPattern || "");
  if (!taskPattern || taskPattern.length < 3) return null;

  // Feed live learning engine / experience memory so proactiveEngine & selfOptimizer get real data
  try {
    processExperience({
      success: input.success,
      toolName: input.toolName || domain,
      details: {
        domain,
        taskPattern,
        strategy: input.strategy.slice(0, 160),
        ...(input.errorDetail ? { error: input.errorDetail.slice(0, 160) } : {}),
      },
    });
  } catch {
    // non-fatal
  }

  try {
    ensureLessonsTable();
    const existing = db
      .prepare("SELECT * FROM learned_lessons WHERE domain = ? AND task_pattern = ?")
      .get(domain, taskPattern) as LessonRow | undefined;

    if (existing) {
      const nextSuccess = existing.success_count + (input.success ? 1 : 0);
      const nextFail = existing.fail_count + (input.success ? 0 : 1);
      const total = Math.max(1, nextSuccess + nextFail);
      const nextConfidence = Math.min(0.99, Math.max(0.1, Number(((nextSuccess + 0.5) / (total + 1)).toFixed(3))));
      const nextStrategy = input.success && input.strategy.trim()
        ? input.strategy.trim().slice(0, 260)
        : existing.strategy;
      const nextMistake = !input.success && (input.mistakeToAvoid || input.errorDetail)
        ? (input.mistakeToAvoid || input.errorDetail || "").trim().slice(0, 220)
        : existing.mistake_to_avoid || "";
      const nextError = input.success ? "" : (input.errorDetail || existing.last_error || "").slice(0, 220);

      db.prepare(
        `UPDATE learned_lessons
         SET strategy = ?, mistake_to_avoid = ?, success_count = ?, fail_count = ?, confidence = ?, last_error = ?, updated_at = datetime('now')
         WHERE id = ?`
      ).run(nextStrategy, nextMistake, nextSuccess, nextFail, nextConfidence, nextError, existing.id);

      const updated = db.prepare("SELECT * FROM learned_lessons WHERE id = ?").get(existing.id) as LessonRow | undefined;
      return updated ? rowToLesson(updated) : null;
    }

    const id = `lesson_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const successCount = input.success ? 1 : 0;
    const failCount = input.success ? 0 : 1;
    const confidence = input.success ? 0.72 : 0.35;
    const strategy = (input.strategy || "").trim().slice(0, 260);
    const mistake = (input.mistakeToAvoid || (!input.success ? input.errorDetail : "") || "").trim().slice(0, 220);
    const lastError = input.success ? "" : (input.errorDetail || "").slice(0, 220);

    db.prepare(
      `INSERT INTO learned_lessons (id, domain, task_pattern, strategy, mistake_to_avoid, success_count, fail_count, confidence, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, domain, taskPattern, strategy, mistake, successCount, failCount, confidence, lastError);

    const inserted = db.prepare("SELECT * FROM learned_lessons WHERE id = ?").get(id) as LessonRow | undefined;
    return inserted ? rowToLesson(inserted) : null;
  } catch (err) {
    log.warn("Failed to persist learned lesson", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Retrieves the most relevant persisted lessons & mistakes-to-avoid for a new goal/domain.
 */
export function retrieveRelevantLessons(query: string, domain?: string, limit = 3): LearnedLesson[] {
  try {
    ensureLessonsTable();
    const rows = db
      .prepare("SELECT * FROM learned_lessons ORDER BY updated_at DESC LIMIT 80")
      .all() as LessonRow[];
    if (!rows || rows.length === 0) return [];

    const normalizedQuery = normalizeTaskPattern(query);
    const queryTokens = new Set(
      normalizedQuery
        .split(/\s+/)
        .filter((t) => t.length >= 3 && !["the", "and", "for", "with", "that", "this", "from", "into", "bro", "yaar"].includes(t))
    );
    const domainLower = (domain || "").toLowerCase().trim();

    const scored = rows
      .map((row) => {
        const lesson = rowToLesson(row);
        let score = 0;

        if (domainLower && lesson.domain === domainLower) {
          score += 35;
        } else if (domainLower && (lesson.taskPattern.includes(domainLower) || lesson.strategy.toLowerCase().includes(domainLower))) {
          score += 20;
        }

        const haystack = `${lesson.domain} ${lesson.taskPattern} ${lesson.strategy} ${lesson.mistakeToAvoid}`.toLowerCase();
        let tokenMatches = 0;
        for (const tok of queryTokens) {
          if (haystack.includes(tok)) tokenMatches++;
        }
        if (queryTokens.size > 0) {
          score += Math.min(50, tokenMatches * 14);
        }

        // Prioritize lessons that carry either proven strategy or a concrete mistake to avoid
        if (lesson.mistakeToAvoid) score += 12;
        if (lesson.successCount >= 2) score += 10;
        score += Math.round(lesson.confidence * 10);

        return { lesson, score, tokenMatches };
      })
      .filter((item) => item.score >= 28 && (item.tokenMatches > 0 || (domainLower && item.lesson.domain === domainLower)))
      .sort((a, b) => b.score - a.score);

    return scored.slice(0, limit).map((s) => s.lesson);
  } catch {
    return [];
  }
}

/**
 * Formats retrieved lessons into a compact, CPU-friendly prompt block (<= 480 chars)
 * so local Ollama models benefit from past experience without prompt bloat.
 */
export function formatLessonsForPrompt(lessons: LearnedLesson[]): string {
  if (!lessons || lessons.length === 0) return "";
  const lines = lessons.map((l) => {
    const parts: string[] = [];
    if (l.strategy) parts.push(`Works: ${l.strategy.slice(0, 90)}`);
    if (l.mistakeToAvoid) parts.push(`Avoid: ${l.mistakeToAvoid.slice(0, 90)}`);
    return `- [${l.domain}] ${parts.join(" | ")}`;
  });
  const block = `LEARNED EXPERIENCE (from past runs):\n${lines.join("\n")}`;
  return block.length > 480 ? `${block.slice(0, 477)}...` : block;
}

export function listLearnedLessons(limit = 20): LearnedLesson[] {
  try {
    ensureLessonsTable();
    const rows = db
      .prepare("SELECT * FROM learned_lessons ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as LessonRow[];
    return (rows || []).map(rowToLesson);
  } catch {
    return [];
  }
}

const BARE_DOMAIN_TRIGGERS = new Set([
  "browser",
  "web",
  "workflow",
  "general",
  "file",
  "files",
  "system",
  "shell",
  "search",
  "code",
  "task",
]);

const EPHEMERAL_OR_PLACEHOLDER_PATTERN = /(?:127\.0\.0\.1:\d+|localhost:\d+|<url>)/i;
const PLACEHOLDER_STRATEGY_PATTERN = /^(?:use tool sequence:|executed verified chain:)/i;

function validatePromotableLesson(lesson: LearnedLesson): { ok: boolean; reason?: string } {
  const pattern = lesson.taskPattern.trim();
  const strategy = lesson.strategy.trim();
  const combined = `${pattern} ${strategy} ${lesson.mistakeToAvoid}`;

  if (EPHEMERAL_OR_PLACEHOLDER_PATTERN.test(combined)) {
    return {
      ok: false,
      reason: "Lesson references ephemeral localhost port or unresolved <url> placeholder.",
    };
  }
  if (PLACEHOLDER_STRATEGY_PATTERN.test(strategy)) {
    return {
      ok: false,
      reason: "Lesson strategy is a non-actionable placeholder summary.",
    };
  }
  if (pattern.length < 12 || BARE_DOMAIN_TRIGGERS.has(pattern.toLowerCase())) {
    return {
      ok: false,
      reason: "Lesson task pattern is too short or generic to promote safely as a skill trigger.",
    };
  }
  return { ok: true };
}

export function getSkillPromotionCandidates(limit = 5): LearnedLesson[] {
  try {
    ensureLessonsTable();
    const rows = db
      .prepare(
        `SELECT * FROM learned_lessons
         WHERE success_count >= 2 AND promoted_skill = 0 AND length(strategy) > 6
         ORDER BY success_count DESC, updated_at DESC
         LIMIT ?`
      )
      .all(limit * 3) as LessonRow[];
    return (rows || [])
      .map(rowToLesson)
      .filter((lesson) => validatePromotableLesson(lesson).ok)
      .slice(0, limit);
  } catch {
    return [];
  }
}

/**
 * Promotes a proven repeated lesson into a persisted reusable Skill in SQLite.
 */
export async function promoteLessonToSkill(
  lessonId: string
): Promise<{ success: boolean; skillName?: string; error?: string }> {
  try {
    ensureLessonsTable();
    const row = db.prepare("SELECT * FROM learned_lessons WHERE id = ?").get(lessonId) as LessonRow | undefined;
    if (!row) {
      return { success: false, error: `Lesson "${lessonId}" not found.` };
    }
    const lesson = rowToLesson(row);
    const check = validatePromotableLesson(lesson);
    if (!check.ok) {
      log.info("Skipped promoting unsafe/generic learned lesson", { lessonId, reason: check.reason });
      return { success: false, error: check.reason };
    }

    const skillName = `learned_${lesson.domain}_${lesson.id.slice(-5)}`.replace(/[^a-z0-9_-]/gi, "_");
    const description = `Auto-evolved skill from ${lesson.successCount} verified run(s): ${lesson.strategy}`;
    // Never register bare lesson.domain ("browser", "web", "workflow") as a trigger
    const triggers = JSON.stringify([lesson.taskPattern]);
    const steps = JSON.stringify([lesson.strategy]);

    db.prepare(
      `INSERT OR REPLACE INTO skills (id, name, description, trigger_patterns, steps, usage_count)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(`skill_${lesson.id}`, skillName, description, triggers, steps, lesson.successCount);

    db.prepare("UPDATE learned_lessons SET promoted_skill = 1, updated_at = datetime('now') WHERE id = ?").run(lessonId);
    log.info("Promoted learned lesson to reusable skill", { lessonId, skillName });
    return { success: true, skillName };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}
