import React, { useState, useRef, useEffect, useMemo, useSyncExternalStore } from "react";
import {
  Send,
  User,
  Bot,
  Loader2,
  RefreshCw,
  Mic,
  MicOff,
  Volume2,
  VolumeX,
  PanelLeft,
  PanelRight,
  Plus,
  Pin,
  Trash2,
  Download,
  Copy,
  Shield,
} from "lucide-react";
import { cn } from "@/lib/utils";
import dayjs from "dayjs";
import ProactiveBar from "@/components/ProactiveBar";

interface ChatThreadMeta {
  id: string;
  title: string;
  pinned: boolean;
  messageCount: number;
  lastMessagePreview: string;
  updatedAt: string;
}

type AutonomyLevel = "safe" | "copilot" | "full_auto";

function quickConfidenceBadge(content: string): { label: string; cls: string } {
  const t = content.trim();
  if (!t || t.length < 4) return { label: "⚠️ Uncertain", cls: "text-amber-400 border-amber-500/30 bg-amber-500/10" };
  const fences = (t.match(/```/g) ?? []).length;
  if (fences % 2 !== 0 || /\b(i am not sure|i'm not sure|might be wrong|cannot verify|shayad galat|pata nahi)\b/i.test(t)) {
    return { label: "⚠️ Uncertain", cls: "text-amber-400 border-amber-500/30 bg-amber-500/10" };
  }
  if (/^(?:🚀|🔧|📌|⚡|👁️|🪟|🎵|🤖|🔒|📊|🌤️|✅|📸|🔊|🔉|🔇|☀️)/u.test(t)) {
    return { label: "✅ Verified", cls: "text-emerald-400 border-emerald-500/30 bg-emerald-500/10" };
  }
  return { label: "🟡 Medium", cls: "text-zinc-400 border-zinc-700 bg-zinc-900" };
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: Date | string;
}

const DEFAULT_FALLBACK_MESSAGE: ChatMessage = {
  id: "welcome",
  role: "assistant",
  content: "👋 Hey! Main Creater hoon — tumhara personal AI assistant. Kuch bhi poocho!",
  timestamp: new Date().toISOString(),
};

const emptySubscribe = () => () => {};

const generateUniqueId = () => `msg_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

/**
 * Renders chat text cleanly with clickable Markdown links `[label](https://...)`,
 * bold `**text**`, and wrapped bare URLs so long links never distort the WebUI layout.
 */
function renderFormattedMessage(content: string): React.ReactNode {
  const tokenRegex = /(\[[^\]]+\]\(https?:\/\/[^)\s]+\)|\*\*[^*]+\*\*|https?:\/\/[^\s<>"')]+)/g;
  const parts = content.split(tokenRegex);

  return parts.map((part, idx) => {
    const mdLink = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
    if (mdLink) {
      return (
        <a
          key={idx}
          href={mdLink[2]}
          target="_blank"
          rel="noopener noreferrer"
          className="text-cyan-400 hover:text-cyan-300 underline decoration-cyan-500/40 underline-offset-2 break-words"
        >
          {mdLink[1]}
        </a>
      );
    }
    const boldMatch = part.match(/^\*\*([^*]+)\*\*$/);
    if (boldMatch) {
      return (
        <strong key={idx} className="font-semibold text-zinc-100">
          {boldMatch[1]}
        </strong>
      );
    }
    if (/^https?:\/\/\S+$/.test(part)) {
      return (
        <a
          key={idx}
          href={part}
          target="_blank"
          rel="noopener noreferrer"
          className="text-cyan-400 hover:text-cyan-300 underline decoration-cyan-500/40 underline-offset-2 break-all"
        >
          {part}
        </a>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

export default function ChatInterface({
  appName = "Creater",
  messages,
  setMessages,
  pendingPrompt,
  onConsumePendingPrompt,
}: {
  appName?: string;
  messages: ChatMessage[];
  setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
  pendingPrompt?: string | null;
  onConsumePendingPrompt?: () => void;
}) {
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const isMounted = useSyncExternalStore(emptySubscribe, () => true, () => false);
  const [statusText, setStatusText] = useState("Thinking...");
  const [shouldAutoScroll, setShouldAutoScroll] = useState(true);
  const [sessionId, setSessionId] = useState<string>("default");
  const [voiceMode, setVoiceMode] = useState(false);
  const [isListeningVoice, setIsListeningVoice] = useState(false);
  const [autoSpeak, setAutoSpeak] = useState(true);

  // #12 Multi-Chat Threads
  const [showThreads, setShowThreads] = useState(false);
  const [threads, setThreads] = useState<ChatThreadMeta[]>([]);
  const [threadSearch, setThreadSearch] = useState("");

  // #75 3-Level Autonomy Slider
  const [autonomy, setAutonomy] = useState<AutonomyLevel>("copilot");

  // #63 Split-View Live Canvas
  const [showCanvas, setShowCanvas] = useState(false);
  const [canvasTitle, setCanvasTitle] = useState("Live Canvas");
  const [canvasContent, setCanvasContent] = useState("");

  async function refreshThreads(q?: string) {
    try {
      const url = q ? `/api/threads?q=${encodeURIComponent(q)}` : "/api/threads";
      const res = await fetch(url, { cache: "no-store" });
      const json = await res.json();
      if (json.success && Array.isArray(json.data?.threads)) {
        setThreads(json.data.threads);
      }
    } catch {}
  }

  useEffect(() => {
    fetch("/api/autonomy", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (j.success && j.data?.autonomy?.level) setAutonomy(j.data.autonomy.level);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (showThreads) {
      refreshThreads(threadSearch);
    }
  }, [showThreads]);

  async function changeAutonomy(next: AutonomyLevel) {
    setAutonomy(next);
    try {
      await fetch("/api/autonomy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "set_autonomy", level: next }),
      });
    } catch {}
  }

  async function handleNewThread() {
    try {
      const res = await fetch("/api/threads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "New Chat" }),
      });
      const json = await res.json();
      if (json.success && json.data?.id) {
        setSessionId(json.data.id);
        localStorage.setItem("creater_session_id", json.data.id);
        setMessages([DEFAULT_FALLBACK_MESSAGE]);
        refreshThreads(threadSearch);
      }
    } catch {}
  }

  async function handleSelectThread(tid: string) {
    setSessionId(tid);
    localStorage.setItem("creater_session_id", tid);
    try {
      const res = await fetch(`/api/threads?threadId=${encodeURIComponent(tid)}`, { cache: "no-store" });
      const json = await res.json();
      if (json.success && Array.isArray(json.data?.messages) && json.data.messages.length > 0) {
        setMessages(json.data.messages);
      } else {
        setMessages([DEFAULT_FALLBACK_MESSAGE]);
      }
    } catch {}
  }

  async function handleTogglePinThread(t: ChatThreadMeta) {
    await fetch("/api/threads", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: t.id, pinned: !t.pinned }),
    });
    refreshThreads(threadSearch);
  }

  async function handleDeleteThread(id: string) {
    await fetch(`/api/threads?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    if (sessionId === id) {
      setSessionId("default");
      setMessages([DEFAULT_FALLBACK_MESSAGE]);
    }
    refreshThreads(threadSearch);
  }

  async function handleExportThread(tid: string) {
    try {
      const res = await fetch(`/api/threads?threadId=${encodeURIComponent(tid)}&export=md`);
      const json = await res.json();
      if (json.success && json.data?.markdown) {
        const blob = new Blob([json.data.markdown], { type: "text/markdown;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `creater-${tid}.md`;
        a.click();
        URL.revokeObjectURL(url);
      }
    } catch {}
  }
  
  const isSubmittingRef = useRef(false);
  const recognitionRef = useRef<any>(null);
  const voiceModeRef = useRef(false);
  const autoSpeakRef = useRef(true);

  useEffect(() => {
    voiceModeRef.current = voiceMode;
  }, [voiceMode]);

  useEffect(() => {
    autoSpeakRef.current = autoSpeak;
  }, [autoSpeak]);

  const stopWebSpeech = () => {
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
  };

  const speakWebReply = (rawText: string, onDone?: () => void) => {
    if (typeof window === "undefined" || !("speechSynthesis" in window) || !autoSpeakRef.current) {
      onDone?.();
      return;
    }
    const clean = rawText
      .replace(/```[\s\S]*?```/g, " Code screen par dikha diya hai. ")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/https?:\/\/\S+/g, "")
      .replace(/[`*_#~]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 480);

    if (!clean) {
      onDone?.();
      return;
    }
    stopWebSpeech();
    const utterance = new SpeechSynthesisUtterance(clean);
    utterance.lang = "en-IN";
    utterance.rate = 1.05;
    utterance.onend = () => onDone?.();
    utterance.onerror = () => onDone?.();
    window.speechSynthesis.speak(utterance);
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!pendingPrompt || !pendingPrompt.trim()) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      setInput(pendingPrompt);
      onConsumePendingPrompt?.();
      setTimeout(() => inputRef.current?.focus(), 50);
    });
    return () => {
      active = false;
    };
  }, [pendingPrompt, onConsumePendingPrompt]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      try {
        const savedSession = localStorage.getItem("creater_session_id");
        if (savedSession && savedSession.trim()) {
          setSessionId(savedSession);
        } else {
          const freshSession = `web_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          localStorage.setItem("creater_session_id", freshSession);
          setSessionId(freshSession);
        }
      } catch {
        /* ignore storage access errors */
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const handleScroll = () => {
    if (!scrollRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = scrollRef.current;
    // Enable auto-scroll if the user is close to the bottom (within 150px)
    const isNearBottom = scrollHeight - scrollTop - clientHeight < 150;
    setShouldAutoScroll(isNearBottom);
  };

  // Ensure message list is never empty/null/undefined during render transitions
  const displayMessages = useMemo(
    () => (Array.isArray(messages) && messages.length > 0 ? messages : [DEFAULT_FALLBACK_MESSAGE]),
    [messages]
  );

  // Scroll to bottom smoothly inside rAF (prevents layout-thrashing screen flicker)
  const scrollRafRef = useRef<number | null>(null);
  useEffect(() => {
    if (!shouldAutoScroll) return;
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    });
  }, [displayMessages, isLoading, shouldAutoScroll]);

  // Batched streaming updater (flushes at most every ~45ms to eliminate token-by-token flicker)
  const streamBufferRef = useRef<{ id: string; text: string } | null>(null);
  const streamTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flushStreamBuffer = () => {
    if (streamTimerRef.current) {
      clearTimeout(streamTimerRef.current);
      streamTimerRef.current = null;
    }
    const pending = streamBufferRef.current;
    if (!pending || !pending.text) return;
    const { id, text } = pending;
    streamBufferRef.current = { id, text: "" };
    setMessages((prev) =>
      prev.map((msg) => (msg.id === id ? { ...msg, content: msg.content + text } : msg))
    );
  };

  const handleStreaming = (assistantId: string) => (token: string) => {
    if (!streamBufferRef.current || streamBufferRef.current.id !== assistantId) {
      streamBufferRef.current = { id: assistantId, text: token };
    } else {
      streamBufferRef.current.text += token;
    }
    if (!streamTimerRef.current) {
      streamTimerRef.current = setTimeout(flushStreamBuffer, 45);
    }
  };

  const sendMessageText = async (rawText: string, viaVoice = false) => {
    const trimmed = rawText.trim();
    if (!trimmed || isLoading || isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    
    const userMsg: ChatMessage = {
      id: generateUniqueId(),
      role: "user",
      content: trimmed,
      timestamp: new Date(),
    };
    
    const assistantId = generateUniqueId();
    const assistantMsg: ChatMessage = {
      id: assistantId,
      role: "assistant",
      content: "",
      timestamp: new Date(),
    };

    // Batch message updates to avoid intermediate layout shifts
    setMessages((prev) => [...prev, userMsg, assistantMsg]);
    if (!viaVoice) setInput("");
    setIsLoading(true);
    setShouldAutoScroll(true);

    // Setup dynamic status texts
    setStatusText("Thinking...");
    const t1 = setTimeout(() => setStatusText("Executing..."), 2500);
    const t2 = setTimeout(() => setStatusText("Still working..."), 7500);

    let fullReply = "";
    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: trimmed,
          sessionId,
          channel: viaVoice || voiceModeRef.current ? "voice" : "web",
        }),
      });

      if (!response.ok) {
        const errBody = await response.text().catch(() => "");
        throw new Error(`Chat API error ${response.status}: ${errBody || response.statusText}`);
      }
      if (!response.body) throw new Error("No stream in response");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value);
        fullReply += chunk;
        handleStreaming(assistantId)(chunk);
      }
      flushStreamBuffer();
    } catch (err) {
      // Replace placeholder with a graceful user-friendly error message
      const errMsg = err instanceof Error ? err.message : String(err);
      let friendlyError = "Something went wrong while processing the request.";
      if (errMsg.includes("browser") || errMsg.includes("Could not launch")) {
        friendlyError = "Could not launch requested browser.";
      } else if (errMsg.includes("app") || errMsg.includes("Unable to open")) {
        friendlyError = "Unable to open requested app.";
      }
      fullReply = friendlyError;
      setMessages((prev) =>
        prev.map((msg) =>
          msg.id === assistantId
            ? { ...msg, content: friendlyError }
            : msg
        )
      );
    } finally {
      clearTimeout(t1);
      clearTimeout(t2);
      isSubmittingRef.current = false;
      setIsLoading(false);

      // Persist turn to SQLite Chat Threads (#12)
      const activeTid = sessionId || "default";
      fetch("/api/threads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "append_message",
          threadId: activeTid,
          id: userMsg.id,
          role: "user",
          content: trimmed,
        }),
      })
        .then(() =>
          fullReply
            ? fetch("/api/threads", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  action: "append_message",
                  threadId: activeTid,
                  id: assistantId,
                  role: "assistant",
                  content: fullReply,
                }),
              })
            : null
        )
        .then(() => refreshThreads(threadSearch))
        .catch(() => {});

      if ((viaVoice || voiceModeRef.current) && fullReply) {
        speakWebReply(fullReply, () => {
          if (voiceModeRef.current) {
            startVoiceRecognition();
          }
        });
      }
    }
  };

  const startVoiceRecognition = () => {
    if (typeof window === "undefined" || isSubmittingRef.current) return;
    const SpeechRec =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRec) {
      alert("Speech Recognition is not supported in this browser. Try Chrome or Edge.");
      setVoiceMode(false);
      return;
    }

    stopWebSpeech();
    try {
      recognitionRef.current?.stop();
    } catch {}

    const recognition = new SpeechRec();
    recognition.lang = "en-IN";
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => setIsListeningVoice(true);
    recognition.onend = () => setIsListeningVoice(false);
    recognition.onerror = () => setIsListeningVoice(false);
    recognition.onresult = (event: any) => {
      const transcript = event.results?.[0]?.[0]?.transcript?.trim() || "";
      if (!transcript) return;
      if (/^(?:stop\s+voice|voice\s+off|band\s+kar|exit\s+voice)$/i.test(transcript)) {
        setVoiceMode(false);
        stopWebSpeech();
        return;
      }
      void sendMessageText(transcript, true);
    };

    recognitionRef.current = recognition;
    try {
      recognition.start();
    } catch {
      setIsListeningVoice(false);
    }
  };

  const toggleVoiceMode = () => {
    if (voiceMode) {
      setVoiceMode(false);
      setIsListeningVoice(false);
      stopWebSpeech();
      try {
        recognitionRef.current?.stop();
      } catch {}
    } else {
      setVoiceMode(true);
      startVoiceRecognition();
    }
  };

  const handleSend = async () => {
    await sendMessageText(input, false);
  };

  const handleClearHistory = () => {
    if (confirm("Are you sure you want to clear chat history?")) {
      const nextSession = `web_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      setSessionId(nextSession);
      setMessages([DEFAULT_FALLBACK_MESSAGE]);
      localStorage.removeItem("creater_chat_history");
      localStorage.setItem("creater_session_id", nextSession);
      fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reset", sessionId: nextSession }),
      }).catch(() => {
        /* non-fatal reset notification */
      });
    }
  };

  return (
    <div className="flex flex-col h-full bg-zinc-950 min-w-0">
      {/* Header (solid background — no backdrop-blur flicker on Windows GPUs) */}
      <header className="px-6 py-3.5 border-b border-zinc-800 flex flex-wrap items-center justify-between gap-3 bg-zinc-950 sticky top-0 z-10">
        <div className="flex items-center gap-2.5">
          <button
            onClick={() => setShowThreads((v) => !v)}
            title="Toggle Chat Threads"
            className={cn(
              "p-1.5 rounded-lg border transition-colors",
              showThreads
                ? "bg-cyan-500/20 border-cyan-500/40 text-cyan-300"
                : "bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200"
            )}
          >
            <PanelLeft size={16} />
          </button>
          <div className="w-2.5 h-2.5 rounded-full bg-emerald-500 shadow-[0_0_10px_rgba(16,185,129,0.5)]" />
          <h2 className="text-sm font-bold text-zinc-200 tracking-wide uppercase">Active Session</h2>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* #75 3-Level Autonomy Slider */}
          <div className="flex items-center gap-1 p-1 rounded-lg bg-zinc-900 border border-zinc-800" title="AI Autonomy Level">
            <Shield size={12} className="text-zinc-400 ml-1" />
            {(
              [
                { id: "safe", label: "Safe", active: "bg-emerald-500/20 text-emerald-300" },
                { id: "copilot", label: "Co-Pilot", active: "bg-cyan-500/20 text-cyan-300" },
                { id: "full_auto", label: "Full Auto", active: "bg-amber-500/20 text-amber-300" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                onClick={() => changeAutonomy(opt.id)}
                className={cn(
                  "px-2 py-0.5 rounded text-[11px] font-semibold transition",
                  autonomy === opt.id ? opt.active : "text-zinc-500 hover:text-zinc-300"
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <button
            onClick={() => setShowCanvas((v) => !v)}
            title="Toggle Split-View Live Canvas"
            className={cn(
              "flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-lg border transition-colors",
              showCanvas
                ? "bg-cyan-500/20 border-cyan-500/40 text-cyan-300"
                : "bg-zinc-900 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 border-zinc-800"
            )}
          >
            <PanelRight size={13} />
            <span>Canvas</span>
          </button>

          <button 
            onClick={handleClearHistory}
            className="flex items-center gap-1.5 px-2.5 py-1 bg-zinc-900 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 text-xs font-semibold rounded-lg border border-zinc-800 transition-colors"
            title="Reset conversation session"
          >
            <RefreshCw size={12} />
            <span>Reset</span>
          </button>
        </div>
      </header>

      {/* Live Proactive & Self-Evolution Bar */}
      <ProactiveBar onQuickPrompt={(prompt) => setInput(prompt)} />

      {/* Main Split Body: [Threads Drawer] + [Chat Messages] + [Live Canvas] */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* #12 Multi-Chat Threads Drawer */}
        {showThreads && (
          <aside className="w-64 shrink-0 border-r border-zinc-800 bg-zinc-950/90 flex flex-col p-3 gap-2.5">
            <div className="flex items-center gap-1.5">
              <button
                onClick={handleNewThread}
                className="flex-1 flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold"
              >
                <Plus size={14} /> New Chat
              </button>
            </div>
            <input
              value={threadSearch}
              onChange={(e) => {
                setThreadSearch(e.target.value);
                refreshThreads(e.target.value);
              }}
              placeholder="Search chats..."
              className="px-2.5 py-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-xs text-zinc-200 placeholder:text-zinc-500"
            />
            <div className="flex-1 overflow-y-auto space-y-1.5 pr-1">
              {threads.length === 0 ? (
                <div className="text-[11px] text-zinc-500 p-2">No saved threads yet — start chatting!</div>
              ) : (
                threads.map((t) => (
                  <div
                    key={t.id}
                    className={cn(
                      "p-2 rounded-lg border cursor-pointer transition group",
                      sessionId === t.id
                        ? "bg-cyan-500/15 border-cyan-500/40 text-white"
                        : "bg-zinc-900/60 border-zinc-800/80 text-zinc-300 hover:bg-zinc-900"
                    )}
                    onClick={() => handleSelectThread(t.id)}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-xs font-medium truncate">
                        {t.pinned ? "📌 " : ""}
                        {t.title}
                      </span>
                      <div className="flex items-center gap-1 opacity-70 group-hover:opacity-100" onClick={(e) => e.stopPropagation()}>
                        <button onClick={() => handleTogglePinThread(t)} title="Pin/Unpin" className="p-0.5 hover:text-cyan-300">
                          <Pin size={11} />
                        </button>
                        <button onClick={() => handleExportThread(t.id)} title="Export Markdown" className="p-0.5 hover:text-emerald-300">
                          <Download size={11} />
                        </button>
                        <button onClick={() => handleDeleteThread(t.id)} title="Delete" className="p-0.5 hover:text-red-400">
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>
                    <div className="text-[10px] text-zinc-500 truncate mt-0.5">
                      {t.messageCount} msgs • {t.lastMessagePreview || "Empty"}
                    </div>
                  </div>
                ))
              )}
            </div>
          </aside>
        )}

        {/* Messages Column */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0">
          <div 
            ref={scrollRef} 
            onScroll={handleScroll}
            className="flex-1 overflow-y-auto p-6 space-y-6 min-h-0"
          >
            {displayMessages.map((msg) => {
              const badge = msg.role === "assistant" && msg.content ? quickConfidenceBadge(msg.content) : null;
              return (
                <div
                  key={msg.id}
                  className={cn(
                    "flex gap-3.5 max-w-4xl mx-auto",
                    msg.role === "user" ? "flex-row-reverse" : "flex-row"
                  )}
                >
                  <div
                    className={cn(
                      "w-9 h-9 rounded-xl flex items-center justify-center shrink-0 shadow-lg",
                      msg.role === "user" ? "bg-zinc-800" : "bg-cyan-600"
                    )}
                  >
                    {msg.role === "user" ? <User size={18} className="text-zinc-400" /> : <Bot size={18} className="text-white" />}
                  </div>
                  <div className={cn("flex flex-col gap-1.5 max-w-[85%] min-w-0", msg.role === "user" ? "items-end text-right" : "items-start")}>
                    <div
                      className={cn(
                        "max-w-full px-5 py-3.5 rounded-2xl text-[15px] leading-relaxed shadow-sm whitespace-pre-wrap break-words overflow-x-auto min-h-[44px]",
                        msg.role === "user"
                          ? "bg-zinc-800 text-zinc-200 rounded-tr-none border border-zinc-700"
                          : "bg-zinc-900 text-zinc-200 rounded-tl-none border border-zinc-800"
                      )}
                    >
                      {msg.content === "" && msg.role === "assistant" ? (
                        <div className="flex items-center gap-2 text-zinc-500 italic min-h-[22px]">
                          <Loader2 className="animate-spin" size={14} />
                          <span>{statusText}</span>
                        </div>
                      ) : (
                        renderFormattedMessage(msg.content)
                      )}
                    </div>
                    <div className="flex items-center gap-2 px-1">
                      <span className="text-[10px] font-bold text-zinc-600 uppercase tracking-widest">
                        {isMounted && msg.timestamp ? dayjs(msg.timestamp).format("HH:mm") : null}
                      </span>
                      {badge && (
                        <span className={cn("text-[10px] px-1.5 py-0.5 rounded border", badge.cls)}>
                          {badge.label}
                        </span>
                      )}
                      {msg.role === "assistant" && msg.content.length > 40 && (
                        <button
                          onClick={() => {
                            setCanvasTitle("Creater Output");
                            setCanvasContent(msg.content);
                            setShowCanvas(true);
                          }}
                          className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-900 hover:bg-zinc-800 text-cyan-400 border border-zinc-800"
                        >
                          Open in Canvas
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Input (clean solid border — no GPU-heavy blur glow flicker) */}
          <div className="p-6 pt-0 max-w-5xl mx-auto w-full">
            <div className="relative">
              <div className="flex items-center gap-2 bg-zinc-900 border border-zinc-800 focus-within:border-cyan-500/60 rounded-2xl p-2 shadow-lg transition-colors">
                <input
                  ref={inputRef}
                  type="text"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleSend()}
                  placeholder={isListeningVoice ? "Listening... Bolo bro!" : "Ask me anything... (/boost, /optimize, /goal, @Agent)"}
                  className="flex-1 bg-transparent border-none focus:ring-0 text-zinc-200 px-4 py-3 placeholder:text-zinc-600 font-medium"
                />
                <button
                  type="button"
                  onClick={() => {
                    if (autoSpeak) stopWebSpeech();
                    setAutoSpeak((v) => !v);
                  }}
                  title={autoSpeak ? "Mute voice replies" : "Unmute voice replies"}
                  className="p-3 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-xl transition-all duration-200"
                >
                  {autoSpeak ? <Volume2 size={18} /> : <VolumeX size={18} />}
                </button>
                <button
                  type="button"
                  onClick={toggleVoiceMode}
                  title={voiceMode ? "Stop Voice Mode" : "Start Conversational Voice Mode"}
                  className={cn(
                    "p-3 rounded-xl transition-all duration-200",
                    voiceMode
                      ? isListeningVoice
                        ? "bg-emerald-500 text-white animate-pulse shadow-lg shadow-emerald-500/30"
                        : "bg-purple-600 text-white shadow-lg shadow-purple-500/20"
                      : "bg-zinc-800 hover:bg-zinc-700 text-zinc-300"
                  )}
                >
                  {voiceMode ? <Mic size={18} /> : <MicOff size={18} />}
                </button>
                <button
                  onClick={handleSend}
                  disabled={isLoading || !input.trim()}
                  className="p-3 bg-cyan-500 hover:bg-cyan-400 disabled:bg-zinc-800 disabled:text-zinc-600 text-white rounded-xl transition-all duration-200 shadow-lg shadow-cyan-500/20"
                >
                  <Send size={20} />
                </button>
              </div>
            </div>
            <p className="text-center mt-3 text-[11px] font-bold text-zinc-600 uppercase tracking-[0.2em]">
              Powered by Local Reasoning Engine • {appName}
            </p>
          </div>
        </div>

        {/* #63 Split-View Live Canvas */}
        {showCanvas && (
          <aside className="w-[42%] max-w-xl shrink-0 border-l border-zinc-800 bg-zinc-950 flex flex-col p-4 gap-3">
            <div className="flex items-center justify-between gap-2 border-b border-zinc-800 pb-2.5">
              <input
                value={canvasTitle}
                onChange={(e) => setCanvasTitle(e.target.value)}
                className="bg-transparent text-sm font-bold text-cyan-300 focus:outline-none flex-1"
              />
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => navigator.clipboard?.writeText(canvasContent)}
                  title="Copy Canvas"
                  className="p-1.5 rounded bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800"
                >
                  <Copy size={13} />
                </button>
                <button
                  onClick={() => {
                    const blob = new Blob([canvasContent], { type: "text/markdown;charset=utf-8" });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement("a");
                    a.href = url;
                    a.download = `${canvasTitle.toLowerCase().replace(/\s+/g, "-") || "canvas"}.md`;
                    a.click();
                    URL.revokeObjectURL(url);
                  }}
                  title="Download Markdown"
                  className="p-1.5 rounded bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800"
                >
                  <Download size={13} />
                </button>
                <button
                  onClick={() => {
                    setInput(`Refine this cleanly:\n\n${canvasContent.slice(0, 1200)}`);
                    inputRef.current?.focus();
                  }}
                  className="px-2 py-1 rounded bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-300 text-[11px] font-medium border border-cyan-500/40"
                >
                  Refine in Chat
                </button>
              </div>
            </div>
            <textarea
              value={canvasContent}
              onChange={(e) => setCanvasContent(e.target.value)}
              placeholder="Click 'Open in Canvas' on any Creater reply — or write/edit notes & code right here!"
              className="flex-1 w-full bg-zinc-900/70 border border-zinc-800 rounded-xl p-3.5 font-mono text-xs text-zinc-200 leading-relaxed resize-none focus:outline-none focus:border-cyan-500"
            />
          </aside>
        )}
      </div>
    </div>
  );
}


