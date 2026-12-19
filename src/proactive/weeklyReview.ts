// ════════════════════════════════════════════════════════════════════════════════
// src/proactive/weeklyReview.ts — Hinglish Sunday Weekly Life & Mood Review
// Summarizes the past 7 days of completed/pending tasks, emotional patterns,
// and stored memories into a warm, actionable Hinglish weekly recap.
// ════════════════════════════════════════════════════════════════════════════════

import { getDB } from "@memory/db.js";
import { sendNtfyAlert } from "./ntfyClient.js";
import { createLogger } from "@utils/logger.js";

const log = createLogger("proactive/weeklyReview");

export interface WeeklyReviewStats {
  periodDays: number;
  tasksCompleted: number;
  tasksPending: number;
  messagesCount: number;
  newFactsCount: number;
  dominantMood: string;
  moodBreakdown: Record<string, number>;
  summaryMarkdown: string;
}

/**
 * Generates a personal Hinglish Weekly Life & Mood Review from local SQLite memory.
 */
export function generateWeeklyReview(periodDays = 7): WeeklyReviewStats {
  const db = getDB();
  const sinceExpr = `-${Math.max(1, periodDays)} days`;

  let tasksCompleted = 0;
  let tasksPending = 0;
  let messagesCount = 0;
  let newFactsCount = 0;
  const moodBreakdown: Record<string, number> = {};

  try {
    const doneRow = db
      .prepare(
        `SELECT COUNT(*) as c FROM tasks WHERE status = 'done' AND completed_at >= datetime('now', ?)`
      )
      .get(sinceExpr) as { c?: number } | null;
    tasksCompleted = doneRow?.c ?? 0;

    const pendRow = db
      .prepare(`SELECT COUNT(*) as c FROM tasks WHERE status IN ('pending', 'in_progress')`)
      .get() as { c?: number } | null;
    tasksPending = pendRow?.c ?? 0;
  } catch {
    // non-fatal if mock DB
  }

  try {
    const msgRow = db
      .prepare(`SELECT COUNT(*) as c FROM messages WHERE created_at >= datetime('now', ?)`)
      .get(sinceExpr) as { c?: number } | null;
    messagesCount = msgRow?.c ?? 0;
  } catch {
    // ignore
  }

  try {
    const factRow = db
      .prepare(`SELECT COUNT(*) as c FROM facts WHERE updated_at >= datetime('now', ?)`)
      .get(sinceExpr) as { c?: number } | null;
    newFactsCount = factRow?.c ?? 0;
  } catch {
    // ignore
  }

  try {
    const moodRows = db
      .prepare(
        `SELECT mood, COUNT(*) as c FROM emotion_log WHERE created_at >= datetime('now', ?) GROUP BY mood`
      )
      .all(sinceExpr) as Array<{ mood?: string; c?: number }>;
    for (const r of moodRows) {
      if (r.mood) moodBreakdown[r.mood] = r.c ?? 0;
    }
  } catch {
    // ignore
  }

  const sortedMoods = Object.entries(moodBreakdown).sort((a, b) => b[1] - a[1]);
  const dominantMood = sortedMoods[0]?.[0] ?? "balanced";

  const moodAdvice =
    dominantMood === "stressed" || dominantMood === "anxious" || dominantMood === "sad"
      ? "Is hafte thoda stress zyada raha bro — agle hafte breaks aur sleep ko priority dena!"
      : "Energy aur mood kaafi solid raha bro — isi momentum ko agle hafte carry karo!";

  const summaryMarkdown = [
    `📅 **Creater AI — Weekly Life & Mood Recap (Last ${periodDays} Days)**`,
    "",
    `• ✅ Tasks Completed: **${tasksCompleted}** | ⏳ Pending: **${tasksPending}**`,
    `• 💬 Conversations Logged: **${messagesCount}** | 🧠 New Facts Learned: **${newFactsCount}**`,
    `• 💛 Dominant Mood: **${dominantMood}**`,
    "",
    `💡 **Bro Tip:** ${moodAdvice}`,
  ].join("\n");

  log.info("Generated weekly review", { tasksCompleted, tasksPending, dominantMood });

  return {
    periodDays,
    tasksCompleted,
    tasksPending,
    messagesCount,
    newFactsCount,
    dominantMood,
    moodBreakdown,
    summaryMarkdown,
  };
}

/**
 * Generates and optionally pushes the Weekly Review to phone via ntfy.
 */
export async function deliverWeeklyReview(sendPhonePush = true): Promise<WeeklyReviewStats> {
  const review = generateWeeklyReview(7);
  if (sendPhonePush) {
    await sendNtfyAlert({
      title: "Creater AI — Weekly Recap",
      message: review.summaryMarkdown.replace(/\*\*/g, ""),
      priority: "default",
      tags: ["calendar", "sparkles"],
    });
  }
  return review;
}
