// ════════════════════════════════════════════════════════════════════════════════
// src/skills/skillPromoter.ts — 1-Click Self-Evolving Skill Promotion Bridge
// Surfaces repeated procedural lessons from `proceduralMemory.ts` so the user can
// approve & promote recurring workflows into permanent skills in 1 click.
// ════════════════════════════════════════════════════════════════════════════════

import { initDatabase } from "@memory/db.js";
import { getSkillPromotionCandidates, listLearnedLessons } from "../intelligence/proceduralMemory.js";

export interface SkillPromotionSummary {
  candidateCount: number;
  recentLessonCount: number;
  candidates: Array<{
    taskSignature: string;
    goalPattern: string;
    successCount: number;
    suggestion: string;
  }>;
}

export function getSkillPromotionSummary(limit = 5): SkillPromotionSummary {
  try {
    initDatabase();
    const rawCandidates = getSkillPromotionCandidates(limit) as Array<{
      task_signature?: string;
      goal_pattern?: string;
      success_count?: number;
    }>;
    const recentLessons = listLearnedLessons(10);

    const candidates = rawCandidates.map((c) => {
      const sig = String(c.task_signature ?? c.goal_pattern ?? "workflow");
      const count = Number(c.success_count ?? 0);
      return {
        taskSignature: sig,
        goalPattern: String(c.goal_pattern ?? sig),
        successCount: count,
        suggestion: `Bro tum "${sig}" ${count} baar repeat kar chuke ho — iska permanent 1-click skill bana du?`,
      };
    });

    return {
      candidateCount: candidates.length,
      recentLessonCount: recentLessons.length,
      candidates,
    };
  } catch {
    return { candidateCount: 0, recentLessonCount: 0, candidates: [] };
  }
}
