import { NextResponse } from "next/server";
import { initDatabase, getDB } from "@memory/db.js";
import { getSystemInfo } from "@tools/laptop/system.js";
import {
  getSkillPromotionCandidates,
  listLearnedLessons,
  promoteLessonToSkill,
} from "../../../../intelligence/proceduralMemory.js";
import {
  evaluateProactiveOpportunities,
  generateSuggestions,
} from "../../../../intelligence/proactiveEngine.js";
import { runOptimizationCycle } from "../../../../intelligence/selfOptimizer.js";

export const dynamic = "force-dynamic";

export interface ProactiveFeedItem {
  id: string;
  category: "system" | "reminder" | "evolution" | "suggestion";
  severity: "warning" | "info" | "evolution";
  title: string;
  detail: string;
  actionType?: "promote_skill" | "quick_prompt" | "run_optimizer";
  lessonId?: string;
  quickPrompt?: string;
}

function queryUpcomingTasksAndSchedules(): {
  items: ProactiveFeedItem[];
  activeRemindersCount: number;
} {
  const items: ProactiveFeedItem[] = [];
  let activeRemindersCount = 0;

  try {
    const db = getDB();

    const overdue = db
      .prepare(
        `SELECT id, title, due_date, priority FROM tasks
         WHERE status IN ('pending', 'in_progress')
           AND due_date IS NOT NULL
           AND due_date < datetime('now')
         ORDER BY due_date ASC
         LIMIT 3`
      )
      .all() as Array<{ id: number; title: string; due_date: string; priority?: string }>;

    for (const task of overdue) {
      activeRemindersCount++;
      items.push({
        id: `task_overdue_${task.id}`,
        category: "reminder",
        severity: "warning",
        title: `Overdue: ${task.title}`,
        detail: `Due ${task.due_date}${task.priority ? ` [${task.priority}]` : ""}`,
        actionType: "quick_prompt",
        quickPrompt: `Help me complete my overdue task: ${task.title}`,
      });
    }

    const upcoming = db
      .prepare(
        `SELECT id, title, due_date FROM tasks
         WHERE status IN ('pending', 'in_progress')
           AND due_date IS NOT NULL
           AND due_date >= datetime('now')
           AND due_date <= datetime('now', '+24 hours')
         ORDER BY due_date ASC
         LIMIT 3`
      )
      .all() as Array<{ id: number; title: string; due_date: string }>;

    for (const task of upcoming) {
      activeRemindersCount++;
      items.push({
        id: `task_upcoming_${task.id}`,
        category: "reminder",
        severity: "info",
        title: `Upcoming: ${task.title}`,
        detail: `Due ${task.due_date}`,
        actionType: "quick_prompt",
        quickPrompt: `Show details for my upcoming task: ${task.title}`,
      });
    }

    const activeSchedules = db
      .prepare(
        `SELECT id, name, next_run_at FROM schedules
         WHERE status = 'ACTIVE'
           AND id NOT LIKE 'proactive_%'
         ORDER BY next_run_at ASC
         LIMIT 3`
      )
      .all() as Array<{ id: string; name: string; next_run_at?: number | null }>;

    for (const sched of activeSchedules) {
      activeRemindersCount++;
      const when = sched.next_run_at
        ? new Date(sched.next_run_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        : "scheduled";
      items.push({
        id: `schedule_${sched.id}`,
        category: "reminder",
        severity: "info",
        title: `Reminder: ${sched.name}`,
        detail: `Next run: ${when}`,
      });
    }
  } catch {
    /* ignore if tables are not populated yet */
  }

  return { items, activeRemindersCount };
}

export async function GET() {
  try {
    initDatabase();

    const items: ProactiveFeedItem[] = [];

    // 1. Real hardware / OS health signals (non-blocking: 1.5s budget so UI loads instantly)
    try {
      const sys = await Promise.race([
        getSystemInfo(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
      ]);
      if (sys?.battery && sys.battery.percent <= 20 && !sys.battery.charging) {
        items.push({
          id: "sys_low_battery",
          category: "system",
          severity: "warning",
          title: `Low Battery (${sys.battery.percent}%)`,
          detail: "Laptop is unplugged and running low — plug in your charger soon.",
        });
      }
      if (sys?.ram && sys.ram.usagePercent >= 90) {
        items.push({
          id: "sys_high_ram",
          category: "system",
          severity: "warning",
          title: `High RAM Usage (${sys.ram.usagePercent}%)`,
          detail: `${sys.ram.used} / ${sys.ram.total} in use — consider closing heavy apps.`,
          actionType: "quick_prompt",
          quickPrompt: "Check which processes are using the most RAM right now",
        });
      }
      if (sys?.cpu && sys.cpu.usage >= 92) {
        items.push({
          id: "sys_high_cpu",
          category: "system",
          severity: "warning",
          title: `High CPU Load (${sys.cpu.usage}%)`,
          detail: "CPU usage is spiking right now.",
          actionType: "quick_prompt",
          quickPrompt: "Check top CPU processes right now",
        });
      }
    } catch {
      /* non-fatal */
    }

    // 2. Real upcoming/overdue tasks and user reminders from SQLite
    const { items: reminderItems, activeRemindersCount } = queryUpcomingTasksAndSchedules();
    items.push(...reminderItems);

    // 3. Real Self-Evolution skill promotion candidates from SQLite learned_lessons
    const skillCandidates = getSkillPromotionCandidates(3);
    for (const candidate of skillCandidates) {
      items.push({
        id: `promote_lesson_${candidate.id}`,
        category: "evolution",
        severity: "evolution",
        title: `Save Learned Skill: ${candidate.domain}`,
        detail: `Succeeded ${candidate.successCount}× — ${candidate.strategy.slice(0, 110)}`,
        actionType: "promote_skill",
        lessonId: candidate.id,
      });
    }

    // 4. Live proactive intelligence opportunities (repeated failures / unused routines)
    const opportunities = evaluateProactiveOpportunities().filter((op) => op.priority === "high");
    for (let i = 0; i < Math.min(2, opportunities.length); i++) {
      const op = opportunities[i]!;
      items.push({
        id: `opp_${op.type}_${i}`,
        category: "suggestion",
        severity: op.type === "failure_pattern" ? "warning" : "info",
        title: op.type === "failure_pattern" ? "Repeated Failure Detected" : "Automation Opportunity",
        detail: op.detail,
        actionType: op.type === "failure_pattern" ? "run_optimizer" : undefined,
      });
    }

    const suggestions = generateSuggestions();
    if (suggestions.length > 0 && items.length < 6) {
      items.push({
        id: "proactive_suggestion_0",
        category: "suggestion",
        severity: "info",
        title: "Self-Evolution Suggestion",
        detail: suggestions[0]!,
        actionType: "run_optimizer",
      });
    }

    const recentLessons = listLearnedLessons(12);
    let totalLessonsCount = recentLessons.length;
    try {
      const row = getDB().prepare("SELECT COUNT(*) as cnt FROM learned_lessons").get() as { cnt: number } | undefined;
      if (row && typeof row.cnt === "number") totalLessonsCount = row.cnt;
    } catch {
      /* fallback to recentLessons.length */
    }

    return NextResponse.json({
      success: true,
      items: items.slice(0, 6),
      stats: {
        learnedLessonsCount: totalLessonsCount,
        skillCandidatesCount: skillCandidates.length,
        activeRemindersCount,
        recentLessons: recentLessons.slice(0, 5).map((l) => ({
          id: l.id,
          domain: l.domain,
          taskPattern: l.taskPattern,
          strategy: l.strategy,
          successCount: l.successCount,
          failCount: l.failCount,
          promotedSkill: l.promotedSkill,
        })),
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    initDatabase();
    const body = (await req.json()) as { action?: string; lessonId?: string };

    if (body.action === "promote_skill" && typeof body.lessonId === "string" && body.lessonId.trim()) {
      const result = await promoteLessonToSkill(body.lessonId);
      return NextResponse.json(result, { status: result.success ? 200 : 400 });
    }

    if (body.action === "run_optimizer") {
      const cycle = await runOptimizationCycle();
      return NextResponse.json({
        success: true,
        applied: cycle.applied.length,
        pendingApproval: cycle.pendingUserApproval.length,
        appliedIds: cycle.applied,
      });
    }

    return NextResponse.json(
      { success: false, error: "Unsupported proactive action." },
      { status: 400 }
    );
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
