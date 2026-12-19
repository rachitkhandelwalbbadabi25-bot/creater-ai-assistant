// ════════════════════════════════════════════════════════════════════════════════
// src/conversation/taskContextStore.ts — Session-Isolated Task & Target Continuity
// Tracks active target identity, completed/pending/failed actions, and recent
// execution plans per (channel:sessionId) without leaking across sessions.
// ════════════════════════════════════════════════════════════════════════════════

import * as path from "path";
import { createLogger } from "@utils/logger.js";
import type { PlannedAction, SharedTargetContext, UniversalExecutionPlan } from "../orchestration/universalPlan.js";

const log = createLogger("conversation/taskContextStore");

export interface RecentFileEntry {
  path: string;
  directory: string;
  summary?: string;
}

export interface RecentOptionEntry {
  index: number;
  title: string;
  url: string;
  snippet?: string;
}

export interface SessionTaskContext {
  sessionKey: string;
  activeTarget?: SharedTargetContext;
  recentFiles: RecentFileEntry[];
  recentOptions?: RecentOptionEntry[];
  lastSearchQuery?: string;
  lastPlan?: UniversalExecutionPlan;
  completedActions: PlannedAction[];
  pendingActions: PlannedAction[];
  failedActions: PlannedAction[];
  updatedAt: number;
}

const CONTEXT_TTL_MS = 30 * 60 * 1000;
const globalForStore = globalThis as unknown as {
  __createrTaskContextStore?: Map<string, SessionTaskContext>;
};
const store =
  globalForStore.__createrTaskContextStore ??
  (globalForStore.__createrTaskContextStore = new Map<string, SessionTaskContext>());

export function buildSessionKey(channel: string = "tui", sessionId?: string): string {
  return sessionId ? `${channel}:${sessionId}` : channel;
}

export function getTaskContext(channel: string = "tui", sessionId?: string): SessionTaskContext | undefined {
  const key = buildSessionKey(channel, sessionId);
  const entry = store.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.updatedAt > CONTEXT_TTL_MS) {
    store.delete(key);
    return undefined;
  }
  return entry;
}

export function setActiveTarget(
  channel: string = "tui",
  target: SharedTargetContext,
  sessionId?: string
): SessionTaskContext {
  const key = buildSessionKey(channel, sessionId);
  const existing = getTaskContext(channel, sessionId) ?? {
    sessionKey: key,
    recentFiles: [],
    completedActions: [],
    pendingActions: [],
    failedActions: [],
    updatedAt: Date.now(),
  };
  const derivedDir =
    target.directory ||
    (target.filePath ? path.dirname(target.filePath) : undefined) ||
    existing.activeTarget?.directory;
  const updated: SessionTaskContext = {
    ...existing,
    activeTarget: {
      ...existing.activeTarget,
      ...target,
      ...(derivedDir ? { directory: derivedDir } : {}),
    },
    updatedAt: Date.now(),
  };
  store.set(key, updated);
  log.info("Updated active target context", { sessionKey: key, targetType: target.targetType, title: target.title });
  return updated;
}

export function setRecentOptions(
  channel: string = "tui",
  query: string,
  options: Array<{ title: string; url: string; snippet?: string }>,
  sessionId?: string
): SessionTaskContext {
  const key = buildSessionKey(channel, sessionId);
  const existing = getTaskContext(channel, sessionId) ?? {
    sessionKey: key,
    recentFiles: [],
    completedActions: [],
    pendingActions: [],
    failedActions: [],
    updatedAt: Date.now(),
  };
  const indexed: RecentOptionEntry[] = options.slice(0, 10).map((item, idx) => ({
    index: idx + 1,
    title: item.title,
    url: item.url,
    snippet: item.snippet,
  }));
  const updated: SessionTaskContext = {
    ...existing,
    lastSearchQuery: query,
    recentOptions: indexed,
    updatedAt: Date.now(),
  };
  store.set(key, updated);
  log.info("Saved recent numbered options in task context", {
    sessionKey: key,
    query,
    count: indexed.length,
  });
  return updated;
}

export function recordPlanExecution(
  channel: string = "tui",
  plan: UniversalExecutionPlan,
  sessionId?: string
): SessionTaskContext {
  const key = buildSessionKey(channel, sessionId);
  const existing = getTaskContext(channel, sessionId);
  const recentFiles: RecentFileEntry[] = [...(existing?.recentFiles ?? [])];

  const completedActions = plan.actions.filter((a) => a.status === "completed");
  for (const action of completedActions) {
    if (
      action.type === "fs.write_document" ||
      action.type === "fs.write_file" ||
      action.type === "fs.read_file"
    ) {
      const resObj = action.result && typeof action.result === "object" ? (action.result as Record<string, unknown>) : undefined;
      const rawFilePath =
        (typeof resObj?.filePath === "string" && resObj.filePath.trim()) ||
        (typeof resObj?.path === "string" && resObj.path.trim()) ||
        (typeof action.params.path === "string" && action.params.path.trim()) ||
        (typeof action.params.fileName === "string" && action.params.fileName.trim()) ||
        (typeof action.target === "string" && action.target.trim()) ||
        "";
      if (!rawFilePath) continue;

      const normalizedPath = path.resolve(rawFilePath);
      const directory = path.dirname(normalizedPath);
      const rawSummary =
        (typeof resObj?.content === "string" && resObj.content.trim()) ||
        (typeof action.params.content === "string" && action.params.content.trim()) ||
        (typeof action.evidence?.observed === "string" && action.evidence.observed.trim()) ||
        undefined;
      const summary = rawSummary ? rawSummary.slice(0, 300) : undefined;

      const existingIdx = recentFiles.findIndex((f) => path.resolve(f.path).toLowerCase() === normalizedPath.toLowerCase());
      if (existingIdx >= 0) {
        recentFiles.splice(existingIdx, 1);
      }
      recentFiles.push({
        path: normalizedPath,
        directory,
        ...(summary ? { summary } : {}),
      });
    }
  }

  const boundedRecentFiles = recentFiles.slice(-10);
  const lastRecent = boundedRecentFiles[boundedRecentFiles.length - 1];
  const resolvedDir =
    plan.sharedContext.directory ||
    (plan.sharedContext.filePath ? path.dirname(plan.sharedContext.filePath) : undefined) ||
    (typeof plan.sharedContext.metadata?.directory === "string" ? plan.sharedContext.metadata.directory : undefined) ||
    lastRecent?.directory ||
    existing?.activeTarget?.directory;

  const activeTarget: SharedTargetContext = {
    ...plan.sharedContext,
    ...(resolvedDir ? { directory: resolvedDir } : {}),
  };

  const updated: SessionTaskContext = {
    sessionKey: key,
    activeTarget,
    recentFiles: boundedRecentFiles,
    lastPlan: plan,
    completedActions,
    pendingActions: plan.actions.filter((a) => a.status === "pending" || a.status === "awaiting_approval"),
    failedActions: plan.actions.filter((a) => a.status === "failed" || a.status === "verification_failed"),
    updatedAt: Date.now(),
  };
  store.set(key, updated);
  return updated;
}

export function clearTaskContext(channel: string = "tui", sessionId?: string): void {
  const key = buildSessionKey(channel, sessionId);
  store.delete(key);
}
