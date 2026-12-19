// ════════════════════════════════════════════════════════════════════════════════
// src/orchestration/agentTelemetry.ts — Live Agent Activity Bus & Self-Evolution
// Tracks all built-in, custom, and dynamically spawned sub-agents in real time,
// persists custom specialist agents & learned rules in SQLite, and computes
// Creater AI's live Intelligence Growth metrics with ~0 MB idle overhead.
// ════════════════════════════════════════════════════════════════════════════════

import { EventEmitter } from "events";
import { getDB, initDatabase } from "@memory/db.js";
import { generateId } from "@utils/helpers.js";
import { createLogger } from "@utils/logger.js";

const log = createLogger("orchestration/agentTelemetry");

export type LiveAgentStatus = "idle" | "thinking" | "running" | "done" | "failed" | "cancelled";

export interface LiveAgentRecord {
  id: string;
  name: string;
  role: string;
  kind: "builtin" | "custom" | "dynamic";
  model: string;
  status: LiveAgentStatus;
  currentTask: string;
  lastOutput?: string;
  lastError?: string;
  durationMs?: number;
  runCount: number;
  successCount: number;
  updatedAt: string;
}

export interface AgentTimelineEvent {
  id: string;
  agentId: string;
  agentName: string;
  role: string;
  type: "spawned" | "thinking" | "tool_call" | "completed" | "failed" | "cancelled" | "learned";
  message: string;
  timestamp: string;
  durationMs?: number;
}

export interface CustomAgentDefinition {
  id: string;
  name: string;
  role: string;
  systemPrompt: string;
  model: string;
  createdAt: string;
}

export interface LearnedEvolutionRule {
  id: string;
  rule: string;
  feedbackType: "positive" | "correction" | "auto_lesson";
  source: string;
  createdAt: string;
}

export interface IntelligenceGrowthStats {
  level: number;
  xp: number;
  nextLevelXp: number;
  totalRuns: number;
  successRate: number;
  learnedRulesCount: number;
  customAgentsCount: number;
  activeSubAgentsCount: number;
}

// Singleton shared across Next.js / Bun module reloads via globalThis
const BUS_KEY = Symbol.for("creater.agentTelemetry.v1");

interface TelemetryStore {
  emitter: EventEmitter;
  agents: Map<string, LiveAgentRecord>;
  timeline: AgentTimelineEvent[];
  abortControllers: Map<string, AbortController>;
  tablesReady: boolean;
}

function getStore(): TelemetryStore {
  const g = globalThis as typeof globalThis & { [BUS_KEY]?: TelemetryStore };
  if (!g[BUS_KEY]) {
    const agents = new Map<string, LiveAgentRecord>();
    const now = new Date().toISOString();
    const builtins: Array<{ id: string; name: string; role: string; model: string }> = [
      { id: "plannerAgent", name: "Planner Agent", role: "Task Decomposition & Strategy", model: "qwen3:4b" },
      { id: "executionAgent", name: "Execution Agent", role: "Tools, Browser & OS Control", model: "qwen3:4b" },
      { id: "memoryAgent", name: "Memory Agent", role: "sqlite-vec & 3-Tier Recall", model: "qwen3:4b" },
      { id: "reasoningAgent", name: "Reasoning Agent", role: "Deep Analysis & Decisions", model: "qwen3:4b" },
      { id: "verifierAgent", name: "Verifier Agent", role: "Output & Safety Verification", model: "qwen3:4b" },
      { id: "emotionAgent", name: "Emotion Agent", role: "Hinglish & Acoustic Mood AI", model: "qwen3:4b" },
    ];
    for (const b of builtins) {
      agents.set(b.id, {
        ...b,
        kind: "builtin",
        status: "idle",
        currentTask: "Standing by",
        runCount: 0,
        successCount: 0,
        updatedAt: now,
      });
    }

    const emitter = new EventEmitter();
    emitter.setMaxListeners(50);

    g[BUS_KEY] = {
      emitter,
      agents,
      timeline: [],
      abortControllers: new Map(),
      tablesReady: false,
    };
  }
  return g[BUS_KEY]!;
}

function ensureEvolutionTables(): void {
  const store = getStore();
  if (store.tablesReady) return;
  try {
    initDatabase();
    const db = getDB();
    db.exec(`
      CREATE TABLE IF NOT EXISTS custom_agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT 'qwen3:4b',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS evolution_rules (
        id TEXT PRIMARY KEY,
        rule TEXT NOT NULL,
        feedback_type TEXT NOT NULL DEFAULT 'correction',
        source TEXT NOT NULL DEFAULT 'user',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    store.tablesReady = true;
  } catch (err) {
    log.warn("Could not ensure evolution tables", { error: String(err) });
  }
}

export function subscribeAgentEvents(listener: (ev: AgentTimelineEvent) => void): () => void {
  const { emitter } = getStore();
  emitter.on("event", listener);
  return () => emitter.off("event", listener);
}

function pushEvent(ev: Omit<AgentTimelineEvent, "id" | "timestamp">): AgentTimelineEvent {
  const store = getStore();
  const full: AgentTimelineEvent = {
    ...ev,
    id: `ev_${generateId().slice(0, 8)}`,
    timestamp: new Date().toISOString(),
  };
  store.timeline.unshift(full);
  if (store.timeline.length > 100) {
    store.timeline.length = 100;
  }
  store.emitter.emit("event", full);
  return full;
}

export function reportAgentSpawned(params: {
  id: string;
  name: string;
  role: string;
  kind?: "builtin" | "custom" | "dynamic";
  model: string;
  task: string;
}): AbortController {
  const store = getStore();
  const existing = store.agents.get(params.id);
  const controller = new AbortController();
  store.abortControllers.set(params.id, controller);

  store.agents.set(params.id, {
    id: params.id,
    name: params.name,
    role: params.role,
    kind: params.kind ?? existing?.kind ?? "dynamic",
    model: params.model,
    status: "running",
    currentTask: params.task,
    runCount: (existing?.runCount ?? 0) + 1,
    successCount: existing?.successCount ?? 0,
    updatedAt: new Date().toISOString(),
  });

  // Keep dynamic agent history bounded (max 30 dynamic cards)
  const dynamicIds = Array.from(store.agents.values())
    .filter((a) => a.kind === "dynamic" && a.status !== "running")
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    .map((a) => a.id);
  while (dynamicIds.length > 24) {
    const oldest = dynamicIds.shift();
    if (oldest) store.agents.delete(oldest);
  }

  pushEvent({
    agentId: params.id,
    agentName: params.name,
    role: params.role,
    type: "spawned",
    message: `Started: ${params.task.slice(0, 120)}`,
  });

  return controller;
}

export function reportAgentFinished(params: {
  id: string;
  ok: boolean;
  output?: string;
  error?: string;
  durationMs: number;
}): void {
  const store = getStore();
  store.abortControllers.delete(params.id);
  const existing = store.agents.get(params.id);
  if (!existing) return;

  const nextStatus: LiveAgentStatus =
    existing.status === "cancelled" ? "cancelled" : params.ok ? "done" : "failed";

  store.agents.set(params.id, {
    ...existing,
    status: nextStatus,
    lastOutput: params.output?.slice(0, 300),
    lastError: params.error?.slice(0, 200),
    durationMs: params.durationMs,
    successCount: existing.successCount + (params.ok ? 1 : 0),
    updatedAt: new Date().toISOString(),
  });

  pushEvent({
    agentId: existing.id,
    agentName: existing.name,
    role: existing.role,
    type: params.ok ? "completed" : "failed",
    message: params.ok
      ? `Completed in ${params.durationMs}ms`
      : `Failed: ${params.error ?? "Unknown error"}`,
    durationMs: params.durationMs,
  });
}

export function cancelLiveAgent(agentId: string): boolean {
  const store = getStore();
  const controller = store.abortControllers.get(agentId);
  const existing = store.agents.get(agentId);
  if (controller) {
    controller.abort();
    store.abortControllers.delete(agentId);
  }
  if (existing && (existing.status === "running" || existing.status === "thinking")) {
    store.agents.set(agentId, {
      ...existing,
      status: "cancelled",
      updatedAt: new Date().toISOString(),
    });
    pushEvent({
      agentId: existing.id,
      agentName: existing.name,
      role: existing.role,
      type: "cancelled",
      message: "Cancelled by user from Agents Hub",
    });
    return true;
  }
  return false;
}

// ─── Custom Specialist Agents (Persisted in SQLite) ──────────────────────────────

export function createCustomAgent(input: {
  name: string;
  role: string;
  systemPrompt: string;
  model?: string;
}): CustomAgentDefinition {
  ensureEvolutionTables();
  const def: CustomAgentDefinition = {
    id: `custom_${generateId().slice(0, 8)}`,
    name: input.name.trim(),
    role: input.role.trim(),
    systemPrompt: input.systemPrompt.trim(),
    model: input.model?.trim() || "qwen3:4b",
    createdAt: new Date().toISOString(),
  };

  try {
    const db = getDB();
    db.prepare(
      "INSERT INTO custom_agents (id, name, role, system_prompt, model, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(def.id, def.name, def.role, def.systemPrompt, def.model, def.createdAt);
  } catch (err) {
    log.warn("Failed saving custom agent to SQLite", { error: String(err) });
  }

  const store = getStore();
  store.agents.set(def.id, {
    id: def.id,
    name: def.name,
    role: def.role,
    kind: "custom",
    model: def.model,
    status: "idle",
    currentTask: "Custom specialist ready",
    runCount: 0,
    successCount: 0,
    updatedAt: def.createdAt,
  });

  pushEvent({
    agentId: def.id,
    agentName: def.name,
    role: def.role,
    type: "learned",
    message: `New permanent specialist agent created (${def.model})`,
  });

  return def;
}

export function listCustomAgents(): CustomAgentDefinition[] {
  ensureEvolutionTables();
  try {
    const db = getDB();
    const rows = db
      .prepare("SELECT id, name, role, system_prompt, model, created_at FROM custom_agents ORDER BY created_at DESC")
      .all() as Array<{
      id: string;
      name: string;
      role: string;
      system_prompt: string;
      model: string;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      role: r.role,
      systemPrompt: r.system_prompt,
      model: r.model,
      createdAt: r.created_at,
    }));
  } catch {
    return [];
  }
}

export function updateCustomAgent(
  id: string,
  patch: { name?: string; role?: string; systemPrompt?: string; model?: string }
): CustomAgentDefinition | null {
  ensureEvolutionTables();
  const existing = listCustomAgents().find((a) => a.id === id);
  if (!existing) return null;
  const updated: CustomAgentDefinition = {
    ...existing,
    name: patch.name?.trim() || existing.name,
    role: patch.role?.trim() || existing.role,
    systemPrompt: patch.systemPrompt?.trim() || existing.systemPrompt,
    model: patch.model?.trim() || existing.model,
  };
  try {
    const db = getDB();
    db.prepare(
      "UPDATE custom_agents SET name = ?, role = ?, system_prompt = ?, model = ? WHERE id = ?"
    ).run(updated.name, updated.role, updated.systemPrompt, updated.model, updated.id);
  } catch (err) {
    log.warn("Failed updating custom agent", { error: String(err) });
  }
  const store = getStore();
  const live = store.agents.get(updated.id);
  store.agents.set(updated.id, {
    id: updated.id,
    name: updated.name,
    role: updated.role,
    kind: "custom",
    model: updated.model,
    status: live?.status ?? "idle",
    currentTask: live?.currentTask ?? "Custom specialist ready",
    runCount: live?.runCount ?? 0,
    successCount: live?.successCount ?? 0,
    updatedAt: new Date().toISOString(),
  });
  pushEvent({
    agentId: updated.id,
    agentName: updated.name,
    role: updated.role,
    type: "learned",
    message: `Updated specialist agent (${updated.model})`,
  });
  return updated;
}

export function deleteCustomAgent(id: string): boolean {
  ensureEvolutionTables();
  const store = getStore();
  store.agents.delete(id);
  try {
    const db = getDB();
    const res = db.prepare("DELETE FROM custom_agents WHERE id = ?").run(id) as { changes?: number };
    return (res?.changes ?? 0) > 0;
  } catch {
    return false;
  }
}

export function findCustomAgentByMention(rawInput: string): {
  agent: CustomAgentDefinition;
  task: string;
} | null {
  const trimmed = rawInput.trim();
  if (!trimmed.startsWith("@")) return null;
  const agents = listCustomAgents();
  if (agents.length === 0) return null;
  // Sort longest name first so multi-word names match before prefixes
  const sorted = [...agents].sort((a, b) => b.name.length - a.name.length);
  for (const agent of sorted) {
    const escaped = agent.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const slug = agent.name.toLowerCase().replace(/\s+/g, "").replace(/[^a-z0-9_-]/g, "");
    const re = new RegExp(`^@(?:${escaped}|${slug})(?:\\s+([\\s\\S]+))?$`, "i");
    const m = trimmed.match(re);
    if (m) {
      return {
        agent,
        task: (m[1] ?? "").trim() || "Introduce yourself and tell me how you can help.",
      };
    }
  }
  return null;
}

export function deleteEvolutionRule(id: string): boolean {
  ensureEvolutionTables();
  try {
    const db = getDB();
    const res = db.prepare("DELETE FROM evolution_rules WHERE id = ?").run(id) as { changes?: number };
    if ((res?.changes ?? 0) > 0) {
      pushEvent({
        agentId: "evolutionEngine",
        agentName: "Self-Evolution Engine",
        role: "Intelligence Growth",
        type: "learned",
        message: `Removed learned rule (${id})`,
      });
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function buildEvolutionRulesPromptBlock(limit = 12): string {
  const rules = listEvolutionRules(limit);
  if (rules.length === 0) return "";
  const lines = rules.map((r, i) => `${i + 1}. ${r.rule}`);
  return `USER-TAUGHT SELF-EVOLUTION RULES (always follow these preferences strictly):\n${lines.join("\n")}`;
}

// ─── Self-Evolving Rules & Feedback ("Teach Creater") ────────────────────────────

export function addEvolutionRule(
  rule: string,
  feedbackType: "positive" | "correction" | "auto_lesson" = "correction",
  source = "user"
): LearnedEvolutionRule {
  ensureEvolutionTables();
  const entry: LearnedEvolutionRule = {
    id: `rule_${generateId().slice(0, 8)}`,
    rule: rule.trim(),
    feedbackType,
    source,
    createdAt: new Date().toISOString(),
  };

  try {
    const db = getDB();
    db.prepare(
      "INSERT INTO evolution_rules (id, rule, feedback_type, source, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run(entry.id, entry.rule, entry.feedbackType, entry.source, entry.createdAt);
  } catch (err) {
    log.warn("Failed saving evolution rule", { error: String(err) });
  }

  pushEvent({
    agentId: "evolutionEngine",
    agentName: "Self-Evolution Engine",
    role: "Intelligence Growth",
    type: "learned",
    message: `Learned new rule (${feedbackType}): "${entry.rule.slice(0, 100)}"`,
  });

  return entry;
}

export function listEvolutionRules(limit = 30): LearnedEvolutionRule[] {
  ensureEvolutionTables();
  try {
    const db = getDB();
    const rows = db
      .prepare("SELECT id, rule, feedback_type, source, created_at FROM evolution_rules ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<{
      id: string;
      rule: string;
      feedback_type: "positive" | "correction" | "auto_lesson";
      source: string;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      rule: r.rule,
      feedbackType: r.feedback_type,
      source: r.source,
      createdAt: r.created_at,
    }));
  } catch {
    return [];
  }
}

// ─── Unified Hub Snapshot & Intelligence Growth Score ────────────────────────────

export function getAgentsHubSnapshot(): {
  agents: LiveAgentRecord[];
  customAgents: CustomAgentDefinition[];
  timeline: AgentTimelineEvent[];
  rules: LearnedEvolutionRule[];
  intelligence: IntelligenceGrowthStats;
} {
  ensureEvolutionTables();
  const store = getStore();
  const customAgents = listCustomAgents();

  // Sync persisted custom agents into live map
  for (const ca of customAgents) {
    if (!store.agents.has(ca.id)) {
      store.agents.set(ca.id, {
        id: ca.id,
        name: ca.name,
        role: ca.role,
        kind: "custom",
        model: ca.model,
        status: "idle",
        currentTask: "Custom specialist ready",
        runCount: 0,
        successCount: 0,
        updatedAt: ca.createdAt,
      });
    }
  }

  const agents = Array.from(store.agents.values()).sort((a, b) => {
    // Running agents first, then builtin, then custom, then dynamic
    if (a.status === "running" && b.status !== "running") return -1;
    if (b.status === "running" && a.status !== "running") return 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  const rules = listEvolutionRules(30);
  const totalRuns = agents.reduce((acc, a) => acc + a.runCount, 0);
  const totalSuccess = agents.reduce((acc, a) => acc + a.successCount, 0);
  const successRate = totalRuns > 0 ? Math.round((totalSuccess / totalRuns) * 100) : 100;
  const activeSubAgentsCount = agents.filter((a) => a.status === "running" || a.status === "thinking").length;

  // Intelligence XP formula: rewards completed runs, learned rules, and custom specialist agents
  const xp = totalSuccess * 15 + rules.length * 40 + customAgents.length * 60 + 50;
  const level = Math.floor(xp / 200) + 1;
  const nextLevelXp = level * 200;

  return {
    agents,
    customAgents,
    timeline: store.timeline.slice(0, 40),
    rules,
    intelligence: {
      level,
      xp,
      nextLevelXp,
      totalRuns,
      successRate,
      learnedRulesCount: rules.length,
      customAgentsCount: customAgents.length,
      activeSubAgentsCount,
    },
  };
}
