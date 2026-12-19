"use client";

import React, { useEffect, useState } from "react";
import {
  Settings as SettingsIcon,
  Shield,
  Bell,
  Lock,
  Eye,
  Save,
  Check,
  Key
} from "lucide-react";
import { getSettingsAction, updateSettingsAction } from "@/app/actions";

export default function Settings() {
  const [isSaving, setIsSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [llmProvider, setLlmProvider] = useState("local");
  const [defaultModel, setDefaultModel] = useState("Auto-Routing (Smart)");
  const [safetyMode, setSafetyMode] = useState("Strict");
  const [proactive, setProactive] = useState(true);

  const [anthropicApiKey, setAnthropicApiKey] = useState("");
  const [openaiApiKey, setOpenaiApiKey] = useState("");
  const [geminiApiKey, setGeminiApiKey] = useState("");
  const [deepseekApiKey, setDeepseekApiKey] = useState("");
  const [grokApiKey, setGrokApiKey] = useState("");
  const [keysConfigured, setKeysConfigured] = useState({
    anthropic: false,
    openai: false,
    gemini: false,
    deepseek: false,
    grok: false,
  });

  useEffect(() => {
    let active = true;
    getSettingsAction().then((res) => {
      if (!active || !res.success || !res.data) return;
      setLlmProvider(res.data.llmProvider || "local");
      setDefaultModel(res.data.defaultModel || "Auto-Routing (Smart)");
      const sm = res.data.safetyMode || "strict";
      setSafetyMode(sm.charAt(0).toUpperCase() + sm.slice(1));
      setProactive(Boolean(res.data.proactive));
      setKeysConfigured(res.data.keysConfigured);
    });
    return () => {
      active = false;
    };
  }, []);

  const handleSave = async () => {
    setIsSaving(true);
    setSaveError(null);
    const res = await updateSettingsAction({
      llmProvider,
      defaultModel,
      safetyMode: safetyMode.toLowerCase(),
      proactive,
      anthropicApiKey: anthropicApiKey || undefined,
      openaiApiKey: openaiApiKey || undefined,
      geminiApiKey: geminiApiKey || undefined,
      deepseekApiKey: deepseekApiKey || undefined,
      grokApiKey: grokApiKey || undefined,
    });
    setIsSaving(false);
    if (res.success) {
      setSaved(true);
      setKeysConfigured((prev) => ({
        anthropic: prev.anthropic || Boolean(anthropicApiKey.trim()),
        openai: prev.openai || Boolean(openaiApiKey.trim()),
        gemini: prev.gemini || Boolean(geminiApiKey.trim()),
        deepseek: prev.deepseek || Boolean(deepseekApiKey.trim()),
        grok: prev.grok || Boolean(grokApiKey.trim()),
      }));
      setAnthropicApiKey("");
      setOpenaiApiKey("");
      setGeminiApiKey("");
      setDeepseekApiKey("");
      setGrokApiKey("");
      setTimeout(() => setSaved(false), 2000);
    } else {
      setSaveError(res.error || "Failed to save settings");
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-8 space-y-8 bg-zinc-950">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-bold text-white flex items-center gap-3">
            <SettingsIcon className="text-zinc-400" size={28} />
            Assistant Settings
          </h2>
          <p className="text-zinc-500 text-sm mt-1 font-medium uppercase tracking-widest">
            Configure AI Personality, Cloud Providers & System Safety
          </p>
        </div>
        <div className="flex items-center gap-3">
          {saveError && <span className="text-xs text-rose-400 font-medium">{saveError}</span>}
          <button
            onClick={handleSave}
            disabled={isSaving}
            className="flex items-center gap-2 px-6 py-2.5 bg-cyan-500 hover:bg-cyan-400 disabled:opacity-60 text-white rounded-xl font-bold text-sm transition-all shadow-lg shadow-cyan-500/20"
          >
            {saved ? (
              <Check size={18} />
            ) : isSaving ? (
              <div className="animate-spin h-4 w-4 border-2 border-white/30 border-t-white rounded-full" />
            ) : (
              <Save size={18} />
            )}
            {saved ? "Saved" : isSaving ? "Saving..." : "Save Changes"}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 max-w-6xl">
        {/* Proactive Features */}
        <SettingsGroup icon={<Bell size={18} />} title="Proactive Intelligence">
          <ToggleItem
            label="Proactive Scheduler & Briefings"
            description="Receive daily digests, deadline reminders, and health alerts."
            checked={proactive}
            onChange={setProactive}
          />
          <ToggleItem label="Health Alerts" description="Battery, late-night, and usage warnings." defaultChecked />
          <ToggleItem label="Memory Synthesis" description="Periodically clean and summarize past conversations." />
        </SettingsGroup>

        {/* Safety & Tools */}
        <SettingsGroup icon={<Shield size={18} />} title="Safety & Permissions">
          <SelectItem
            label="Safety Mode"
            value={safetyMode}
            onChange={setSafetyMode}
            options={["Strict", "Moderate", "Permissive"]}
            description="Control how much verification tools require."
          />
          <ToggleItem label="Shell Confirmation" description="Ask before running sensitive bash commands." defaultChecked />
          <ToggleItem label="Auto-Skill Generation" description="Allow AI to suggest new skills from patterns." defaultChecked />
        </SettingsGroup>

        {/* Interface & Models */}
        <SettingsGroup icon={<Eye size={18} />} title="Models & Cloud Routing">
          <SelectItem
            label="LLM Provider Mode"
            value={llmProvider}
            onChange={setLlmProvider}
            options={["local", "cloud", "anthropic", "openai", "gemini", "deepseek", "grok"]}
            description="Use 'cloud' for automatic cloud AI routing, or pick a specific provider / local Ollama."
          />
          <SelectItem
            label="Global Model Override"
            value={defaultModel}
            onChange={setDefaultModel}
            options={[
              "Auto-Routing (Smart)",
              "claude-3-5-sonnet-20241022",
              "claude-sonnet-4-20250514",
              "gpt-4o",
              "gpt-4.1",
              "gemini-2.5-flash",
              "gemini-1.5-pro",
              "deepseek-chat",
              "grok-beta",
              "qwen3:4b",
              "qwen3:4b",
              "qwen2.5:3b",
              "qwen2.5:7b",
            ]}
            description="Force a specific model for all tasks (TUI & Web). Auto uses FAST for quick tasks, PRIMARY for complex."
          />
          <ToggleItem label="Hinglish Support" description="Enable natural Hindi+English mixed responses." defaultChecked />
        </SettingsGroup>

        {/* API Keys (Multi-LLM) */}
        <SettingsGroup icon={<Key size={18} />} title="Cloud Providers (Multi-LLM)">
          <InputItem
            label="Anthropic API Key"
            placeholder={keysConfigured.anthropic ? "Configured (enter new key to replace)" : "sk-ant-..."}
            type="password"
            value={anthropicApiKey}
            onChange={setAnthropicApiKey}
            configured={keysConfigured.anthropic}
            description="Required for Claude models."
          />
          <InputItem
            label="OpenAI API Key"
            placeholder={keysConfigured.openai ? "Configured (enter new key to replace)" : "sk-proj-..."}
            type="password"
            value={openaiApiKey}
            onChange={setOpenaiApiKey}
            configured={keysConfigured.openai}
            description="Required for GPT-4o / GPT-4.1 models."
          />
          <InputItem
            label="Gemini API Key"
            placeholder={keysConfigured.gemini ? "Configured (enter new key to replace)" : "AIza..."}
            type="password"
            value={geminiApiKey}
            onChange={setGeminiApiKey}
            configured={keysConfigured.gemini}
            description="Required for Gemini models."
          />
          <InputItem
            label="DeepSeek API Key"
            placeholder={keysConfigured.deepseek ? "Configured (enter new key to replace)" : "sk-..."}
            type="password"
            value={deepseekApiKey}
            onChange={setDeepseekApiKey}
            configured={keysConfigured.deepseek}
            description="Required for DeepSeek Chat / Coder."
          />
          <InputItem
            label="Grok (xAI) API Key"
            placeholder={keysConfigured.grok ? "Configured (enter new key to replace)" : "xai-..."}
            type="password"
            value={grokApiKey}
            onChange={setGrokApiKey}
            configured={keysConfigured.grok}
            description="Required for Grok models."
          />
        </SettingsGroup>

        {/* Privacy */}
        <SettingsGroup icon={<Lock size={18} />} title="Privacy & Storage">
          <div className="p-4 bg-zinc-900/50 border border-zinc-800 rounded-2xl flex items-center justify-between">
            <div>
              <p className="text-sm font-bold text-zinc-200">Local-First Storage</p>
              <p className="text-xs text-zinc-500 mt-0.5">All data & keys stay persisted locally in SQLite.</p>
            </div>
            <span className="px-2 py-1 bg-emerald-500/10 text-emerald-500 text-[9px] font-black uppercase tracking-widest border border-emerald-500/20 rounded">
              Active
            </span>
          </div>
          <button
            onClick={() => {
              localStorage.removeItem("creater_chat_history");
              window.location.reload();
            }}
            className="w-full py-3 bg-zinc-900 border border-zinc-800 hover:border-rose-500/50 hover:text-rose-500 rounded-2xl text-zinc-500 text-xs font-bold uppercase tracking-widest transition-all"
          >
            Clear Local Cache
          </button>
        </SettingsGroup>
      </div>
    </div>
  );
}

function SettingsGroup({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 px-1">
        <div className="text-zinc-500">{icon}</div>
        <h3 className="text-xs font-bold text-zinc-400 uppercase tracking-widest">{title}</h3>
      </div>
      <div className="bg-zinc-900/30 border border-zinc-800/50 rounded-3xl p-6 space-y-6">{children}</div>
    </div>
  );
}

function ToggleItem({
  label,
  description,
  defaultChecked = false,
  checked,
  onChange,
}: {
  label: string;
  description: string;
  defaultChecked?: boolean;
  checked?: boolean;
  onChange?: (val: boolean) => void;
}) {
  const inputProps =
    checked !== undefined && onChange
      ? { checked, onChange: (e: React.ChangeEvent<HTMLInputElement>) => onChange(e.target.checked) }
      : { defaultChecked };

  return (
    <div className="flex items-center justify-between group">
      <div className="space-y-0.5">
        <p className="text-sm font-semibold text-zinc-200 group-hover:text-white transition-colors">{label}</p>
        <p className="text-xs text-zinc-500">{description}</p>
      </div>
      <label className="relative inline-flex items-center cursor-pointer">
        <input type="checkbox" {...inputProps} className="sr-only peer" />
        <div className="w-11 h-6 bg-zinc-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-zinc-400 after:border-zinc-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-cyan-500 peer-checked:after:bg-white"></div>
      </label>
    </div>
  );
}

function SelectItem({
  label,
  options,
  description,
  value,
  onChange,
}: {
  label: string;
  options: string[];
  description: string;
  value: string;
  onChange: (val: string) => void;
}) {
  return (
    <div className="space-y-2.5">
      <div className="flex justify-between">
        <p className="text-sm font-semibold text-zinc-200">{label}</p>
        <p className="text-xs text-zinc-500 italic">Persisted</p>
      </div>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-4 py-2.5 text-sm text-zinc-300 outline-none focus:border-cyan-500/50 transition-all appearance-none cursor-pointer font-medium"
      >
        {options.map((opt) => (
          <option key={opt} value={opt}>
            {opt}
          </option>
        ))}
      </select>
      <p className="text-[11px] text-zinc-600 font-medium">{description}</p>
    </div>
  );
}

function InputItem({
  label,
  placeholder,
  type = "text",
  description,
  value,
  onChange,
  configured,
}: {
  label: string;
  placeholder: string;
  type?: string;
  description: string;
  value: string;
  onChange: (val: string) => void;
  configured?: boolean;
}) {
  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between">
        <p className="text-sm font-semibold text-zinc-200">{label}</p>
        {configured && (
          <span className="px-2 py-0.5 bg-emerald-500/10 text-emerald-400 text-[10px] font-bold uppercase tracking-wider border border-emerald-500/20 rounded">
            Configured
          </span>
        )}
      </div>
      <input
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-4 py-2.5 text-sm text-zinc-300 outline-none focus:border-cyan-500/50 transition-all font-medium placeholder:text-zinc-600"
      />
      <p className="text-[11px] text-zinc-600 font-medium">{description}</p>
    </div>
  );
}
