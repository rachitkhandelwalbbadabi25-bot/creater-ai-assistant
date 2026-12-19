"use client";

import React, { useEffect, useState } from "react";

interface LiveAgent {
  id: string;
  name: string;
  role: string;
  kind: "builtin" | "custom" | "dynamic";
  model: string;
  status: "idle" | "thinking" | "running" | "done" | "failed" | "cancelled";
  currentTask: string;
  lastOutput?: string;
  lastError?: string;
  durationMs?: number;
  runCount: number;
  successCount: number;
  updatedAt: string;
}

interface CustomAgentDef {
  id: string;
  name: string;
  role: string;
  systemPrompt: string;
  model: string;
  createdAt: string;
}

interface TimelineEvent {
  id: string;
  agentName: string;
  role: string;
  type: string;
  message: string;
  timestamp: string;
}

interface LearnedRule {
  id: string;
  rule: string;
  feedbackType: string;
  createdAt: string;
}

interface HubSnapshot {
  agents: LiveAgent[];
  customAgents?: CustomAgentDef[];
  timeline: TimelineEvent[];
  rules: LearnedRule[];
  intelligence: {
    level: number;
    xp: number;
    nextLevelXp: number;
    totalRuns: number;
    successRate: number;
    learnedRulesCount: number;
    customAgentsCount: number;
    activeSubAgentsCount: number;
  };
}

interface GoalCheckpoint {
  stepIndex: number;
  title: string;
  role: string | { name?: string; role?: string; systemPrompt?: string };
  status: "pending" | "running" | "done" | "failed";
  output?: string;
  durationMs?: number;
}

interface GoalRecord {
  id: string;
  goal: string;
  status: string;
  steps: GoalCheckpoint[];
  updatedAt: string;
}

function formatRoleLabel(role: unknown): string {
  if (typeof role === "string") return role;
  if (role && typeof role === "object") {
    const r = role as { role?: unknown; name?: unknown };
    if (typeof r.role === "string" && r.role.trim()) return r.role;
    if (typeof r.name === "string" && r.name.trim()) return r.name;
  }
  return "Worker";
}

export default function AgentsHub({
  onUseInChat,
}: {
  onUseInChat?: (prompt: string) => void;
}) {
  const [hub, setHub] = useState<HubSnapshot | null>(null);
  const [goals, setGoals] = useState<GoalRecord[]>([]);
  const [connected, setConnected] = useState(false);

  // #71 Interactive Deploy Team Planner
  const [newGoalInput, setNewGoalInput] = useState("");
  const [evolveFeedback, setEvolveFeedback] = useState<Record<string, string>>({});

  // Create / Edit custom specialist agent form
  const [editingId, setEditingId] = useState<string | null>(null);
  const [agentName, setAgentName] = useState("");
  const [agentRole, setAgentRole] = useState("");
  const [agentModel, setAgentModel] = useState("qwen3:4b");
  const [agentPrompt, setAgentPrompt] = useState("");

  // Teach Creater (Self-Evolving Rule)
  const [ruleText, setRuleText] = useState("");
  const [busyMsg, setBusyMsg] = useState<string | null>(null);

  useEffect(() => {
    const es = new EventSource("/api/agents/live");
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.addEventListener("snapshot", (ev) => {
      try {
        setHub(JSON.parse((ev as MessageEvent).data));
      } catch {
        // ignore parse glitch
      }
    });

    // SSE already pushes initial /api/agents snapshot immediately — only fetch goals once
    fetch("/api/goals", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (j.success && Array.isArray(j.data?.goals)) setGoals(j.data.goals);
      })
      .catch(() => {});

    return () => es.close();
  }, []);

  async function postGoalAction(payload: Record<string, unknown>, label: string) {
    setBusyMsg(label);
    try {
      await fetch("/api/goals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const [gRes, aRes] = await Promise.all([
        fetch("/api/goals", { cache: "no-store" }),
        fetch("/api/agents", { cache: "no-store" }),
      ]);
      const gJson = await gRes.json();
      const aJson = await aRes.json();
      if (gJson.success && Array.isArray(gJson.data?.goals)) setGoals(gJson.data.goals);
      if (aJson.success) setHub(aJson.data);
    } finally {
      setBusyMsg(null);
    }
  }

  async function postAction(payload: Record<string, unknown>, label: string) {
    setBusyMsg(label);
    try {
      await fetch("/api/agents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const res = await fetch("/api/agents", { cache: "no-store" });
      const json = await res.json();
      if (json.success) setHub(json.data);
    } finally {
      setBusyMsg(null);
    }
  }

  function startEditAgent(agentId: string) {
    const def = hub?.customAgents?.find((c) => c.id === agentId);
    const live = hub?.agents.find((a) => a.id === agentId);
    setEditingId(agentId);
    setAgentName(def?.name ?? live?.name ?? "");
    setAgentRole(def?.role ?? live?.role ?? "");
    setAgentModel(def?.model ?? live?.model ?? "qwen3:4b");
    setAgentPrompt(def?.systemPrompt ?? "");
  }

  function cancelEdit() {
    setEditingId(null);
    setAgentName("");
    setAgentRole("");
    setAgentModel("qwen3:4b");
    setAgentPrompt("");
  }

  const badgeClass = (status: LiveAgent["status"]) => {
    if (status === "running" || status === "thinking")
      return "bg-emerald-500/20 text-emerald-300 border-emerald-500/40 animate-pulse";
    if (status === "done") return "bg-cyan-500/20 text-cyan-300 border-cyan-500/40";
    if (status === "failed") return "bg-red-500/20 text-red-300 border-red-500/40";
    return "bg-zinc-800 text-zinc-400 border-zinc-700";
  };

  const xpPercent = hub
    ? Math.min(100, Math.round(((hub.intelligence.xp % 200) / 200) * 100))
    : 0;

  return (
    <div className="min-h-full bg-zinc-950 text-zinc-100 p-6">
      <div className="max-w-6xl mx-auto space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-zinc-800 pb-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
              <span className="text-cyan-400">🤖 Live Agents &amp; Self-Evolution</span>
            </h1>
            <p className="text-sm text-zinc-400 mt-1">
              Har Chat task yahan <strong>live</strong> dikhega — apne Custom Agents aur Rules yahan manage karo, aur seedha <strong>Chat</strong> mein <code>@AgentName</code> se use karo.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span
              className={`px-3 py-1 rounded-full text-xs border ${
                connected
                  ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
                  : "bg-zinc-900 border-zinc-700 text-zinc-400"
              }`}
            >
              {connected ? "● Live Connected" : "○ Reconnecting..."}
            </span>
            {onUseInChat && (
              <button
                onClick={() => onUseInChat("/parallel ")}
                className="px-3 py-1.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/40 text-cyan-300 text-xs font-medium"
              >
                ⚡ Parallel Swarm in Chat
              </button>
            )}
            <button
              onClick={() => postGoalAction({ action: "dream_mode" }, "Running Dream Mode...")}
              className="px-3 py-1.5 rounded-lg bg-purple-500/15 hover:bg-purple-500/25 border border-purple-500/40 text-purple-300 text-xs font-medium"
            >
              🌙 Dream Mode
            </button>
          </div>
        </div>

        {/* Intelligence Growth Banner */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="p-4 rounded-xl bg-gradient-to-br from-cyan-950/60 to-zinc-900 border border-cyan-500/30">
            <div className="text-[11px] uppercase tracking-wider text-cyan-300">Intelligence Level</div>
            <div className="mt-1 text-2xl font-bold text-white">
              Lvl {hub?.intelligence.level ?? 1}
              <span className="ml-2 text-xs font-normal text-zinc-400">
                ({hub?.intelligence.xp ?? 0} XP)
              </span>
            </div>
            <div className="mt-2 h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
              <div className="h-full bg-cyan-400 transition-all" style={{ width: `${xpPercent}%` }} />
            </div>
          </div>

          <div className="p-4 rounded-xl bg-zinc-900 border border-zinc-800">
            <div className="text-[11px] uppercase tracking-wider text-zinc-400">Active Now</div>
            <div className="mt-1 text-2xl font-bold text-emerald-400">
              {hub?.intelligence.activeSubAgentsCount ?? 0}
            </div>
            <div className="mt-1 text-xs text-zinc-500">Live from Chat &amp; Swarm</div>
          </div>

          <div className="p-4 rounded-xl bg-zinc-900 border border-zinc-800">
            <div className="text-[11px] uppercase tracking-wider text-zinc-400">Success Rate</div>
            <div className="mt-1 text-2xl font-bold text-cyan-300">
              {hub?.intelligence.successRate ?? 100}%
            </div>
            <div className="mt-1 text-xs text-zinc-500">
              {hub?.intelligence.totalRuns ?? 0} total runs
            </div>
          </div>

          <div className="p-4 rounded-xl bg-zinc-900 border border-zinc-800">
            <div className="text-[11px] uppercase tracking-wider text-zinc-400">Brain Growth</div>
            <div className="mt-1 text-2xl font-bold text-amber-300">
              {hub?.intelligence.learnedRulesCount ?? 0} rules
            </div>
            <div className="mt-1 text-xs text-zinc-500">
              {hub?.intelligence.customAgentsCount ?? 0} custom agents • active in Chat
            </div>
          </div>
        </div>

        {/* #51 Live Visual Agent Mind Map */}
        <div className="p-4 rounded-xl bg-zinc-900 border border-zinc-800 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">🌌 Live Agent Mind Map (Neural Flow)</h2>
            <span className="text-[11px] text-zinc-500">Glowing nodes = currently active</span>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-lg bg-zinc-950 border border-zinc-800/80 overflow-x-auto">
            <div className="px-3 py-2 rounded-lg bg-cyan-500/15 border border-cyan-500/40 text-xs font-semibold text-cyan-200 shrink-0">
              💬 Main Chat
            </div>
            <span className="text-zinc-600">→</span>
            <div className="px-3 py-2 rounded-lg bg-indigo-500/15 border border-indigo-500/40 text-xs font-semibold text-indigo-200 shrink-0">
              🧠 Supervisor
            </div>
            <span className="text-zinc-600">→</span>
            <div className="flex flex-wrap gap-2 flex-1">
              {(hub?.agents ?? []).slice(0, 6).map((ag) => (
                <div
                  key={`node_${ag.id}`}
                  className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-medium transition ${
                    ag.status === "running" || ag.status === "thinking"
                      ? "bg-emerald-500/20 border-emerald-400 text-emerald-200 shadow-[0_0_12px_rgba(16,185,129,0.4)] animate-pulse"
                      : ag.status === "done"
                        ? "bg-cyan-500/10 border-cyan-500/30 text-cyan-300"
                        : "bg-zinc-900 border-zinc-800 text-zinc-400"
                  }`}
                >
                  {ag.name} ({ag.runCount})
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* #16 Goal Queue + #71 Deploy Team + #34 Time-Travel Checkpoints */}
        <div className="p-5 rounded-xl bg-zinc-900 border border-zinc-800 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-white">🚀 Auto-Pilot Goals, Deploy Team &amp; Time-Travel Checkpoints</h2>
              <p className="text-xs text-zinc-400">Plan karo, Parallel Squad deploy karo, ya kisi bhi step se Time-Travel replay karo!</p>
            </div>
          </div>
          <div className="flex gap-2">
            <input
              value={newGoalInput}
              onChange={(e) => setNewGoalInput(e.target.value)}
              placeholder='e.g. "Compare Bun vs Node and write a migration checklist"'
              className="flex-1 px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-100"
            />
            <button
              disabled={!newGoalInput.trim()}
              onClick={async () => {
                await postGoalAction({ action: "plan_goal", goal: newGoalInput }, "Planning team breakdown...");
                setNewGoalInput("");
              }}
              className="px-3.5 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-40 text-xs font-semibold text-white"
            >
              + Plan Goal
            </button>
          </div>
          {goals.length > 0 && (
            <div className="space-y-2.5 max-h-64 overflow-y-auto pr-1">
              {goals.slice(0, 5).map((g) => (
                <div key={g.id} className="p-3 rounded-lg bg-zinc-950 border border-zinc-800 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-white">{g.goal}</span>
                    <div className="flex items-center gap-1.5">
                      <span className="text-[10px] uppercase px-2 py-0.5 rounded bg-zinc-800 text-zinc-300">
                        {g.status}
                      </span>
                      <button
                        onClick={() => postGoalAction({ action: "run_goal", goalId: g.id, parallelTeam: true }, "Deploying Parallel Squad...")}
                        className="px-2 py-0.5 rounded bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-300 text-[11px]"
                      >
                        ⚡ Deploy Team
                      </button>
                      <button
                        onClick={() => postGoalAction({ action: "run_goal", goalId: g.id, parallelTeam: false }, "Running Step-by-Step...")}
                        className="px-2 py-0.5 rounded bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 text-[11px]"
                      >
                        ▶ Run Auto-Pilot
                      </button>
                    </div>
                  </div>
                  <div className="space-y-1">
                    {g.steps.map((st) => (
                      <div key={st.stepIndex} className="flex items-center justify-between gap-2 text-[11px] bg-zinc-900/70 px-2.5 py-1.5 rounded">
                        <span className="text-zinc-300 truncate">
                          {st.status === "done" ? "✅" : st.status === "running" ? "⏳" : st.status === "failed" ? "❌" : "○"}{" "}
                          Step {st.stepIndex + 1} ({formatRoleLabel(st.role)}): {st.title}
                        </span>
                        <button
                          onClick={() =>
                            postGoalAction(
                              { action: "replay_step", goalId: g.id, stepIndex: st.stepIndex },
                              `Time-traveling from Step ${st.stepIndex + 1}...`
                            )
                          }
                          className="shrink-0 px-2 py-0.5 rounded bg-zinc-800 hover:bg-amber-500/20 text-amber-300 text-[10px]"
                        >
                          ⏮️ Replay Here
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Main Grid: Live Agents Roster + Live Timeline */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-white">
                🛰️ Live Agents ({hub?.agents.length ?? 0})
              </h2>
              {busyMsg && <span className="text-xs text-cyan-300 animate-pulse">{busyMsg}</span>}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {(hub?.agents ?? []).map((ag) => (
                <div
                  key={ag.id}
                  className="p-4 rounded-xl bg-zinc-900 border border-zinc-800 flex flex-col justify-between gap-2.5"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="font-semibold text-white text-sm flex items-center gap-1.5">
                          <span>{ag.name}</span>
                          <span className="text-[10px] uppercase px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400">
                            {ag.kind}
                          </span>
                        </div>
                        <div className="text-xs text-zinc-400">{formatRoleLabel(ag.role)}</div>
                      </div>
                      <span className={`text-[11px] px-2 py-0.5 rounded-full border ${badgeClass(ag.status)}`}>
                        {ag.status}
                      </span>
                    </div>

                    <div className="mt-2.5 text-xs text-zinc-300 bg-zinc-950/70 rounded-lg p-2 border border-zinc-800/70">
                      <span className="text-zinc-500">Last/Current: </span>
                      {ag.currentTask}
                    </div>

                    {ag.lastOutput && (
                      <div className="mt-1.5 text-[11px] text-zinc-400 line-clamp-2">
                        {ag.lastOutput}
                      </div>
                    )}
                    {ag.lastError && (
                      <div className="mt-1.5 text-[11px] text-red-400 line-clamp-2">
                        Error: {ag.lastError}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center justify-between text-[11px] text-zinc-500 pt-2 border-t border-zinc-800/70">
                    <span>
                      {ag.model} • {ag.runCount} runs
                      {ag.durationMs ? ` • ${ag.durationMs}ms` : ""}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {ag.status === "running" && (
                        <button
                          onClick={() => postAction({ action: "cancel_agent", id: ag.id }, "Stopping...")}
                          className="px-2 py-0.5 rounded bg-red-900/50 hover:bg-red-800 text-red-200"
                        >
                          Stop
                        </button>
                      )}
                      {ag.kind === "custom" && (
                        <>
                          {onUseInChat && (
                            <button
                              onClick={() => onUseInChat(`@${ag.name} `)}
                              className="px-2 py-0.5 rounded bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-300 border border-cyan-500/30"
                            >
                              Chat
                            </button>
                          )}
                          <button
                            onClick={() => startEditAgent(ag.id)}
                            className="px-2 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200"
                          >
                            Edit
                          </button>
                          <button
                            onClick={() => {
                              const fb = evolveFeedback[ag.id] || prompt(`Feedback to evolve @${ag.name}:`, "Be sharper and more concise in Hinglish");
                              if (fb?.trim()) {
                                setEvolveFeedback((prev) => ({ ...prev, [ag.id]: "" }));
                                postGoalAction({ action: "evolve_agent", agentId: ag.id, feedback: fb.trim() }, `Evolving @${ag.name}...`);
                              }
                            }}
                            className="px-2 py-0.5 rounded bg-purple-500/20 hover:bg-purple-500/30 text-purple-300"
                          >
                            🧬 Evolve
                          </button>
                          <button
                            onClick={() => postAction({ action: "delete_agent", id: ag.id }, "Deleting...")}
                            className="px-2 py-0.5 rounded bg-zinc-800 hover:bg-red-900/60 text-zinc-300 hover:text-red-200"
                          >
                            Delete
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Live Activity Feed */}
          <div className="p-4 rounded-xl bg-zinc-900 border border-zinc-800 flex flex-col max-h-[500px]">
            <h2 className="text-base font-semibold text-white mb-3">📡 Live Activity Feed</h2>
            <div className="flex-1 overflow-y-auto space-y-2 pr-1">
              {(hub?.timeline ?? []).length === 0 ? (
                <div className="text-xs text-zinc-500">
                  Chat mein koi bhi task bhejo — yahan har agent ka live status aur time dikhega!
                </div>
              ) : (
                (hub?.timeline ?? []).map((ev) => (
                  <div
                    key={ev.id}
                    className="p-2.5 rounded-lg bg-zinc-950/70 border border-zinc-800/70 text-xs"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-cyan-300">{ev.agentName}</span>
                      <span className="text-[10px] text-zinc-500">
                        {new Date(ev.timestamp).toLocaleTimeString()}
                      </span>
                    </div>
                    <div className="text-zinc-300 mt-1">{ev.message}</div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        {/* Bottom Management Row: Create/Edit Custom Agent + Self-Evolving Rules */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Custom Specialist Agent Manager */}
          <div className="p-5 rounded-xl bg-zinc-900 border border-zinc-800 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-white">
                {editingId ? "✏️ Edit Custom Agent" : "🛠️ Create Custom Specialist Agent"}
              </h2>
              {editingId && (
                <button
                  onClick={cancelEdit}
                  className="text-xs text-zinc-400 hover:text-zinc-200"
                >
                  Cancel Edit
                </button>
              )}
            </div>
            <p className="text-xs text-zinc-400">
              Bana ke seedha main Chat mein <code>@AgentName tumhara kaam</code> likh ke use kar sakte ho!
            </p>
            <div className="grid grid-cols-2 gap-2">
              <input
                value={agentName}
                onChange={(e) => setAgentName(e.target.value)}
                placeholder="Name (e.g. CodeReviewer)"
                className="px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-100"
              />
              <input
                value={agentRole}
                onChange={(e) => setAgentRole(e.target.value)}
                placeholder="Role (e.g. TypeScript Debugger)"
                className="px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-100"
              />
            </div>
            <div className="flex gap-2">
              <select
                value={agentModel}
                onChange={(e) => setAgentModel(e.target.value)}
                className="px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-100"
              >
                <option value="qwen3:4b">qwen3:4b (Primary Smart)</option>
                <option value="qwen2.5:1.5b">qwen2.5:1.5b (Legacy Fast)</option>
                <option value="qwen2.5:3b">qwen2.5:3b (Legacy)</option>
              </select>
              <input
                value={agentPrompt}
                onChange={(e) => setAgentPrompt(e.target.value)}
                placeholder="System instructions (optional)"
                className="flex-1 px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-100"
              />
            </div>
            <button
              disabled={!agentName.trim() || !agentRole.trim()}
              onClick={async () => {
                if (editingId) {
                  await postAction(
                    {
                      action: "update_agent",
                      id: editingId,
                      name: agentName,
                      role: agentRole,
                      model: agentModel,
                      systemPrompt: agentPrompt,
                    },
                    "Updating agent..."
                  );
                } else {
                  await postAction(
                    {
                      action: "create_agent",
                      name: agentName,
                      role: agentRole,
                      model: agentModel,
                      systemPrompt: agentPrompt,
                    },
                    "Creating agent..."
                  );
                }
                cancelEdit();
              }}
              className="px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-40 text-xs font-medium text-white"
            >
              {editingId ? "Save Changes" : "+ Save Permanent Agent"}
            </button>
          </div>

          {/* Self-Evolving Rules Manager */}
          <div className="p-5 rounded-xl bg-zinc-900 border border-zinc-800 space-y-3">
            <h2 className="text-base font-semibold text-white">🧠 Self-Evolving Rules (Live in Chat)</h2>
            <p className="text-xs text-zinc-400">
              Jo rule yahan add karoge wo <strong>har Chat reply</strong> mein Creater AI ke system prompt mein automatically inject hota hai!
            </p>
            <div className="flex gap-2">
              <input
                value={ruleText}
                onChange={(e) => setRuleText(e.target.value)}
                placeholder='e.g. "Hamesha crisp Hinglish bullets mein reply kar"'
                className="flex-1 px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-100"
              />
              <button
                disabled={!ruleText.trim()}
                onClick={async () => {
                  await postAction(
                    { action: "teach_rule", rule: ruleText, feedbackType: "correction" },
                    "Saving rule..."
                  );
                  setRuleText("");
                }}
                className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-xs font-medium text-white"
              >
                + Teach
              </button>
            </div>
            <div className="max-h-40 overflow-y-auto space-y-1.5">
              {(hub?.rules ?? []).length === 0 ? (
                <div className="text-xs text-zinc-500">
                  Abhi koi custom rule nahi hai — upar add karo aur turant Chat mein asar dekho!
                </div>
              ) : (
                (hub?.rules ?? []).map((r) => (
                  <div
                    key={r.id}
                    className="px-2.5 py-2 rounded-lg bg-zinc-950/70 border border-zinc-800 text-xs text-zinc-300 flex items-center justify-between gap-2"
                  >
                    <span className="min-w-0 break-words">• {r.rule}</span>
                    <button
                      onClick={() => postAction({ action: "delete_rule", id: r.id }, "Removing rule...")}
                      className="shrink-0 px-2 py-0.5 rounded bg-zinc-800 hover:bg-red-900/60 text-[11px] text-zinc-400 hover:text-red-200"
                    >
                      Remove
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
