// ════════════════════════════════════════════════════════════════════════════════
// src/orchestration/goalRunner.ts
// Combines:
//   - #16 Auto-Pilot Goal Mode (/goal) — multi-step background worker + alerts
//   - #34 Agent Time-Travel & Checkpoints — SQLite step snapshots & replay/fork
//   - #71 Interactive "Deploy Team" Planner — editable task breakdown -> parallel squad
// ════════════════════════════════════════════════════════════════════════════════

import { getDB, initDatabase } from "@memory/db.js";
import { reportAgentSpawned, reportAgentFinished } from "./agentTelemetry.js";
import { splitCompoundTasks, inferSpecialistRole, runParallelSwarm } from "./dynamicSwarm.js";
import { generateWithAutoEscalation } from "@llm/cascadeAndFactGuard.js";
import { sendNtfyAlert } from "../proactive/ntfyClient.js";

export interface GoalStepCheckpoint {
  stepIndex: number;
  title: string;
  role: string;
  status: "pending" | "running" | "done" | "failed";
  output?: string;
  error?: string;
  durationMs?: number;
  updatedAt: string;
}

export interface GoalRunRecord {
  id: string;
  goal: string;
  status: "planned" | "running" | "done" | "failed" | "cancelled";
  steps: GoalStepCheckpoint[];
  finalSummary?: string;
  notifyOnComplete: boolean;
  createdAt: string;
  updatedAt: string;
}

let goalTablesReady = false;
function ensureGoalTables(): void {
  if (goalTablesReady) return;
  try {
    initDatabase();
    const db = getDB();
    db.exec(`
      CREATE TABLE IF NOT EXISTS goal_runs (
        id TEXT PRIMARY KEY,
        goal TEXT NOT NULL,
        status TEXT NOT NULL,
        steps_json TEXT NOT NULL,
        final_summary TEXT,
        notify_on_complete INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    goalTablesReady = true;
  } catch {
    // ignore
  }
}

function saveGoalRecord(rec: GoalRunRecord): void {
  ensureGoalTables();
  const db = getDB();
  db.prepare(
    `INSERT INTO goal_runs (id, goal, status, steps_json, final_summary, notify_on_complete, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       status = excluded.status,
       steps_json = excluded.steps_json,
       final_summary = excluded.final_summary,
       updated_at = excluded.updated_at`
  ).run(
    rec.id,
    rec.goal,
    rec.status,
    JSON.stringify(rec.steps),
    rec.finalSummary ?? null,
    rec.notifyOnComplete ? 1 : 0,
    rec.createdAt,
    rec.updatedAt
  );
}

export function listGoalRuns(limit = 20): GoalRunRecord[] {
  ensureGoalTables();
  try {
    const db = getDB();
    const rows = db
      .prepare("SELECT * FROM goal_runs ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      goal: String(r.goal),
      status: String(r.status) as GoalRunRecord["status"],
      steps: safeParseSteps(String(r.steps_json ?? "[]")),
      finalSummary: r.final_summary ? String(r.final_summary) : undefined,
      notifyOnComplete: Number(r.notify_on_complete) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  } catch {
    return [];
  }
}

export function getGoalRun(id: string): GoalRunRecord | null {
  return listGoalRuns(100).find((g) => g.id === id) ?? null;
}

/**
 * #71 Interactive "Deploy Team" Planner:
 * Breaks a big user goal into an editable list of specialist steps before running.
 */
export function planTeamGoal(goal: string, notifyOnComplete = true): GoalRunRecord {
  const now = new Date().toISOString();
  const parts = splitCompoundTasks(goal);
  const rawSteps =
    parts.length > 1
      ? parts
      : [
          `Analyze requirements & key facts for: ${goal}`,
          `Build concrete solution / implementation plan for: ${goal}`,
          `Verify edge cases & produce crisp Hinglish summary for: ${goal}`,
        ];

  const steps: GoalStepCheckpoint[] = rawSteps.map((title, idx) => ({
    stepIndex: idx,
    title,
    role: inferSpecialistRole(title).role,
    status: "pending",
    updatedAt: now,
  }));

  const rec: GoalRunRecord = {
    id: `goal_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    goal: goal.trim(),
    status: "planned",
    steps,
    notifyOnComplete,
    createdAt: now,
    updatedAt: now,
  };
  saveGoalRecord(rec);
  return rec;
}

/**
 * #16 Auto-Pilot Goal Runner + #34 Checkpointed Execution:
 * Executes a planned goal step-by-step (checkpointing every step in SQLite)
 * or deploys all steps via parallel RAM-guarded swarm (#71).
 */
export async function executeGoalRun(
  goalId: string,
  opts?: {
    startFromStep?: number;
    overrideStepTitle?: string;
    parallelTeam?: boolean;
    executor?: (step: GoalStepCheckpoint, priorContext: string) => Promise<string>;
  }
): Promise<GoalRunRecord> {
  const rec = getGoalRun(goalId);
  if (!rec) throw new Error(`Goal run not found: ${goalId}`);

  const startFrom = Math.max(0, opts?.startFromStep ?? 0);
  if (opts?.overrideStepTitle && rec.steps[startFrom]) {
    rec.steps[startFrom].title = opts.overrideStepTitle.trim();
  }

  // Reset steps from startFrom onward (Time-Travel Fork!)
  for (let i = startFrom; i < rec.steps.length; i++) {
    rec.steps[i].status = "pending";
    rec.steps[i].output = undefined;
    rec.steps[i].error = undefined;
  }

  rec.status = "running";
  rec.updatedAt = new Date().toISOString();
  saveGoalRecord(rec);

  const agentId = `goal_${rec.id}`;
  const runStarted = Date.now();
  reportAgentSpawned({
    id: agentId,
    name: opts?.parallelTeam ? "Deploy Team Squad" : "Auto-Pilot Goal",
    role: "Goal Orchestrator",
    kind: "dynamic",
    model: "qwen3:4b",
    task: rec.goal,
  });

  try {
    if (opts?.parallelTeam && startFrom === 0 && !opts.executor) {
      const swarmRes = await runParallelSwarm(
        rec.steps.map((s) => ({
          name: `Step ${s.stepIndex + 1} (${s.role})`,
          role: s.role,
          task: s.title,
        })),
        { maxConcurrency: 2 }
      );
      swarmRes.results.forEach((r, idx) => {
        const st = rec.steps[idx];
        if (st) {
          st.status = r.ok ? "done" : "failed";
          st.output = r.output;
          st.error = r.error;
          st.durationMs = r.durationMs;
          st.updatedAt = new Date().toISOString();
        }
      });
      rec.finalSummary = swarmRes.mergedSummary;
      rec.status = swarmRes.failed === 0 ? "done" : "failed";
    } else {
      let priorContext = rec.steps
        .slice(0, startFrom)
        .map((s) => `[Step ${s.stepIndex + 1} - ${s.title}]: ${s.output ?? ""}`)
        .join("\n");

      for (let i = startFrom; i < rec.steps.length; i++) {
        const step = rec.steps[i];
        step.status = "running";
        step.updatedAt = new Date().toISOString();
        saveGoalRecord(rec);

        const stepStart = Date.now();
        try {
          let out: string;
          if (opts?.executor) {
            out = await opts.executor(step, priorContext);
          } else {
            const gen = await generateWithAutoEscalation({
              userPrompt: step.title,
              messages: [
                {
                  role: "system",
                  content: `You are ${step.role} working on step ${i + 1}/${rec.steps.length} of goal: "${rec.goal}". Reply concisely in Hinglish.`,
                },
                ...(priorContext
                  ? [{ role: "system" as const, content: `Previous step outputs:\n${priorContext.slice(-2000)}` }]
                  : []),
                { role: "user", content: step.title },
              ],
            });
            out = gen.text;
          }
          step.status = "done";
          step.output = out;
          step.durationMs = Date.now() - stepStart;
          step.updatedAt = new Date().toISOString();
          priorContext += `\n[Step ${i + 1} - ${step.title}]: ${out}`;
          saveGoalRecord(rec);
        } catch (err) {
          step.status = "failed";
          step.error = err instanceof Error ? err.message : String(err);
          step.durationMs = Date.now() - stepStart;
          step.updatedAt = new Date().toISOString();
          rec.status = "failed";
          saveGoalRecord(rec);
          throw err;
        }
      }

      rec.status = "done";
      rec.finalSummary = rec.steps
        .map((s) => `### Step ${s.stepIndex + 1}: ${s.title}\n${s.output ?? ""}`)
        .join("\n\n");
    }

    rec.updatedAt = new Date().toISOString();
    saveGoalRecord(rec);

    reportAgentFinished({
      id: agentId,
      ok: rec.status === "done",
      output: rec.finalSummary,
      durationMs: Date.now() - runStarted,
    });

    if (rec.notifyOnComplete) {
      sendNtfyAlert({
        title: `Creater Goal ${rec.status === "done" ? "Done ✅" : "Update"}`,
        message: `${rec.goal.slice(0, 120)}`,
        tags: ["white_check_mark"],
      }).catch(() => {});
    }

    return rec;
  } catch (err) {
    reportAgentFinished({
      id: agentId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - runStarted,
    });
    return rec;
  }
}

/**
 * #34 Time-Travel Fork: Replay an existing goal from any checkpoint step index
 * with an optional edited instruction!
 */
export async function replayGoalFromStep(
  goalId: string,
  stepIndex: number,
  editedInstruction?: string,
  executor?: (step: GoalStepCheckpoint, priorContext: string) => Promise<string>
): Promise<GoalRunRecord> {
  return executeGoalRun(goalId, {
    startFromStep: stepIndex,
    overrideStepTitle: editedInstruction,
    executor,
  });
}

function safeParseSteps(raw: string): GoalStepCheckpoint[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
