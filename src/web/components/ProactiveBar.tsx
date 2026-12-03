"use client";

import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  Bell,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";

interface ProactiveFeedItem {
  id: string;
  category: "system" | "reminder" | "evolution" | "suggestion";
  severity: "warning" | "info" | "evolution";
  title: string;
  detail: string;
  actionType?: "promote_skill" | "quick_prompt" | "run_optimizer";
  lessonId?: string;
  quickPrompt?: string;
}

interface RecentLessonSummary {
  id: string;
  domain: string;
  taskPattern: string;
  strategy: string;
  successCount: number;
  failCount: number;
  promotedSkill: boolean;
}

interface ProactivePayload {
  items: ProactiveFeedItem[];
  stats: {
    learnedLessonsCount: number;
    skillCandidatesCount: number;
    activeRemindersCount: number;
    recentLessons: RecentLessonSummary[];
  };
}

export default function ProactiveBar({
  onQuickPrompt,
}: {
  onQuickPrompt: (prompt: string) => void;
}) {
  const [data, setData] = useState<ProactivePayload | null>(null);
  const [dismissedIds, setDismissedIds] = useState<string[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const fetchProactive = async (signal?: AbortSignal) => {
    try {
      const res = await fetch("/api/proactive", {
        method: "GET",
        cache: "no-store",
        signal,
      });
      if (!res.ok) return;
      const json = await res.json();
      if (json?.success) {
        setData({
          items: Array.isArray(json.items) ? json.items : [],
          stats: json.stats ?? {
            learnedLessonsCount: 0,
            skillCandidatesCount: 0,
            activeRemindersCount: 0,
            recentLessons: [],
          },
        });
      }
    } catch {
      /* ignore transient polling/abort errors */
    }
  };

  useEffect(() => {
    let mounted = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;

    const scheduleNext = () => {
      if (!mounted) return;
      timer = setTimeout(poll, 30000);
    };

    const poll = async () => {
      if (!mounted) return;
      if (typeof document !== "undefined" && document.hidden) {
        scheduleNext();
        return;
      }
      controller = new AbortController();
      await fetchProactive(controller.signal);
      controller = null;
      scheduleNext();
    };

    poll();
    return () => {
      mounted = false;
      if (timer) clearTimeout(timer);
      controller?.abort();
    };
  }, []);

  const visibleItems = (data?.items ?? []).filter((item) => !dismissedIds.includes(item.id));
  const lessonsCount = data?.stats.learnedLessonsCount ?? 0;

  const handleAction = async (item: ProactiveFeedItem) => {
    if (item.actionType === "quick_prompt" && item.quickPrompt) {
      onQuickPrompt(item.quickPrompt);
      return;
    }

    if (item.actionType === "promote_skill" && typeof item.lessonId === "string") {
      setBusyId(item.id);
      try {
        const res = await fetch("/api/proactive", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "promote_skill", lessonId: item.lessonId }),
        });
        const json = await res.json();
        if (json?.success) {
          setFeedback(`Saved reusable skill: ${json.skillName || "promoted"}`);
          setDismissedIds((prev) => [...prev, item.id]);
          await fetchProactive();
        } else {
          setFeedback(json?.error || "Could not save skill.");
        }
      } catch {
        setFeedback("Failed to save skill.");
      } finally {
        setBusyId(null);
      }
      return;
    }

    if (item.actionType === "run_optimizer") {
      setBusyId(item.id);
      try {
        const res = await fetch("/api/proactive", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "run_optimizer" }),
        });
        const json = await res.json();
        if (json?.success) {
          setFeedback(`Self-optimizer ran (${json.applied} lesson(s) saved).`);
          setDismissedIds((prev) => [...prev, item.id]);
          await fetchProactive();
        }
      } catch {
        setFeedback("Optimizer run failed.");
      } finally {
        setBusyId(null);
      }
    }
  };

  if (!data) return null;

  // Compact status strip showing Self-Evolution & Proactive health without cluttering chat
  return (
    <div className="border-b border-zinc-800/80 bg-zinc-950/80 px-8 py-2">
      <div className="max-w-5xl mx-auto flex flex-col gap-2">
        <div className="flex items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-3 flex-wrap">
            <span className="inline-flex items-center gap-1.5 text-cyan-400 font-semibold">
              <Brain size={13} />
              <span>Self-Evolution: {lessonsCount} {lessonsCount === 1 ? "lesson" : "lessons"} learned</span>
            </span>
            {visibleItems.length > 0 && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/10 border border-amber-500/30 text-amber-300 font-semibold">
                <Bell size={11} />
                <span>{visibleItems.length} proactive {visibleItems.length === 1 ? "alert" : "alerts"}</span>
              </span>
            )}
            {feedback && (
              <span className="inline-flex items-center gap-1 text-emerald-400 font-medium">
                <CheckCircle2 size={12} />
                <span>{feedback}</span>
              </span>
            )}
          </div>

          {(visibleItems.length > 0 || lessonsCount > 0) && (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="inline-flex items-center gap-1 text-zinc-400 hover:text-zinc-200 transition-colors font-medium"
            >
              <span>{expanded ? "Hide feed" : visibleItems.length > 0 ? "View alerts" : "View playbook"}</span>
              {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>
          )}
        </div>

        {/* Always show top high-priority warning inline if collapsed */}
        {!expanded && visibleItems.length > 0 && (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/90 px-3.5 py-2">
            <div className="flex items-center gap-2.5 min-w-0">
              {visibleItems[0]!.severity === "warning" ? (
                <AlertTriangle size={14} className="text-amber-400 shrink-0" />
              ) : visibleItems[0]!.severity === "evolution" ? (
                <Sparkles size={14} className="text-cyan-400 shrink-0" />
              ) : (
                <Bell size={14} className="text-indigo-400 shrink-0" />
              )}
              <div className="truncate text-xs">
                <span className="font-semibold text-zinc-200 mr-2">{visibleItems[0]!.title}</span>
                <span className="text-zinc-400">{visibleItems[0]!.detail}</span>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {visibleItems[0]!.actionType && (
                <button
                  type="button"
                  disabled={busyId === visibleItems[0]!.id}
                  onClick={() => handleAction(visibleItems[0]!)}
                  className="px-2.5 py-1 rounded-lg bg-cyan-600/20 hover:bg-cyan-600/30 border border-cyan-500/40 text-cyan-300 text-[11px] font-semibold transition-colors"
                >
                  {visibleItems[0]!.actionType === "promote_skill"
                    ? "Save as Skill"
                    : visibleItems[0]!.actionType === "run_optimizer"
                      ? "Optimize"
                      : "Ask Creater"}
                </button>
              )}
              <button
                type="button"
                onClick={() => setDismissedIds((prev) => [...prev, visibleItems[0]!.id])}
                className="p-1 text-zinc-500 hover:text-zinc-300"
                title="Dismiss"
              >
                <X size={13} />
              </button>
            </div>
          </div>
        )}

        {/* Expanded feed + learned playbook preview */}
        {expanded && (
          <div className="space-y-2 pb-1">
            {visibleItems.map((item) => (
              <div
                key={item.id}
                className={cn(
                  "flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2 text-xs",
                  item.severity === "warning"
                    ? "border-amber-500/30 bg-amber-500/5"
                    : item.severity === "evolution"
                      ? "border-cyan-500/30 bg-cyan-500/5"
                      : "border-zinc-800 bg-zinc-900/90"
                )}
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  {item.severity === "warning" ? (
                    <AlertTriangle size={14} className="text-amber-400 shrink-0 mt-0.5" />
                  ) : item.severity === "evolution" ? (
                    <Sparkles size={14} className="text-cyan-400 shrink-0 mt-0.5" />
                  ) : (
                    <Bell size={14} className="text-indigo-400 shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <div className="font-semibold text-zinc-200">{item.title}</div>
                    <div className="text-zinc-400 break-words">{item.detail}</div>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {item.actionType && (
                    <button
                      type="button"
                      disabled={busyId === item.id}
                      onClick={() => handleAction(item)}
                      className="px-2.5 py-1 rounded-lg bg-cyan-600/20 hover:bg-cyan-600/30 border border-cyan-500/40 text-cyan-300 text-[11px] font-semibold transition-colors"
                    >
                      {item.actionType === "promote_skill"
                        ? "Save as Skill"
                        : item.actionType === "run_optimizer"
                          ? "Optimize"
                          : "Ask Creater"}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setDismissedIds((prev) => [...prev, item.id])}
                    className="p-1 text-zinc-500 hover:text-zinc-300"
                    title="Dismiss"
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>
            ))}

            {data.stats.recentLessons.length > 0 && (
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 px-3.5 py-2.5 text-xs">
                <div className="flex items-center gap-1.5 text-zinc-300 font-semibold mb-1.5">
                  <Wrench size={12} className="text-cyan-400" />
                  <span>Recent Learned Playbook Entries</span>
                </div>
                <div className="space-y-1">
                  {data.stats.recentLessons.map((lesson) => (
                    <div key={lesson.id} className="flex items-center justify-between gap-2 text-[11px] text-zinc-400">
                      <span className="truncate">
                        <strong className="text-zinc-300">[{lesson.domain}]</strong> {lesson.strategy}
                      </span>
                      <span className="shrink-0 text-zinc-500">
                        {lesson.successCount}✓/{lesson.failCount}✗{lesson.promotedSkill ? " • Skill" : ""}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
