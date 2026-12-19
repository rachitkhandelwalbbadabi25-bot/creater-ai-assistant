// ════════════════════════════════════════════════════════════════════════════════
// src/proactive/battlePlanRadar.ts — Proactive "Battle Plan" Radar (#44)
// Scans local git status, active goals, recent chat threads, and RAM health
// to propose the Top 3 "Next Best Actions" with 1-click Chat/Workspace launch!
// ════════════════════════════════════════════════════════════════════════════════

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { listGoalRuns } from "../orchestration/goalRunner.js";
import { listChatThreads } from "@memory/chatThreads.js";
import { getRamSnapshot } from "../runtime/ramGuard.js";

const execFileAsync = promisify(execFile);

export interface BattlePlanAction {
  id: string;
  priority: "high" | "medium" | "low";
  title: string;
  reason: string;
  chatPrompt: string;
  category: "git" | "goal" | "system" | "chat";
}

export interface BattlePlanSnapshot {
  generatedAt: string;
  gitDirtyCount: number;
  activeGoalsCount: number;
  ramStatus: string;
  actions: BattlePlanAction[];
  summary: string;
}

async function getGitDirtyFilesCount(): Promise<number> {
  try {
    const { stdout } = await execFileAsync("git", ["status", "--porcelain"], {
      cwd: process.cwd(),
      timeout: 3000,
    });
    return stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean).length;
  } catch {
    return 0;
  }
}

export async function generateBattlePlanRadar(): Promise<BattlePlanSnapshot> {
  const [gitDirtyCount, goals, threads] = await Promise.all([
    getGitDirtyFilesCount(),
    Promise.resolve(listGoalRuns(10)),
    Promise.resolve(listChatThreads(undefined, 5)),
  ]);
  const ram = getRamSnapshot();
  const actions: BattlePlanAction[] = [];

  const activeGoals = goals.filter((g) => g.status === "planned" || g.status === "running" || g.status === "failed");
  if (activeGoals.length > 0) {
    const topGoal = activeGoals[0];
    actions.push({
      id: `bp_goal_${topGoal.id}`,
      priority: "high",
      title: `Continue Goal: ${topGoal.goal.slice(0, 52)}`,
      reason: `Status: ${topGoal.status} (${topGoal.steps.length} checkpointed steps)`,
      chatPrompt: `/goal ${topGoal.goal}`,
      category: "goal",
    });
  }

  if (gitDirtyCount > 0) {
    actions.push({
      id: "bp_git_dirty",
      priority: gitDirtyCount >= 5 ? "high" : "medium",
      title: `Review ${gitDirtyCount} uncommitted Git changes`,
      reason: "Workspace mein uncommitted files hain — review ya commit karne ka best time hai.",
      chatPrompt: "Summarize my current git status and suggest a clean commit message",
      category: "git",
    });
  }

  if (ram.status !== "healthy") {
    actions.push({
      id: "bp_ram_boost",
      priority: "high",
      title: `Free Up Laptop RAM (${ram.freeMb} MB free)`,
      reason: `RAM ${ram.usedPercent}% used hai — /boost chala ke idle Ollama models unload kar lo.`,
      chatPrompt: "/boost",
      category: "system",
    });
  }

  if (actions.length < 3 && threads.length > 0 && threads[0].title !== "New Chat") {
    actions.push({
      id: `bp_thread_${threads[0].id}`,
      priority: "medium",
      title: `Resume: ${threads[0].title}`,
      reason: `Last active thread (${threads[0].messageCount} messages)`,
      chatPrompt: `Continue our discussion on: ${threads[0].title}`,
      category: "chat",
    });
  }

  if (actions.length < 3) {
    actions.push({
      id: "bp_dream",
      priority: "low",
      title: "Run Dream Mode Brain Consolidation",
      reason: "Memory sweep + Evolution XP upgrade kar lo (<1s).",
      chatPrompt: "/dream",
      category: "system",
    });
  }

  const top3 = actions.slice(0, 3);
  const summary = [
    `🧭 **Proactive Battle Plan Radar (Top ${top3.length} Next Actions):**`,
    ...top3.map((a, i) => `${i + 1}. **[${a.priority.toUpperCase()}] ${a.title}** — ${a.reason}`),
  ].join("\n");

  return {
    generatedAt: new Date().toISOString(),
    gitDirtyCount,
    activeGoalsCount: activeGoals.length,
    ramStatus: ram.status,
    actions: top3,
    summary,
  };
}
