"use client";

import React, { useEffect, useMemo, useState } from "react";

interface PowerToolInfo {
  name: string;
  category: string;
  description: string;
  defaultDescription: string;
  enabled: boolean;
  customTrigger?: string;
  chatExample: string;
}

interface PowerToolsSnapshot {
  ram: {
    totalMb: number;
    freeMb: number;
    usedMb: number;
    usedPercent: number;
    status: "healthy" | "tight" | "critical";
  };
  vectorStore: { backend: string; count: number; dims: number };
  semanticCache: { size: number; hits: number; misses: number; hitRatio: number };
  composio: { configured: boolean; mcpUrl: string | null };
  powerTools: PowerToolInfo[];
  fabricSkills: Array<{ id: string; name: string; description: string }>;
}

interface RadarAction {
  id: string;
  priority: "high" | "medium" | "low";
  title: string;
  reason: string;
  chatPrompt: string;
}

interface McpServerItem {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  discoveredTools: Array<{ name: string; description?: string }>;
}

interface DropItem {
  id: string;
  sender: "phone" | "laptop";
  kind: string;
  title: string;
  content: string;
  filePath?: string;
}

interface VoiceMacroItem {
  id: string;
  phrase: string;
  steps: string[];
}

export default function PowerToolsManager({
  onUseInChat,
}: {
  onUseInChat?: (prompt: string) => void;
}) {
  const [status, setStatus] = useState<PowerToolsSnapshot | null>(null);
  const [subTab, setSubTab] = useState<"tools" | "radar" | "mesh" | "mcp" | "voice" | "cua">("tools");
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("all");
  const [editingTool, setEditingTool] = useState<string | null>(null);
  const [editDesc, setEditDesc] = useState("");
  const [editTrigger, setEditTrigger] = useState("");
  const [busyTool, setBusyTool] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // Wave 3 & 4 extra panels state
  const [radarActions, setRadarActions] = useState<RadarAction[]>([]);
  const [meshInfo, setMeshInfo] = useState<{ phoneUrl: string; pin: string; lanIp: string } | null>(null);
  const [dropItems, setDropItems] = useState<DropItem[]>([]);
  const [dropText, setDropText] = useState("");
  const [mcpServers, setMcpServers] = useState<McpServerItem[]>([]);
  const [mcpName, setMcpName] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [webhookToken, setWebhookToken] = useState("");
  const [wakePhrases, setWakePhrases] = useState("");
  const [voiceMacros, setVoiceMacros] = useState<VoiceMacroItem[]>([]);
  const [macroPhrase, setMacroPhrase] = useState("");
  const [macroSteps, setMacroSteps] = useState("");

  // Option 2: Skydive/Freefall/Opensky CUA Control State
  const [cuaState, setCuaState] = useState<{
    aborted: boolean;
    approvalPreset: "only_when_it_matters" | "every_action" | "never";
    isRecording: boolean;
    recordedStepsCount: number;
    numberedElements: Array<{ index: number; type: string; name: string }>;
  }>({
    aborted: false,
    approvalPreset: "only_when_it_matters",
    isRecording: false,
    recordedStepsCount: 0,
    numberedElements: [],
  });
  const [cuaClickNum, setCuaClickNum] = useState("");
  const [cuaWorkflowName, setCuaWorkflowName] = useState("");
  const [cuaBusy, setCuaBusy] = useState(false);

  async function refreshStatus() {
    try {
      const res = await fetch("/api/jarvis", { cache: "no-store" });
      const json = await res.json();
      if (json.success) setStatus(json.data);
    } catch {
      // ignore transient poll error
    }
  }

  async function refreshSubTab(tab: "tools" | "radar" | "mesh" | "mcp" | "voice" | "cua") {
    try {
      if (tab === "cua") {
        const res = await fetch("/api/cua/control", { cache: "no-store" });
        const json = await res.json();
        if (json.success && json.data) setCuaState(json.data);
      } else if (tab === "radar") {
        const res = await fetch("/api/radar", { cache: "no-store" });
        const json = await res.json();
        if (json.success) setRadarActions(json.data?.actions ?? []);
      } else if (tab === "mesh") {
        const res = await fetch("/api/mesh", { cache: "no-store" });
        const json = await res.json();
        if (json.success) {
          setMeshInfo(json.data?.mesh ?? null);
          setDropItems(json.data?.dropZone ?? []);
        }
      } else if (tab === "mcp") {
        const [mcpRes, whRes] = await Promise.all([
          fetch("/api/mcp-hub", { cache: "no-store" }),
          fetch("/api/webhook", { cache: "no-store" }),
        ]);
        const [mcpJson, whJson] = await Promise.all([mcpRes.json(), whRes.json()]);
        if (mcpJson.success) setMcpServers(mcpJson.data?.servers ?? []);
        if (whJson.success) setWebhookToken(whJson.data?.token ?? "");
      } else if (tab === "voice") {
        const res = await fetch("/api/autonomy", { cache: "no-store" });
        const json = await res.json();
        if (json.success) {
          setWakePhrases((json.data?.wakePhrases ?? []).join(", "));
          setVoiceMacros(json.data?.voiceMacros ?? []);
        }
      }
    } catch {}
  }

  async function sendCuaControl(payload: Record<string, unknown>) {
    setCuaBusy(true);
    try {
      const res = await fetch("/api/cua/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (json.data) setCuaState(json.data);
      setToast(json.success ? json.message || "Updated" : `⚠️ ${json.error || "Action failed"}`);
      setTimeout(() => setToast(null), 3000);
    } catch (err) {
      setToast(`⚠️ ${err instanceof Error ? err.message : String(err)}`);
      setTimeout(() => setToast(null), 3000);
    } finally {
      setCuaBusy(false);
    }
  }

  async function refreshExtras() {
    await refreshSubTab(subTab);
  }

  // Only fetch lightweight /api/jarvis on mount (no 6-API stampede!)
  useEffect(() => {
    refreshStatus();
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && !document.hidden) {
        refreshStatus();
      }
    }, 30000);
    return () => clearInterval(timer);
  }, []);

  // Lazy-load each sub-tab ONLY when the user clicks it
  useEffect(() => {
    if (subTab !== "tools") {
      refreshSubTab(subTab);
    }
  }, [subTab]);

  function showToast(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(null), 2500);
  }

  async function toggleTool(tool: PowerToolInfo) {
    setBusyTool(tool.name);
    try {
      const res = await fetch("/api/jarvis", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tool: tool.name, enabled: !tool.enabled }),
      });
      const json = await res.json();
      if (json.success) {
        showToast(`${tool.name} ${!tool.enabled ? "ON kar diya ✅" : "OFF kar diya ⏸️"}`);
        await refreshStatus();
      }
    } finally {
      setBusyTool(null);
    }
  }

  function startEdit(tool: PowerToolInfo) {
    setEditingTool(tool.name);
    setEditDesc(tool.description);
    setEditTrigger(tool.customTrigger ?? "");
  }

  async function saveEdit(toolName: string) {
    setBusyTool(toolName);
    try {
      const res = await fetch("/api/jarvis", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tool: toolName,
          customDescription: editDesc.trim() || null,
          customTrigger: editTrigger.trim() || null,
        }),
      });
      const json = await res.json();
      if (json.success) {
        setEditingTool(null);
        showToast(`${toolName} updated ✅`);
        await refreshStatus();
      }
    } finally {
      setBusyTool(null);
    }
  }

  async function resetTool(toolName: string) {
    setBusyTool(toolName);
    try {
      const res = await fetch(`/api/jarvis?tool=${encodeURIComponent(toolName)}`, {
        method: "DELETE",
      });
      const json = await res.json();
      if (json.success) {
        setEditingTool(null);
        showToast(`${toolName} reset to default 🔄`);
        await refreshStatus();
      }
    } finally {
      setBusyTool(null);
    }
  }

  const tools = status?.powerTools ?? [];
  const categories = useMemo(() => {
    const set = new Set<string>(["all"]);
    for (const t of tools) set.add(t.category);
    return Array.from(set);
  }, [tools]);

  const filteredTools = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tools.filter((t) => {
      if (category !== "all" && t.category !== category) return false;
      if (!q) return true;
      return (
        t.name.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.chatExample.toLowerCase().includes(q)
      );
    });
  }, [tools, search, category]);

  const enabledCount = tools.filter((t) => t.enabled).length;
  const ramColor =
    status?.ram.status === "critical"
      ? "bg-red-500"
      : status?.ram.status === "tight"
        ? "bg-amber-400"
        : "bg-emerald-400";

  return (
    <div className="min-h-full bg-zinc-950 text-zinc-100 p-6">
      <div className="max-w-6xl mx-auto space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-zinc-800 pb-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
              <span className="text-cyan-400">✨ Power Tools</span>
              <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-zinc-800 text-zinc-300">
                {enabledCount}/{tools.length} Active
              </span>
            </h1>
            <p className="text-sm text-zinc-400 mt-1">
              Saara kaam main <strong>Chat</strong> mein hota hai — yahan se tools ko ON/OFF karo, custom trigger edit karo, ya seedha Chat mein use karo.
            </p>
          </div>
          {toast && (
            <div className="px-3 py-1.5 rounded-lg bg-cyan-500/15 border border-cyan-500/40 text-cyan-200 text-xs font-medium">
              {toast}
            </div>
          )}
        </div>

        {/* Compact Live Health Strip */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="p-3.5 rounded-xl bg-zinc-900 border border-zinc-800">
            <div className="text-[11px] uppercase tracking-wider text-zinc-400">RAM Guard</div>
            <div className="mt-1 text-lg font-bold">
              {status ? `${status.ram.freeMb} MB free` : "…"}
            </div>
            <div className="mt-2 h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
              <div
                className={`h-full ${ramColor} transition-all`}
                style={{ width: `${status?.ram.usedPercent ?? 0}%` }}
              />
            </div>
            <div className="mt-1 text-[11px] text-zinc-500">
              {status ? `${status.ram.usedPercent}% used • ${status.ram.status}` : ""}
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-zinc-900 border border-zinc-800">
            <div className="text-[11px] uppercase tracking-wider text-zinc-400">Vector Brain</div>
            <div className="mt-1 text-lg font-bold text-cyan-300">
              {status?.vectorStore.backend ?? "…"}
            </div>
            <div className="mt-1 text-xs text-zinc-500">
              {status ? `${status.vectorStore.count} memories indexed` : ""}
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-zinc-900 border border-zinc-800">
            <div className="text-[11px] uppercase tracking-wider text-zinc-400">Semantic Cache</div>
            <div className="mt-1 text-lg font-bold text-emerald-300">
              {status ? `${status.semanticCache.hits} hits` : "…"}
            </div>
            <div className="mt-1 text-xs text-zinc-500">
              {status ? `${status.semanticCache.size} cached • <2ms` : ""}
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-zinc-900 border border-zinc-800">
            <div className="text-[11px] uppercase tracking-wider text-zinc-400">Connected Apps</div>
            <div className="mt-1 text-lg font-bold">
              {status?.composio.configured ? "🟢 Composio" : "⚪ Local Only"}
            </div>
            <div className="mt-1 text-xs text-zinc-500">
              {status ? `${status.fabricSkills.length} Fabric skills ready` : ""}
            </div>
          </div>
        </div>

        {/* Section Switcher */}
        <div className="flex flex-wrap gap-2 border-b border-zinc-800 pb-3">
          {(
            [
              { id: "tools", label: "🛠️ Power Tools" },
              { id: "radar", label: "🧭 Battle Plan Radar" },
              { id: "mesh", label: "📱 Wi-Fi Mesh & AirDrop" },
              { id: "mcp", label: "🔌 MCP Hub & Webhooks" },
              { id: "voice", label: "🎙️ Voice Studio" },
              { id: "cua", label: "🎯 Screen Control" },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              onClick={() => setSubTab(t.id)}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition ${
                subTab === t.id
                  ? "bg-cyan-500/20 text-cyan-300 border border-cyan-500/40"
                  : "bg-zinc-900 text-zinc-400 border border-zinc-800 hover:text-zinc-200"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* Option 2: Skydive/Freefall/Opensky Screen Control Panel */}
        {subTab === "cua" && (
          <div className="p-5 rounded-xl bg-zinc-900 border border-zinc-800 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-zinc-100">🎯 Native Screen Control (Skydive Mode)</h2>
                <p className="text-xs text-zinc-400">
                  Double-Esc Kill Switch, 3-tier Ask-Before safety, UIA Show Numbers, and Saved CUA Workflows.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <span
                  className={`px-2.5 py-1 rounded-full text-xs font-semibold ${
                    cuaState.aborted
                      ? "bg-red-500/20 text-red-300 border border-red-500/40"
                      : "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                  }`}
                >
                  {cuaState.aborted ? "🛑 ABORTED" : "🟢 READY"}
                </span>
                <button
                  disabled={cuaBusy}
                  onClick={() => sendCuaControl({ action: cuaState.aborted ? "reset" : "abort" })}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold text-white ${
                    cuaState.aborted ? "bg-emerald-600 hover:bg-emerald-500" : "bg-red-600 hover:bg-red-500"
                  }`}
                >
                  {cuaState.aborted ? "Resume CUA" : "Emergency Stop"}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="p-3.5 rounded-lg bg-zinc-950 border border-zinc-800 space-y-2">
                <div className="text-xs font-semibold text-zinc-300">Ask Before Acting</div>
                <div className="flex flex-col gap-1.5">
                  {(
                    [
                      { id: "only_when_it_matters", label: "Only when it matters (send/buy/delete)" },
                      { id: "every_action", label: "Every click & action" },
                      { id: "never", label: "Never (auto execute)" },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      disabled={cuaBusy}
                      onClick={() => sendCuaControl({ action: "set_preset", preset: opt.id })}
                      className={`text-left px-2.5 py-1.5 rounded text-xs transition ${
                        cuaState.approvalPreset === opt.id
                          ? "bg-cyan-500/20 text-cyan-200 border border-cyan-500/40"
                          : "bg-zinc-900 text-zinc-400 border border-zinc-800 hover:text-zinc-200"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="p-3.5 rounded-lg bg-zinc-950 border border-zinc-800 space-y-2">
                <div className="text-xs font-semibold text-zinc-300">Show Numbers Overlay</div>
                <button
                  disabled={cuaBusy}
                  onClick={() => sendCuaControl({ action: "show_numbers" })}
                  className="w-full px-3 py-1.5 rounded bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold"
                >
                  🔢 Scan & Show Numbers
                </button>
                <div className="flex gap-2">
                  <input
                    value={cuaClickNum}
                    onChange={(e) => setCuaClickNum(e.target.value)}
                    placeholder="Number e.g. 3"
                    className="flex-1 min-w-0 px-2 py-1.5 rounded bg-zinc-900 border border-zinc-700 text-xs text-zinc-100"
                  />
                  <button
                    disabled={cuaBusy || !cuaClickNum.trim()}
                    onClick={() => sendCuaControl({ action: "click_number", number: Number(cuaClickNum) })}
                    className="px-3 py-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-100 text-xs font-medium"
                  >
                    Click #
                  </button>
                </div>
                <div className="text-[11px] text-zinc-500">
                  {cuaState.numberedElements.length} numbered controls cached
                </div>
              </div>

              <div className="p-3.5 rounded-lg bg-zinc-950 border border-zinc-800 space-y-2">
                <div className="text-xs font-semibold text-zinc-300">Save CUA Workflow</div>
                <input
                  value={cuaWorkflowName}
                  onChange={(e) => setCuaWorkflowName(e.target.value)}
                  placeholder="Workflow name..."
                  className="w-full px-2 py-1.5 rounded bg-zinc-900 border border-zinc-700 text-xs text-zinc-100"
                />
                <button
                  disabled={cuaBusy}
                  onClick={() =>
                    sendCuaControl({
                      action: cuaState.isRecording ? "record_stop" : "record_start",
                      name: cuaWorkflowName,
                    })
                  }
                  className={`w-full px-3 py-1.5 rounded text-white text-xs font-semibold ${
                    cuaState.isRecording ? "bg-amber-600 hover:bg-amber-500" : "bg-indigo-600 hover:bg-indigo-500"
                  }`}
                >
                  {cuaState.isRecording
                    ? `💾 Stop & Save (${cuaState.recordedStepsCount} steps)`
                    : "⏺ Start Recording"}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* #44 Battle Plan Radar Panel */}
        {subTab === "radar" && (
          <div className="p-5 rounded-xl bg-zinc-900 border border-zinc-800 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-white">🧭 Proactive Battle Plan Radar (Top 3 Next Actions)</h2>
              <button onClick={refreshExtras} className="px-2.5 py-1 rounded bg-zinc-800 text-xs text-zinc-300">
                Refresh
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {radarActions.map((a) => (
                <div key={a.id} className="p-4 rounded-xl bg-zinc-950 border border-zinc-800 flex flex-col justify-between gap-3">
                  <div>
                    <span className="text-[10px] uppercase px-2 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                      {a.priority}
                    </span>
                    <div className="mt-2 font-semibold text-sm text-white">{a.title}</div>
                    <p className="text-xs text-zinc-400 mt-1">{a.reason}</p>
                  </div>
                  {onUseInChat && (
                    <button
                      onClick={() => onUseInChat(a.chatPrompt)}
                      className="w-full py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold"
                    >
                      ▶ Launch in Chat
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* #43 Home Wi-Fi Mesh + #53 Local AirDrop Drop Zone */}
        {subTab === "mesh" && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="p-5 rounded-xl bg-zinc-900 border border-zinc-800 space-y-3">
              <h2 className="text-base font-semibold text-white">📱 Home Wi-Fi Mesh (Phone Web UI)</h2>
              <p className="text-xs text-zinc-400">
                Phone aur laptop same Wi-Fi pe rakho aur neeche wala URL phone browser mein kholo — zero cloud, zero lag!
              </p>
              <div className="p-3 rounded-lg bg-zinc-950 border border-zinc-800 space-y-1.5 text-xs">
                <div>
                  <span className="text-zinc-500">LAN URL: </span>
                  <code className="text-cyan-300 break-all">{meshInfo?.phoneUrl ?? "Loading..."}</code>
                </div>
                <div>
                  <span className="text-zinc-500">6-Digit PIN: </span>
                  <code className="text-emerald-300 font-bold text-sm">{meshInfo?.pin ?? "------"}</code>
                </div>
              </div>
              <button
                onClick={async () => {
                  await fetch("/api/mesh", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ action: "rotate_pin" }),
                  });
                  showToast("New Wi-Fi PIN generated 🔄");
                  refreshExtras();
                }}
                className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200"
              >
                🔄 Rotate PIN
              </button>
            </div>

            <div className="p-5 rounded-xl bg-zinc-900 border border-zinc-800 space-y-3">
              <h2 className="text-base font-semibold text-white">📡 Local AirDrop Drop Zone</h2>
              <div className="flex gap-2">
                <input
                  value={dropText}
                  onChange={(e) => setDropText(e.target.value)}
                  placeholder="Paste text or link to teleport between Phone ↔ Laptop..."
                  className="flex-1 px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-100"
                />
                <button
                  disabled={!dropText.trim()}
                  onClick={async () => {
                    await fetch("/api/mesh", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ action: "drop", sender: "laptop", content: dropText }),
                    });
                    setDropText("");
                    showToast("Teleported to Drop Zone ✅");
                    refreshExtras();
                  }}
                  className="px-3 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-40 text-xs font-semibold text-white"
                >
                  Drop
                </button>
              </div>
              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                {dropItems.map((d) => (
                  <div key={d.id} className="p-2.5 rounded-lg bg-zinc-950 border border-zinc-800 flex items-center justify-between gap-2 text-xs">
                    <div className="min-w-0">
                      <span className="text-[10px] uppercase text-cyan-400 mr-1.5">[{d.sender}]</span>
                      <span className="text-zinc-200 break-all">{d.content.slice(0, 120)}</span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {onUseInChat && (
                        <button
                          onClick={() => onUseInChat(d.content)}
                          className="px-2 py-0.5 rounded bg-cyan-500/20 text-cyan-300 text-[11px]"
                        >
                          Chat
                        </button>
                      )}
                      <button
                        onClick={async () => {
                          await fetch("/api/mesh", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ action: "delete_drop", id: d.id }),
                          });
                          refreshExtras();
                        }}
                        className="px-2 py-0.5 rounded bg-zinc-800 text-zinc-400 hover:text-red-300 text-[11px]"
                      >
                        ×
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* #35 Universal MCP Hub & #69 Webhooks */}
        {subTab === "mcp" && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="p-5 rounded-xl bg-zinc-900 border border-zinc-800 space-y-3">
              <h2 className="text-base font-semibold text-white">🔌 Universal MCP Plugin Hub</h2>
              <div className="flex gap-2">
                <input
                  value={mcpName}
                  onChange={(e) => setMcpName(e.target.value)}
                  placeholder="Name (e.g. GitHub MCP)"
                  className="w-36 px-2.5 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-100"
                />
                <input
                  value={mcpUrl}
                  onChange={(e) => setMcpUrl(e.target.value)}
                  placeholder="https://... HTTP JSON-RPC MCP URL"
                  className="flex-1 px-2.5 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-100"
                />
                <button
                  disabled={!mcpName.trim() || !mcpUrl.trim()}
                  onClick={async () => {
                    await fetch("/api/mcp-hub", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ action: "add", name: mcpName, url: mcpUrl }),
                    });
                    setMcpName("");
                    setMcpUrl("");
                    showToast("MCP server added ✅");
                    refreshExtras();
                  }}
                  className="px-3 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-40 text-xs font-semibold text-white"
                >
                  + Add
                </button>
              </div>
              <div className="space-y-2">
                {mcpServers.map((s) => (
                  <div key={s.id} className="p-2.5 rounded-lg bg-zinc-950 border border-zinc-800 flex items-center justify-between gap-2 text-xs">
                    <div className="min-w-0">
                      <div className="font-semibold text-white">{s.name}</div>
                      <div className="text-[11px] text-zinc-500 truncate">{s.url} • {s.discoveredTools.length} tools</div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        onClick={async () => {
                          await fetch("/api/mcp-hub", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ action: "discover", id: s.id }),
                          });
                          showToast(`Synced tools for ${s.name}`);
                          refreshExtras();
                        }}
                        className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-cyan-300 text-[11px]"
                      >
                        Sync
                      </button>
                      <button
                        onClick={async () => {
                          await fetch("/api/mcp-hub", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ action: "delete", id: s.id }),
                          });
                          refreshExtras();
                        }}
                        className="px-2 py-1 rounded bg-zinc-800 hover:bg-red-900/50 text-zinc-400 hover:text-red-200 text-[11px]"
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="p-5 rounded-xl bg-zinc-900 border border-zinc-800 space-y-3">
              <h2 className="text-base font-semibold text-white">🔗 Local Webhook Trigger</h2>
              <p className="text-xs text-zinc-400">
                Android Tasker, iOS Shortcuts, ya GitHub se POST bhejo with header <code>x-creater-token</code>:
              </p>
              <div className="p-3 rounded-lg bg-zinc-950 border border-zinc-800 text-xs space-y-1.5">
                <div><span className="text-zinc-500">Endpoint: </span><code className="text-cyan-300">POST /api/webhook</code></div>
                <div><span className="text-zinc-500">Secret Token: </span><code className="text-emerald-300 break-all">{webhookToken || "Loading..."}</code></div>
              </div>
            </div>
          </div>
        )}

        {/* #61 Custom Wake-Word & Voice Macro Studio */}
        {subTab === "voice" && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="p-5 rounded-xl bg-zinc-900 border border-zinc-800 space-y-3">
              <h2 className="text-base font-semibold text-white">🎙️ Custom Wake Phrases</h2>
              <input
                value={wakePhrases}
                onChange={(e) => setWakePhrases(e.target.value)}
                placeholder="hey creater, oye jarvis, suno bro"
                className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-100"
              />
              <button
                onClick={async () => {
                  await fetch("/api/autonomy", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      action: "set_wake_phrases",
                      phrases: wakePhrases.split(",").map((s) => s.trim()).filter(Boolean),
                    }),
                  });
                  showToast("Wake phrases saved ✅");
                }}
                className="px-3.5 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-xs font-semibold text-white"
              >
                Save Wake Phrases
              </button>
            </div>

            <div className="p-5 rounded-xl bg-zinc-900 border border-zinc-800 space-y-3">
              <h2 className="text-base font-semibold text-white">⚡ Voice / Chat Multi-Step Macros</h2>
              <div className="flex gap-2">
                <input
                  value={macroPhrase}
                  onChange={(e) => setMacroPhrase(e.target.value)}
                  placeholder='Trigger (e.g. "night mode")'
                  className="w-36 px-2.5 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-100"
                />
                <input
                  value={macroSteps}
                  onChange={(e) => setMacroSteps(e.target.value)}
                  placeholder="Steps comma-separated: brightness 25, volume 15, /music chill"
                  className="flex-1 px-2.5 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-100"
                />
                <button
                  disabled={!macroPhrase.trim() || !macroSteps.trim()}
                  onClick={async () => {
                    await fetch("/api/autonomy", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        action: "save_voice_macro",
                        phrase: macroPhrase,
                        steps: macroSteps.split(",").map((s) => s.trim()).filter(Boolean),
                      }),
                    });
                    setMacroPhrase("");
                    setMacroSteps("");
                    showToast("Voice macro saved ✅");
                    refreshExtras();
                  }}
                  className="px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-xs font-semibold text-white"
                >
                  + Save
                </button>
              </div>
              <div className="space-y-1.5">
                {voiceMacros.map((m) => (
                  <div key={m.id} className="p-2.5 rounded-lg bg-zinc-950 border border-zinc-800 flex items-center justify-between text-xs">
                    <div>
                      <span className="font-semibold text-cyan-300">&quot;{m.phrase}&quot;</span>
                      <span className="text-zinc-400 ml-2">→ {m.steps.join(" + ")}</span>
                    </div>
                    <button
                      onClick={async () => {
                        await fetch("/api/autonomy", {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ action: "delete_voice_macro", id: m.id }),
                        });
                        refreshExtras();
                      }}
                      className="px-2 py-0.5 rounded bg-zinc-800 text-zinc-400 hover:text-red-300 text-[11px]"
                    >
                      Delete
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Search & Category Filter */}
        {subTab === "tools" && (
        <>
        <div className="flex flex-wrap items-center gap-3">
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search tools (e.g. ocr, youtube, doctor, music, backup)..."
            className="flex-1 min-w-[220px] px-3.5 py-2 rounded-lg bg-zinc-900 border border-zinc-800 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-cyan-500"
          />
          <div className="flex flex-wrap gap-1.5">
            {categories.map((cat) => (
              <button
                key={cat}
                onClick={() => setCategory(cat)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium capitalize transition ${
                  category === cat
                    ? "bg-cyan-500/20 text-cyan-300 border border-cyan-500/40"
                    : "bg-zinc-900 text-zinc-400 border border-zinc-800 hover:text-zinc-200"
                }`}
              >
                {cat}
              </button>
            ))}
          </div>
        </div>

        {/* Tools Registry Grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          {filteredTools.map((tool) => {
            const isEditing = editingTool === tool.name;
            const isBusy = busyTool === tool.name;
            return (
              <div
                key={tool.name}
                className={`p-4 rounded-xl border transition ${
                  tool.enabled
                    ? "bg-zinc-900/90 border-zinc-800"
                    : "bg-zinc-950 border-zinc-900 opacity-65"
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono text-sm font-semibold text-white">{tool.name}</span>
                      <span className="text-[10px] uppercase tracking-wider px-2 py-0.5 rounded bg-zinc-800 text-zinc-400">
                        {tool.category}
                      </span>
                      {!tool.enabled && (
                        <span className="text-[10px] uppercase px-2 py-0.5 rounded bg-red-500/15 text-red-300 border border-red-500/30">
                          Disabled
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-zinc-400 mt-1.5 leading-relaxed">{tool.description}</p>
                  </div>

                  {/* ON / OFF Toggle */}
                  <button
                    disabled={isBusy}
                    onClick={() => toggleTool(tool)}
                    title={tool.enabled ? "Disable tool in Chat" : "Enable tool in Chat"}
                    className={`shrink-0 w-11 h-6 rounded-full p-0.5 transition ${
                      tool.enabled ? "bg-cyan-500" : "bg-zinc-700"
                    }`}
                  >
                    <span
                      className={`block w-5 h-5 rounded-full bg-white transition-transform ${
                        tool.enabled ? "translate-x-5" : "translate-x-0"
                      }`}
                    />
                  </button>
                </div>

                {/* Chat Trigger Info */}
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-zinc-800/70">
                  <div className="text-xs text-zinc-400 truncate max-w-[65%]">
                    Chat command:{" "}
                    <code className="px-1.5 py-0.5 rounded bg-zinc-950 text-cyan-300 border border-zinc-800">
                      {tool.chatExample}
                    </code>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {onUseInChat && tool.enabled && (
                      <button
                        onClick={() => onUseInChat(tool.chatExample)}
                        className="px-2.5 py-1 rounded-md bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-300 border border-cyan-500/30 text-xs font-medium"
                      >
                        Use in Chat
                      </button>
                    )}
                    <button
                      onClick={() => (isEditing ? setEditingTool(null) : startEdit(tool))}
                      className="px-2.5 py-1 rounded-md bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs"
                    >
                      {isEditing ? "Close" : "Edit"}
                    </button>
                  </div>
                </div>

                {/* Inline Edit Panel */}
                {isEditing && (
                  <div className="mt-3 pt-3 border-t border-zinc-800 space-y-2.5">
                    <div>
                      <label className="text-[11px] text-zinc-400 block mb-1">
                        Custom Chat Trigger (optional, e.g. <code>/myocr</code> ya <code>screen padh</code>)
                      </label>
                      <input
                        value={editTrigger}
                        onChange={(e) => setEditTrigger(e.target.value)}
                        placeholder="Leave empty for default command"
                        className="w-full px-2.5 py-1.5 rounded bg-zinc-950 border border-zinc-700 text-xs text-zinc-100"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-zinc-400 block mb-1">Description</label>
                      <textarea
                        value={editDesc}
                        onChange={(e) => setEditDesc(e.target.value)}
                        rows={2}
                        className="w-full px-2.5 py-1.5 rounded bg-zinc-950 border border-zinc-700 text-xs text-zinc-100"
                      />
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        disabled={isBusy}
                        onClick={() => saveEdit(tool.name)}
                        className="px-3 py-1 rounded bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-medium"
                      >
                        Save
                      </button>
                      <button
                        disabled={isBusy}
                        onClick={() => resetTool(tool.name)}
                        className="px-3 py-1 rounded bg-zinc-800 hover:bg-red-900/50 text-zinc-300 hover:text-red-200 text-xs"
                      >
                        Reset Default
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        </>
        )}
      </div>
    </div>
  );
}
