"use client";

import React, { useState, useEffect, useCallback, useMemo } from "react";
import {
  Blocks,
  Plus,
  Play,
  MessageSquare,
  Sparkles,
  Trash2,
  Pencil,
  Search,
  Loader2,
  CheckCircle2,
  XCircle,
  Globe,
  Brain,
  Wrench,
  Terminal,
  RefreshCw,
  X,
  ArrowUp,
  ArrowDown,
  Zap,
  Clock,
  Wand2,
  ChevronRight,
} from "lucide-react";
import { cn } from "@/lib/utils";
import dayjs from "dayjs";
import {
  SKILL_TOOL_CATALOG,
  STARTER_SKILL_TEMPLATES,
  type StarterSkillTemplate,
} from "@skills/catalog";

// ─── Types ────────────────────────────────────────────────────────────────────
export interface SkillItem {
  id: string;
  name: string;
  description: string;
  triggers: string[];
  steps: string[];
  fileName: string;
  category?: string;
  source?: "markdown" | "sqlite" | "builtin";
  usageCount?: number;
  lastUsedAt?: string | null;
  createdAt?: string | null;
}

interface LearnedLessonItem {
  id: string;
  domain: string;
  taskPattern: string;
  strategy: string;
  mistakeToAvoid: string;
  successCount: number;
  failCount: number;
  confidence: number;
  promotedSkill: boolean;
  updatedAt: string;
}

interface WebReplaySkillItem {
  id: string;
  domain: string;
  taskPattern: string;
  startUrl: string;
  steps: Array<{
    action: string;
    role: string;
    label: string;
    valueKey?: string;
    literalValue?: string;
  }>;
  successCount: number;
  failCount: number;
  confidence: number;
  updatedAt: string;
}

interface SkillsStats {
  totalSkills: number;
  customSkills: number;
  learnedSkills: number;
  webSkills: number;
  candidatesCount: number;
  totalRuns: number;
}

interface SkillStepRunResult {
  index: number;
  step: string;
  mode: "tool" | "prompt";
  status: "success" | "failed";
  output: string;
  durationMs: number;
  error?: string;
}

interface SkillExecutionReport {
  skillId: string;
  skillName: string;
  success: boolean;
  totalDurationMs: number;
  stepResults: SkillStepRunResult[];
  summary: string;
}

type SkillsTab = "my_skills" | "learned" | "web_replays" | "capabilities";

const CATEGORY_BADGES: Record<string, string> = {
  system: "text-cyan-400 bg-cyan-500/10 border-cyan-500/25",
  filesystem: "text-amber-400 bg-amber-500/10 border-amber-500/25",
  shell: "text-rose-400 bg-rose-500/10 border-rose-500/25",
  developer: "text-violet-400 bg-violet-500/10 border-violet-500/25",
  web: "text-emerald-400 bg-emerald-500/10 border-emerald-500/25",
  productivity: "text-blue-400 bg-blue-500/10 border-blue-500/25",
  learned: "text-fuchsia-400 bg-fuchsia-500/10 border-fuchsia-500/25",
  ai: "text-indigo-400 bg-indigo-500/10 border-indigo-500/25",
  fabric: "text-amber-300 bg-amber-500/10 border-amber-500/25",
  custom: "text-zinc-300 bg-zinc-800/80 border-zinc-700",
};

const SKILL_CATEGORIES = [
  "custom",
  "system",
  "developer",
  "filesystem",
  "web",
  "productivity",
  "shell",
];

// ─── Main Component ───────────────────────────────────────────────────────────
export default function SkillsHub({
  onUseSkillInChat,
}: {
  onUseSkillInChat?: (prompt: string) => void;
}) {
  const [activeSubTab, setActiveSubTab] = useState<SkillsTab>("my_skills");
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [learnedLessons, setLearnedLessons] = useState<LearnedLessonItem[]>([]);
  const [candidates, setCandidates] = useState<LearnedLessonItem[]>([]);
  const [webSkills, setWebSkills] = useState<WebReplaySkillItem[]>([]);
  const [stats, setStats] = useState<SkillsStats>({
    totalSkills: 0,
    customSkills: 0,
    learnedSkills: 0,
    webSkills: 0,
    candidatesCount: 0,
    totalRuns: 0,
  });

  const [isLoading, setIsLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [toast, setToast] = useState<{ type: "success" | "error"; text: string } | null>(null);

  // Runner state
  const [runningSkillId, setRunningSkillId] = useState<string | null>(null);
  const [runReport, setRunReport] = useState<SkillExecutionReport | null>(null);
  const [busyLessonId, setBusyLessonId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Builder Modal state
  const [builderOpen, setBuilderOpen] = useState(false);
  const [editingSkill, setEditingSkill] = useState<SkillItem | null>(null);
  const [formName, setFormName] = useState("");
  const [formCategory, setFormCategory] = useState("custom");
  const [formDescription, setFormDescription] = useState("");
  const [formTriggers, setFormTriggers] = useState("");
  const [formSteps, setFormSteps] = useState<string[]>(["system.info({})"]);
  const [aiPrompt, setAiPrompt] = useState("");
  const [isGenerating, setIsGenerating] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [selectedToolToAdd, setSelectedToolToAdd] = useState(SKILL_TOOL_CATALOG[0]!.id);

  const showToast = useCallback((type: "success" | "error", text: string) => {
    setToast({ type, text });
    setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 3800);
  }, []);

  const fetchSkillsData = useCallback(async () => {
    try {
      const res = await fetch("/api/skills", { method: "GET", cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json?.success && json.data) {
        setSkills(Array.isArray(json.data.skills) ? json.data.skills : []);
        setLearnedLessons(Array.isArray(json.data.learnedLessons) ? json.data.learnedLessons : []);
        setCandidates(Array.isArray(json.data.promotionCandidates) ? json.data.promotionCandidates : []);
        setWebSkills(Array.isArray(json.data.webSkills) ? json.data.webSkills : []);
        if (json.data.stats) setStats(json.data.stats);
      }
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : "Failed to load skills.");
    } finally {
      setIsLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      void fetchSkillsData();
    });
    return () => {
      active = false;
    };
  }, [fetchSkillsData]);

  // ── Builder helpers ──
  const openCreateModal = (initialStep?: string) => {
    setEditingSkill(null);
    setFormName("");
    setFormCategory("custom");
    setFormDescription("");
    setFormTriggers("");
    setFormSteps([initialStep || "system.info({})"]);
    setAiPrompt("");
    setFormError(null);
    setBuilderOpen(true);
  };

  const openEditModal = (skill: SkillItem) => {
    setEditingSkill(skill);
    setFormName(skill.name);
    setFormCategory(skill.category || "custom");
    setFormDescription(skill.description || "");
    setFormTriggers(skill.triggers.join(", "));
    setFormSteps(skill.steps.length > 0 ? [...skill.steps] : [""]);
    setAiPrompt("");
    setFormError(null);
    setBuilderOpen(true);
  };

  const openFromTemplate = (tpl: StarterSkillTemplate) => {
    setEditingSkill(null);
    setFormName(tpl.name);
    setFormCategory(tpl.category);
    setFormDescription(tpl.description);
    setFormTriggers(tpl.triggers.join(", "));
    setFormSteps([...tpl.steps]);
    setAiPrompt("");
    setFormError(null);
    setBuilderOpen(true);
  };

  const handleGenerateWithAI = async () => {
    if (!aiPrompt.trim() || isGenerating) return;
    setIsGenerating(true);
    setFormError(null);
    try {
      const res = await fetch("/api/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "generate", prompt: aiPrompt }),
      });
      const json = await res.json();
      if (json?.success && json.suggestion) {
        const s = json.suggestion;
        setFormName(s.name || "");
        setFormCategory(s.category || "custom");
        setFormDescription(s.description || "");
        setFormTriggers(Array.isArray(s.triggers) ? s.triggers.join(", ") : "");
        setFormSteps(Array.isArray(s.steps) && s.steps.length > 0 ? s.steps : ["system.info({})"]);
        showToast("success", "AI skill draft generated — review & click Save!");
      } else {
        setFormError(json?.error || "Could not generate skill draft.");
      }
    } catch {
      setFormError("Failed to contact AI skill generator.");
    } finally {
      setIsGenerating(false);
    }
  };

  const handleSaveSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedSteps = formSteps.map((s) => s.trim()).filter(Boolean);
    if (!formName.trim()) {
      setFormError("Please enter a skill name.");
      return;
    }
    if (cleanedSteps.length === 0) {
      setFormError("Please add at least one step.");
      return;
    }

    setIsSaving(true);
    setFormError(null);
    try {
      const res = await fetch("/api/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: editingSkill ? "update" : "create",
          id: editingSkill?.id,
          previousFileName: editingSkill?.fileName,
          name: formName.trim(),
          category: formCategory,
          description: formDescription.trim(),
          triggers: formTriggers
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
          steps: cleanedSteps,
        }),
      });
      const json = await res.json();
      if (!json?.success) {
        setFormError(json?.error || "Failed to save skill.");
        return;
      }
      setBuilderOpen(false);
      showToast("success", editingSkill ? `Updated skill "${formName.trim()}"` : `Created skill "${formName.trim()}"`);
      await fetchSkillsData();
    } catch {
      setFormError("Network error while saving skill.");
    } finally {
      setIsSaving(false);
    }
  };

  const handleRunSkill = async (skill: SkillItem) => {
    setRunningSkillId(skill.id);
    setRunReport(null);
    try {
      const res = await fetch("/api/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "run", id: skill.id }),
      });
      const json = await res.json();
      if (json?.success && json.report) {
        setRunReport(json.report as SkillExecutionReport);
        showToast(
          json.report.success ? "success" : "error",
          json.report.success
            ? `Skill "${skill.name}" ran in ${json.report.totalDurationMs}ms`
            : `Skill "${skill.name}" finished with errors`
        );
        await fetchSkillsData();
      } else {
        showToast("error", json?.error || "Failed to execute skill.");
      }
    } catch {
      showToast("error", "Error while running skill.");
    } finally {
      setRunningSkillId(null);
    }
  };

  const handleDeleteSkill = async (id: string, name: string, kind: "skill" | "web" = "skill") => {
    if (!confirm(`Delete "${name}" permanently?`)) return;
    setDeletingId(id);
    try {
      const res = await fetch("/api/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete", id, kind }),
      });
      const json = await res.json();
      if (json?.success) {
        showToast("success", `Deleted "${name}"`);
        await fetchSkillsData();
      } else {
        showToast("error", json?.error || "Could not delete skill.");
      }
    } catch {
      showToast("error", "Failed to delete skill.");
    } finally {
      setDeletingId(null);
    }
  };

  const handlePromoteLesson = async (lesson: LearnedLessonItem) => {
    setBusyLessonId(lesson.id);
    try {
      const res = await fetch("/api/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "promote", lessonId: lesson.id }),
      });
      const json = await res.json();
      if (json?.success) {
        showToast("success", `Promoted lesson to skill "${json.skillName}"`);
        await fetchSkillsData();
      } else {
        showToast("error", json?.error || "Promotion failed.");
      }
    } catch {
      showToast("error", "Failed to promote lesson.");
    } finally {
      setBusyLessonId(null);
    }
  };

  const addToolStepToForm = () => {
    const tool = SKILL_TOOL_CATALOG.find((t) => t.id === selectedToolToAdd);
    if (!tool) return;
    setFormSteps((prev) => [...prev, tool.exampleStep]);
  };

  const moveStep = (index: number, dir: -1 | 1) => {
    setFormSteps((prev) => {
      const target = index + dir;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const temp = copy[index]!;
      copy[index] = copy[target]!;
      copy[target] = temp;
      return copy;
    });
  };

  // ── Filtered datasets ──
  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredSkills = useMemo(() => {
    if (!normalizedQuery) return skills;
    return skills.filter(
      (s) =>
        s.name.toLowerCase().includes(normalizedQuery) ||
        s.description.toLowerCase().includes(normalizedQuery) ||
        (s.category || "").toLowerCase().includes(normalizedQuery) ||
        s.triggers.some((t) => t.toLowerCase().includes(normalizedQuery)) ||
        s.steps.some((st) => st.toLowerCase().includes(normalizedQuery))
    );
  }, [skills, normalizedQuery]);

  const filteredLessons = useMemo(() => {
    if (!normalizedQuery) return learnedLessons;
    return learnedLessons.filter(
      (l) =>
        l.domain.toLowerCase().includes(normalizedQuery) ||
        l.taskPattern.toLowerCase().includes(normalizedQuery) ||
        l.strategy.toLowerCase().includes(normalizedQuery)
    );
  }, [learnedLessons, normalizedQuery]);

  const filteredWebSkills = useMemo(() => {
    if (!normalizedQuery) return webSkills;
    return webSkills.filter(
      (w) =>
        w.domain.toLowerCase().includes(normalizedQuery) ||
        w.taskPattern.toLowerCase().includes(normalizedQuery) ||
        w.startUrl.toLowerCase().includes(normalizedQuery)
    );
  }, [webSkills, normalizedQuery]);

  const filteredCapabilities = useMemo(() => {
    if (!normalizedQuery) return SKILL_TOOL_CATALOG;
    return SKILL_TOOL_CATALOG.filter(
      (t) =>
        t.id.toLowerCase().includes(normalizedQuery) ||
        t.label.toLowerCase().includes(normalizedQuery) ||
        t.category.toLowerCase().includes(normalizedQuery) ||
        t.description.toLowerCase().includes(normalizedQuery)
    );
  }, [normalizedQuery]);

  const parsedTriggerPreview = useMemo(
    () =>
      formTriggers
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    [formTriggers]
  );

  return (
    <div className="flex flex-col h-full bg-zinc-950 p-8 space-y-6 overflow-hidden">
      {/* Header */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-4 shrink-0">
        <div>
          <h2 className="text-2xl font-bold text-white flex items-center gap-3">
            <Blocks className="text-cyan-400" size={28} />
            Skills Studio
          </h2>
          <p className="text-zinc-500 text-sm mt-1 font-medium uppercase tracking-widest">
            View, Build, AI-Generate &amp; Run Reusable Assistant Skills
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <StatBadge icon={<Zap size={13} />} label="Skills" value={skills.length} color="cyan" />
          <StatBadge icon={<Brain size={13} />} label="Ready" value={candidates.length} color="violet" />
          <StatBadge icon={<Globe size={13} />} label="Web" value={webSkills.length} color="emerald" />
          <StatBadge icon={<Play size={13} />} label="Runs" value={stats.totalRuns} color="amber" />

          <button
            type="button"
            onClick={() => {
              setIsLoading(true);
              void fetchSkillsData();
            }}
            className="p-2.5 bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-400 hover:text-white rounded-xl transition-colors"
            title="Refresh skills"
          >
            <RefreshCw size={16} className={cn(isLoading && "animate-spin")} />
          </button>

          <button
            type="button"
            onClick={() => openCreateModal()}
            className="flex items-center gap-2 px-5 py-2.5 bg-cyan-500 hover:bg-cyan-400 text-white rounded-xl font-bold text-sm transition-all shadow-lg shadow-cyan-500/20"
          >
            <Plus size={17} />
            Create Skill
          </button>
        </div>
      </div>

      {/* Toast Notification */}
      {toast && (
        <div
          className={cn(
            "shrink-0 flex items-center justify-between gap-3 px-4 py-2.5 rounded-2xl border text-xs font-semibold",
            toast.type === "success"
              ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-300"
              : "bg-rose-500/10 border-rose-500/30 text-rose-300"
          )}
        >
          <div className="flex items-center gap-2">
            {toast.type === "success" ? <CheckCircle2 size={15} /> : <XCircle size={15} />}
            <span>{toast.text}</span>
          </div>
          <button type="button" onClick={() => setToast(null)} className="opacity-70 hover:opacity-100">
            <X size={14} />
          </button>
        </div>
      )}

      {/* Live Execution Output Drawer */}
      {runReport && (
        <div className="shrink-0 bg-zinc-900/90 border border-cyan-500/30 rounded-3xl p-5 space-y-3 shadow-2xl max-h-72 overflow-y-auto">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              {runReport.success ? (
                <CheckCircle2 size={18} className="text-emerald-400" />
              ) : (
                <XCircle size={18} className="text-rose-400" />
              )}
              <span className="text-sm font-bold text-white">
                Execution Output: {runReport.skillName}
              </span>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-widest bg-zinc-800 text-zinc-400">
                {runReport.totalDurationMs}ms
              </span>
            </div>
            <div className="flex items-center gap-2">
              {onUseSkillInChat && (
                <button
                  type="button"
                  onClick={() => onUseSkillInChat(`/skill ${runReport.skillName}`)}
                  className="px-3 py-1 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/30 text-cyan-300 text-xs font-semibold transition-colors"
                >
                  Open in Chat
                </button>
              )}
              <button
                type="button"
                onClick={() => setRunReport(null)}
                className="p-1 text-zinc-500 hover:text-white"
                title="Close output"
              >
                <X size={16} />
              </button>
            </div>
          </div>

          <div className="space-y-2">
            {runReport.stepResults.map((stepRes) => (
              <div
                key={stepRes.index}
                className="rounded-2xl border border-zinc-800 bg-zinc-950/80 p-3 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    {stepRes.status === "success" ? (
                      <CheckCircle2 size={14} className="text-emerald-400 shrink-0" />
                    ) : (
                      <XCircle size={14} className="text-rose-400 shrink-0" />
                    )}
                    <span className="px-1.5 py-0.5 rounded bg-zinc-800 text-[10px] font-bold uppercase text-zinc-400">
                      {stepRes.mode}
                    </span>
                    <code className="text-cyan-300 font-mono text-[11px] truncate">{stepRes.step}</code>
                  </div>
                  <span className="text-[10px] text-zinc-500 shrink-0">{stepRes.durationMs}ms</span>
                </div>
                <pre className="text-[11px] text-zinc-300 font-mono whitespace-pre-wrap break-words bg-zinc-900/60 rounded-xl p-2.5 max-h-36 overflow-y-auto">
                  {stepRes.status === "success" ? stepRes.output : stepRes.error || "Step failed"}
                </pre>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Sub-Tabs & Search */}
      <div className="flex flex-col lg:flex-row gap-4 items-center shrink-0">
        <div className="flex flex-wrap gap-1 p-1 bg-zinc-900/80 border border-zinc-800 rounded-2xl w-full lg:w-fit">
          {(
            [
              { id: "my_skills", label: `⚡ My Skills (${skills.length})` },
              { id: "learned", label: `🧠 Auto-Learned (${learnedLessons.length})` },
              { id: "web_replays", label: `🌐 Web Replays (${webSkills.length})` },
              { id: "capabilities", label: `🛠️ Tool Catalog (${SKILL_TOOL_CATALOG.length})` },
            ] as Array<{ id: SkillsTab; label: string }>
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveSubTab(t.id)}
              className={cn(
                "px-4 py-2 rounded-xl text-xs font-bold uppercase tracking-wider transition-all",
                activeSubTab === t.id
                  ? "bg-zinc-800 text-white shadow-lg"
                  : "text-zinc-500 hover:text-zinc-300"
              )}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="relative flex-1 w-full">
          <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-zinc-500" size={17} />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search skills, triggers, tools, or learned patterns..."
            className="w-full bg-zinc-900 border border-zinc-800 rounded-2xl py-2.5 pl-11 pr-4 text-zinc-200 outline-none focus:ring-2 focus:ring-cyan-500/20 font-medium text-sm placeholder:text-zinc-600"
          />
        </div>
      </div>

      {/* Main Content Area */}
      <div className="flex-1 min-h-0 overflow-y-auto pr-1 space-y-8">
        {isLoading ? (
          <div className="flex flex-col items-center justify-center h-64 space-y-4">
            <Loader2 className="animate-spin text-cyan-500" size={32} />
            <p className="text-zinc-500 font-bold uppercase tracking-widest text-xs">
              Loading Skills Registry...
            </p>
          </div>
        ) : activeSubTab === "my_skills" ? (
          <>
            {/* Saved Skills Grid */}
            {filteredSkills.length === 0 ? (
              <div className="bg-zinc-900/30 border border-zinc-800 border-dashed rounded-3xl p-10 text-center space-y-4">
                <Blocks className="mx-auto text-zinc-700" size={40} />
                <div>
                  <h3 className="text-lg font-bold text-white">No matching skills yet</h3>
                  <p className="text-sm text-zinc-500 mt-1">
                    Build your first custom skill manually, generate one with AI, or install a starter template below!
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => openCreateModal()}
                  className="inline-flex items-center gap-2 px-5 py-2.5 bg-cyan-500 hover:bg-cyan-400 text-white rounded-xl font-bold text-sm transition-all"
                >
                  <Plus size={16} />
                  Build First Skill
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 gap-5">
                {filteredSkills.map((skill) => {
                  const cat = (skill.category || "custom").toLowerCase();
                  const badgeStyle = CATEGORY_BADGES[cat] || CATEGORY_BADGES.custom;
                  const isRunning = runningSkillId === skill.id;
                  const primaryTrigger = skill.triggers[0] || `/skill ${skill.name}`;

                  return (
                    <div
                      key={skill.id}
                      className="bg-zinc-900/50 border border-zinc-800 hover:border-zinc-700 rounded-3xl p-5 flex flex-col justify-between gap-4 transition-all group"
                    >
                      <div className="space-y-3">
                        {/* Card Top Row */}
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span
                              className={cn(
                                "px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-widest border",
                                badgeStyle
                              )}
                            >
                              {cat}
                            </span>
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-zinc-800/80 text-zinc-500">
                              {skill.source === "sqlite"
                                ? "SQLite"
                                : skill.source === "builtin"
                                  ? "Built-in"
                                  : "Markdown"}
                            </span>
                          </div>

                          <div className="flex items-center gap-1 opacity-70 group-hover:opacity-100 transition-opacity">
                            <button
                              type="button"
                              onClick={() => openEditModal(skill)}
                              className="p-1.5 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-white transition-colors"
                              title="Edit skill"
                            >
                              <Pencil size={14} />
                            </button>
                            {skill.source !== "builtin" && (
                              <button
                                type="button"
                                disabled={deletingId === skill.id}
                                onClick={() => handleDeleteSkill(skill.id, skill.name, "skill")}
                                className="p-1.5 rounded-lg hover:bg-rose-500/15 text-zinc-400 hover:text-rose-400 transition-colors"
                                title="Delete skill"
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </div>
                        </div>

                        {/* Title & Description */}
                        <div>
                          <h3 className="text-lg font-bold text-white leading-snug">{skill.name}</h3>
                          <p className="text-xs text-zinc-400 mt-1 leading-relaxed">
                            {skill.description || "Custom reusable workflow skill."}
                          </p>
                        </div>

                        {/* Triggers */}
                        {skill.triggers.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {skill.triggers.map((tr, idx) => (
                              <span
                                key={`${skill.id}_tr_${idx}`}
                                className="px-2.5 py-0.5 rounded-lg bg-zinc-950 border border-zinc-800 text-[11px] font-medium text-cyan-300/90"
                              >
                                “{tr}”
                              </span>
                            ))}
                          </div>
                        )}

                        {/* Steps Preview */}
                        <div className="bg-zinc-950/70 border border-zinc-800/80 rounded-2xl p-3 space-y-1.5">
                          <div className="flex items-center justify-between text-[10px] font-black uppercase tracking-widest text-zinc-500">
                            <span className="flex items-center gap-1">
                              <Terminal size={11} />
                              Steps ({skill.steps.length})
                            </span>
                            <span className="flex items-center gap-1 font-semibold normal-case tracking-normal">
                              <Clock size={10} />
                              {skill.usageCount ?? 0} runs
                            </span>
                          </div>
                          <div className="space-y-1 max-h-28 overflow-y-auto pr-1">
                            {skill.steps.map((step, i) => (
                              <div key={i} className="flex items-start gap-2 text-[11px] font-mono text-zinc-300">
                                <span className="text-zinc-600 shrink-0">{i + 1}.</span>
                                <span className="break-all">{step}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      </div>

                      {/* Card Footer Actions */}
                      <div className="flex items-center gap-2 pt-2 border-t border-zinc-800/70">
                        <button
                          type="button"
                          disabled={isRunning}
                          onClick={() => handleRunSkill(skill)}
                          className="flex-1 flex items-center justify-center gap-2 py-2.5 px-3 bg-cyan-500 hover:bg-cyan-400 disabled:opacity-60 text-white rounded-xl font-bold text-xs transition-all shadow-lg shadow-cyan-500/15"
                        >
                          {isRunning ? (
                            <Loader2 size={14} className="animate-spin" />
                          ) : (
                            <Play size={14} className="fill-white" />
                          )}
                          {isRunning ? "Running..." : "Run Now"}
                        </button>

                        {onUseSkillInChat && (
                          <button
                            type="button"
                            onClick={() => onUseSkillInChat(primaryTrigger)}
                            className="flex items-center justify-center gap-1.5 py-2.5 px-3.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded-xl font-bold text-xs transition-colors"
                            title={`Send "${primaryTrigger}" to Chat`}
                          >
                            <MessageSquare size={14} />
                            Use in Chat
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Starter Skill Templates Section */}
            <div className="space-y-3 pt-2">
              <div className="flex items-center justify-between px-1">
                <div className="flex items-center gap-2">
                  <Sparkles size={15} className="text-amber-400" />
                  <h3 className="text-xs font-black text-zinc-400 uppercase tracking-widest">
                    Ready-to-Build Starter Templates
                  </h3>
                </div>
                <span className="text-[11px] text-zinc-500">Click any template to customize &amp; save</span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
                {STARTER_SKILL_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.name}
                    type="button"
                    onClick={() => openFromTemplate(tpl)}
                    className="text-left bg-zinc-900/35 hover:bg-zinc-900/80 border border-zinc-800/80 hover:border-cyan-500/40 rounded-2xl p-4 space-y-2 transition-all group"
                  >
                    <div className="flex items-center justify-between">
                      <span
                        className={cn(
                          "px-2 py-0.5 rounded-full text-[9px] font-black uppercase tracking-widest border",
                          CATEGORY_BADGES[tpl.category] || CATEGORY_BADGES.custom
                        )}
                      >
                        {tpl.category}
                      </span>
                      <ChevronRight
                        size={14}
                        className="text-zinc-600 group-hover:text-cyan-400 group-hover:translate-x-0.5 transition-all"
                      />
                    </div>
                    <p className="text-sm font-bold text-white">{tpl.name}</p>
                    <p className="text-xs text-zinc-500 line-clamp-2">{tpl.description}</p>
                    <p className="text-[10px] font-bold text-cyan-400/80 uppercase tracking-wider pt-1">
                      {tpl.steps.length} steps • Customize &amp; Save
                    </p>
                  </button>
                ))}
              </div>
            </div>
          </>
        ) : activeSubTab === "learned" ? (
          <div className="space-y-6">
            {/* Promotion Candidates Highlight */}
            {candidates.length > 0 && (
              <div className="space-y-3">
                <h3 className="text-xs font-black text-fuchsia-400 uppercase tracking-widest flex items-center gap-2 px-1">
                  <Sparkles size={14} />
                  Ready to Promote to Permanent Skills ({candidates.length})
                </h3>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  {candidates.map((lesson) => (
                    <div
                      key={lesson.id}
                      className="bg-fuchsia-500/5 border border-fuchsia-500/30 rounded-2xl p-5 flex items-start justify-between gap-4"
                    >
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="px-2 py-0.5 rounded-full bg-fuchsia-500/15 text-fuchsia-300 text-[10px] font-black uppercase">
                            {lesson.domain}
                          </span>
                          <span className="text-[11px] text-emerald-400 font-bold">
                            {lesson.successCount}✓ / {lesson.failCount}✗
                          </span>
                        </div>
                        <p className="text-sm font-bold text-white">{lesson.taskPattern}</p>
                        <p className="text-xs text-zinc-400">{lesson.strategy}</p>
                      </div>
                      <button
                        type="button"
                        disabled={busyLessonId === lesson.id}
                        onClick={() => handlePromoteLesson(lesson)}
                        className="shrink-0 px-3.5 py-2 rounded-xl bg-fuchsia-500 hover:bg-fuchsia-400 disabled:opacity-60 text-white text-xs font-bold transition-colors"
                      >
                        {busyLessonId === lesson.id ? "Saving..." : "Promote to Skill"}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* All Learned Playbook Entries */}
            {filteredLessons.length === 0 ? (
              <div className="bg-zinc-900/30 border border-zinc-800 border-dashed rounded-3xl p-10 text-center space-y-2">
                <Brain className="mx-auto text-zinc-700" size={38} />
                <p className="text-base font-bold text-white">No self-learned playbook lessons yet</p>
                <p className="text-xs text-zinc-500 max-w-md mx-auto">
                  As you give Creater real tasks in Chat (files, apps, browser, commands), it automatically learns winning strategies &amp; mistakes to avoid here.
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {filteredLessons.map((lesson) => (
                  <div
                    key={lesson.id}
                    className="bg-zinc-900/50 border border-zinc-800 rounded-2xl p-5 space-y-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="px-2.5 py-0.5 rounded-full bg-zinc-800 text-cyan-400 text-[10px] font-black uppercase tracking-wider">
                        {lesson.domain}
                      </span>
                      <div className="flex items-center gap-2 text-[11px]">
                        <span className="text-emerald-400 font-bold">{lesson.successCount}✓</span>
                        <span className="text-rose-400 font-bold">{lesson.failCount}✗</span>
                        <span className="text-zinc-500">{Math.round(lesson.confidence * 100)}% conf</span>
                        {lesson.promotedSkill && (
                          <span className="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-400 text-[10px] font-bold">
                            Promoted
                          </span>
                        )}
                      </div>
                    </div>
                    <p className="text-sm font-bold text-white">{lesson.taskPattern}</p>
                    <p className="text-xs text-zinc-300 leading-relaxed">
                      <strong className="text-zinc-500 uppercase text-[10px] mr-1">Works:</strong>
                      {lesson.strategy}
                    </p>
                    {lesson.mistakeToAvoid && (
                      <p className="text-xs text-amber-300/90 leading-relaxed">
                        <strong className="text-amber-500 uppercase text-[10px] mr-1">Avoid:</strong>
                        {lesson.mistakeToAvoid}
                      </p>
                    )}
                    {!lesson.promotedSkill && (
                      <div className="pt-2">
                        <button
                          type="button"
                          disabled={busyLessonId === lesson.id}
                          onClick={() => handlePromoteLesson(lesson)}
                          className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-cyan-300 text-xs font-bold transition-colors"
                        >
                          {busyLessonId === lesson.id ? "Promoting..." : "Promote to Reusable Skill"}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : activeSubTab === "web_replays" ? (
          filteredWebSkills.length === 0 ? (
            <div className="bg-zinc-900/30 border border-zinc-800 border-dashed rounded-3xl p-10 text-center space-y-2">
              <Globe className="mx-auto text-zinc-700" size={38} />
              <p className="text-base font-bold text-white">No recorded Web Replay skills yet</p>
              <p className="text-xs text-zinc-500 max-w-md mx-auto">
                When Creater completes a multi-step browser workflow, it records semantic DOM anchors here for instant 0-LLM replay next time.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              {filteredWebSkills.map((ws) => (
                <div
                  key={ws.id}
                  className="bg-zinc-900/50 border border-zinc-800 rounded-3xl p-5 space-y-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/10 border border-emerald-500/25 text-emerald-400 text-[10px] font-black uppercase tracking-widest">
                        {ws.domain}
                      </span>
                      <h3 className="text-base font-bold text-white mt-2">{ws.taskPattern}</h3>
                      {ws.startUrl && (
                        <p className="text-[11px] text-zinc-500 truncate max-w-md">{ws.startUrl}</p>
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={deletingId === ws.id}
                      onClick={() => handleDeleteSkill(ws.id, ws.taskPattern, "web")}
                      className="p-1.5 rounded-lg hover:bg-rose-500/15 text-zinc-500 hover:text-rose-400"
                      title="Delete web replay skill"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>

                  <div className="flex items-center gap-3 text-xs text-zinc-400">
                    <span className="text-emerald-400 font-bold">{ws.successCount}✓</span>
                    <span className="text-rose-400 font-bold">{ws.failCount}✗</span>
                    <span>{Math.round(ws.confidence * 100)}% confidence</span>
                    <span className="text-zinc-600">•</span>
                    <span>{dayjs(ws.updatedAt).format("MMM D, HH:mm")}</span>
                  </div>

                  <div className="bg-zinc-950/70 border border-zinc-800/80 rounded-2xl p-3 space-y-1 max-h-32 overflow-y-auto">
                    {ws.steps.map((st, idx) => (
                      <div key={idx} className="text-[11px] font-mono text-zinc-300 flex gap-2">
                        <span className="text-zinc-600">{idx + 1}.</span>
                        <span className="text-emerald-400">{st.action}</span>
                        <span className="text-zinc-400">[{st.role}]</span>
                        <span className="truncate">“{st.label}”</span>
                      </div>
                    ))}
                  </div>

                  {onUseSkillInChat && (
                    <button
                      type="button"
                      onClick={() => onUseSkillInChat(`${ws.taskPattern} on ${ws.domain}`)}
                      className="w-full py-2 px-3 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-colors"
                    >
                      <MessageSquare size={14} />
                      Replay via Chat
                    </button>
                  )}
                </div>
              ))}
            </div>
          )
        ) : (
          /* Built-in Tool Capabilities Catalog */
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {filteredCapabilities.map((tool) => {
              const badgeStyle = CATEGORY_BADGES[tool.category] || CATEGORY_BADGES.custom;
              return (
                <div
                  key={tool.id}
                  className="bg-zinc-900/50 border border-zinc-800 hover:border-zinc-700 rounded-2xl p-5 flex flex-col justify-between gap-3 transition-all"
                >
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={cn(
                          "px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-widest border",
                          badgeStyle
                        )}
                      >
                        {tool.category}
                      </span>
                      <code className="text-[11px] font-mono text-cyan-400">{tool.id}</code>
                    </div>
                    <h4 className="text-sm font-bold text-white">{tool.label}</h4>
                    <p className="text-xs text-zinc-400 leading-relaxed">{tool.description}</p>
                    <div className="bg-zinc-950 border border-zinc-800/80 rounded-xl px-3 py-2 text-[11px] font-mono text-zinc-400 break-all">
                      {tool.exampleStep}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => openCreateModal(tool.exampleStep)}
                    className="w-full py-2 px-3 rounded-xl bg-zinc-800 hover:bg-cyan-500/20 hover:text-cyan-300 border border-zinc-700 hover:border-cyan-500/40 text-zinc-300 text-xs font-bold flex items-center justify-center gap-1.5 transition-all"
                  >
                    <Plus size={14} />
                    Build Skill with this Tool
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* ─── Create / Edit Skill Builder Modal ─────────────────────────────────── */}
      {builderOpen && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-zinc-950 border border-zinc-800 rounded-3xl w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden shadow-2xl">
            {/* Modal Header */}
            <div className="px-6 py-5 border-b border-zinc-800 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-cyan-500/15 border border-cyan-500/30 flex items-center justify-center text-cyan-400">
                  <Wrench size={18} />
                </div>
                <div>
                  <h3 className="text-lg font-bold text-white">
                    {editingSkill ? `Edit Skill: ${editingSkill.name}` : "Create New Skill"}
                  </h3>
                  <p className="text-xs text-zinc-500">
                    Generate with AI or compose multi-step tool &amp; prompt workflows
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setBuilderOpen(false)}
                className="p-2 text-zinc-500 hover:text-white rounded-xl hover:bg-zinc-900"
              >
                <X size={18} />
              </button>
            </div>

            {/* Modal Body */}
            <form onSubmit={handleSaveSkill} className="flex-1 overflow-y-auto p-6 space-y-6">
              {/* AI Generator Helper */}
              <div className="bg-gradient-to-br from-cyan-500/10 via-zinc-900/70 to-purple-500/10 border border-cyan-500/25 rounded-2xl p-4 space-y-3">
                <div className="flex items-center gap-2 text-xs font-bold text-cyan-300 uppercase tracking-wider">
                  <Wand2 size={14} />
                  <span>AI Skill Architect (Optional)</span>
                </div>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={aiPrompt}
                    onChange={(e) => setAiPrompt(e.target.value)}
                    placeholder='e.g. "PC ka CPU RAM check karo aur active reminders dikhao"'
                    className="flex-1 bg-zinc-950/90 border border-zinc-800 rounded-xl px-3.5 py-2.5 text-sm text-zinc-200 outline-none focus:border-cyan-500/60 placeholder:text-zinc-600"
                  />
                  <button
                    type="button"
                    disabled={isGenerating || !aiPrompt.trim()}
                    onClick={handleGenerateWithAI}
                    className="px-4 py-2.5 bg-cyan-500 hover:bg-cyan-400 disabled:opacity-50 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-2 shrink-0 transition-all"
                  >
                    {isGenerating ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
                    {isGenerating ? "Generating..." : "Generate Draft"}
                  </button>
                </div>
              </div>

              {formError && (
                <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs font-semibold">
                  {formError}
                </div>
              )}

              {/* Name & Category */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div className="sm:col-span-2 space-y-1.5">
                  <label className="text-xs font-bold text-zinc-400 uppercase tracking-wider">
                    Skill Name *
                  </label>
                  <input
                    type="text"
                    required
                    value={formName}
                    onChange={(e) => setFormName(e.target.value)}
                    placeholder="e.g. Morning Dev Briefing"
                    className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-4 py-2.5 text-sm text-white outline-none focus:border-cyan-500/60"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-zinc-400 uppercase tracking-wider">
                    Category
                  </label>
                  <select
                    value={formCategory}
                    onChange={(e) => setFormCategory(e.target.value)}
                    className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-3.5 py-2.5 text-sm text-zinc-200 outline-none focus:border-cyan-500/60"
                  >
                    {SKILL_CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c.charAt(0).toUpperCase() + c.slice(1)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Description */}
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-zinc-400 uppercase tracking-wider">
                  Description
                </label>
                <input
                  type="text"
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  placeholder="What does this skill do when triggered?"
                  className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-4 py-2.5 text-sm text-zinc-200 outline-none focus:border-cyan-500/60"
                />
              </div>

              {/* Triggers */}
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-zinc-400 uppercase tracking-wider">
                  Chat Trigger Phrases (comma-separated)
                </label>
                <input
                  type="text"
                  value={formTriggers}
                  onChange={(e) => setFormTriggers(e.target.value)}
                  placeholder="e.g. morning briefing, dev pulse, check pc health"
                  className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-4 py-2.5 text-sm text-zinc-200 outline-none focus:border-cyan-500/60"
                />
                {parsedTriggerPreview.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {parsedTriggerPreview.map((t, idx) => (
                      <span
                        key={idx}
                        className="px-2 py-0.5 rounded-lg bg-cyan-500/10 border border-cyan-500/25 text-cyan-300 text-[11px] font-medium"
                      >
                        “{t}”
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* Steps Builder */}
              <div className="space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <label className="text-xs font-bold text-zinc-400 uppercase tracking-wider">
                    Execution Steps ({formSteps.length}) *
                  </label>
                  <div className="flex items-center gap-2">
                    <select
                      value={selectedToolToAdd}
                      onChange={(e) => setSelectedToolToAdd(e.target.value)}
                      className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-1.5 text-xs text-zinc-300 outline-none max-w-[220px]"
                    >
                      {SKILL_TOOL_CATALOG.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.id} — {t.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={addToolStepToForm}
                      className="px-3 py-1.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-cyan-300 text-xs font-bold flex items-center gap-1 shrink-0"
                    >
                      <Plus size={13} />
                      Add Tool
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  {formSteps.map((step, idx) => (
                    <div key={idx} className="flex items-center gap-2">
                      <span className="w-6 text-center text-xs font-bold text-zinc-500 shrink-0">
                        {idx + 1}.
                      </span>
                      <input
                        type="text"
                        value={step}
                        onChange={(e) => {
                          const val = e.target.value;
                          setFormSteps((prev) => prev.map((s, i) => (i === idx ? val : s)));
                        }}
                        placeholder='e.g. system.info({}) or prompt: Summarize my day'
                        className="flex-1 bg-zinc-900 border border-zinc-800 rounded-xl px-3.5 py-2 text-xs font-mono text-zinc-200 outline-none focus:border-cyan-500/60"
                      />
                      <button
                        type="button"
                        onClick={() => moveStep(idx, -1)}
                        disabled={idx === 0}
                        className="p-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-white disabled:opacity-30"
                        title="Move up"
                      >
                        <ArrowUp size={13} />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveStep(idx, 1)}
                        disabled={idx === formSteps.length - 1}
                        className="p-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-white disabled:opacity-30"
                        title="Move down"
                      >
                        <ArrowDown size={13} />
                      </button>
                      <button
                        type="button"
                        onClick={() => setFormSteps((prev) => prev.filter((_, i) => i !== idx))}
                        disabled={formSteps.length <= 1}
                        className="p-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-rose-400 disabled:opacity-30"
                        title="Remove step"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ))}
                </div>

                <button
                  type="button"
                  onClick={() => setFormSteps((prev) => [...prev, "prompt: "])}
                  className="text-xs font-semibold text-cyan-400 hover:text-cyan-300 flex items-center gap-1"
                >
                  <Plus size={13} />
                  Add AI Prompt Step
                </button>
              </div>

              {/* Footer Buttons */}
              <div className="pt-4 border-t border-zinc-800 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setBuilderOpen(false)}
                  className="px-5 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-400 hover:text-white text-sm font-bold transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  className="px-6 py-2.5 rounded-xl bg-cyan-500 hover:bg-cyan-400 disabled:opacity-60 text-white text-sm font-bold flex items-center gap-2 transition-all shadow-lg shadow-cyan-500/20"
                >
                  {isSaving && <Loader2 size={15} className="animate-spin" />}
                  {editingSkill ? "Save Changes" : "Create Skill"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

function StatBadge({
  icon,
  label,
  value,
  color,
}: {
  icon: React.ReactNode;
  label: string;
  value: number;
  color: "cyan" | "violet" | "emerald" | "amber";
}) {
  const colors: Record<string, string> = {
    cyan: "text-cyan-400 bg-cyan-400/10 border-cyan-400/20",
    violet: "text-violet-400 bg-violet-400/10 border-violet-400/20",
    emerald: "text-emerald-400 bg-emerald-400/10 border-emerald-400/20",
    amber: "text-amber-400 bg-amber-400/10 border-amber-400/20",
  };
  return (
    <div
      className={cn(
        "flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-[10px] font-black uppercase tracking-widest",
        colors[color]
      )}
    >
      {icon}
      <span>{value}</span>
      <span className="opacity-60">{label}</span>
    </div>
  );
}
