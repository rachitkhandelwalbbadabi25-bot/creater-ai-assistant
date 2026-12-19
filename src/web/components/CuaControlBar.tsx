"use client";

import React, { useEffect, useState } from "react";

type ApprovalPreset = "only_when_it_matters" | "every_action" | "never";

interface CuaControlState {
  aborted: boolean;
  approvalPreset: ApprovalPreset;
  isRecording: boolean;
  recordedStepsCount: number;
  numberedElements: Array<{ index: number; type: string; name: string }>;
}

export default function CuaControlBar() {
  const [state, setState] = useState<CuaControlState>({
    aborted: false,
    approvalPreset: "only_when_it_matters",
    isRecording: false,
    recordedStepsCount: 0,
    numberedElements: [],
  });
  const [clickNum, setClickNum] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/cua/control", { cache: "no-store" })
      .then((r) => r.json())
      .then((json) => {
        if (active && json?.success && json.data) setState(json.data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  async function send(payload: Record<string, unknown>) {
    setBusy(true);
    try {
      const res = await fetch("/api/cua/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (json?.data) setState(json.data);
      setFeedback(json?.success ? json.message || "OK" : json?.error || "Failed");
      setTimeout(() => setFeedback(null), 2800);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "Error");
      setTimeout(() => setFeedback(null), 2800);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 bg-zinc-950/95 border-b border-zinc-800/80 text-xs shrink-0">
      <span
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-semibold ${
          state.aborted
            ? "bg-red-500/20 text-red-300 border border-red-500/40"
            : "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
        }`}
      >
        {state.aborted ? "🛑 ABORTED" : "🟢 CUA READY"}
      </span>

      <button
        disabled={busy}
        onClick={() => send({ action: state.aborted ? "reset" : "abort" })}
        title="Double-Esc also triggers Emergency Stop anywhere in Windows"
        className={`px-2.5 py-1 rounded-md font-semibold text-white transition ${
          state.aborted ? "bg-emerald-600 hover:bg-emerald-500" : "bg-red-600 hover:bg-red-500"
        }`}
      >
        {state.aborted ? "Resume" : "Stop (2×Esc)"}
      </button>

      <select
        disabled={busy}
        value={state.approvalPreset}
        onChange={(e) => send({ action: "set_preset", preset: e.target.value as ApprovalPreset })}
        className="px-2 py-1 rounded-md bg-zinc-900 border border-zinc-700 text-zinc-200 focus:outline-none focus:border-cyan-500"
        title="Ask-Before safety preset"
      >
        <option value="only_when_it_matters">Ask: Risky only</option>
        <option value="every_action">Ask: Every action</option>
        <option value="never">Ask: Never</option>
      </select>

      <button
        disabled={busy}
        onClick={() => send({ action: "show_numbers" })}
        className="px-2.5 py-1 rounded-md bg-cyan-600 hover:bg-cyan-500 text-white font-medium transition"
      >
        🔢 Numbers ({state.numberedElements.length})
      </button>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          const n = Number(clickNum);
          if (n > 0) send({ action: "click_number", number: n });
        }}
        className="inline-flex items-center gap-1"
      >
        <input
          value={clickNum}
          onChange={(e) => setClickNum(e.target.value)}
          placeholder="#"
          className="w-12 px-1.5 py-1 rounded-md bg-zinc-900 border border-zinc-700 text-zinc-100 text-center focus:outline-none focus:border-cyan-500"
        />
        <button
          type="submit"
          disabled={busy || !clickNum.trim()}
          className="px-2 py-1 rounded-md bg-zinc-800 hover:bg-zinc-700 text-zinc-200 disabled:opacity-40"
        >
          Click
        </button>
      </form>

      <button
        disabled={busy}
        onClick={() => send({ action: state.isRecording ? "record_stop" : "record_start" })}
        className={`px-2.5 py-1 rounded-md font-medium text-white transition ${
          state.isRecording ? "bg-amber-600 hover:bg-amber-500" : "bg-indigo-600 hover:bg-indigo-500"
        }`}
      >
        {state.isRecording ? `💾 Save (${state.recordedStepsCount})` : "⏺ Record"}
      </button>

      {feedback && (
        <span className="ml-auto text-[11px] text-cyan-300 truncate max-w-[260px]">{feedback}</span>
      )}
    </div>
  );
}
