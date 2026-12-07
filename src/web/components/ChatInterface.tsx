import React, { useState, useRef, useEffect, useMemo, useSyncExternalStore } from "react";
import { Send, User, Bot, Sparkles, Loader2, RefreshCw, Mic, MicOff, Volume2, VolumeX } from "lucide-react";
import { cn } from "@/lib/utils";
import dayjs from "dayjs";
import ProactiveBar from "@/components/ProactiveBar";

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

  // Scroll to bottom when messages or loading state changes (if auto-scroll is allowed)
  useEffect(() => {
    if (scrollRef.current && shouldAutoScroll) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [displayMessages, isLoading, shouldAutoScroll]);

  // Helper for token streaming updates
  const handleStreaming = (assistantId: string) => (token: string) => {
    setMessages((prev) =>
      prev.map((msg) =>
        msg.id === assistantId ? { ...msg, content: msg.content + token } : msg
      )
    );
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
      {/* Header */}
      <header className="px-8 py-4 border-b border-zinc-800 flex items-center justify-between bg-zinc-950/50 backdrop-blur-xl sticky top-0 z-10">
        <div className="flex items-center gap-3">
          <div className="w-3 h-3 rounded-full bg-emerald-500 shadow-[0_0_10px_rgba(16,185,129,0.5)]" />
          <h2 className="text-sm font-bold text-zinc-200 tracking-wide uppercase">Active Session</h2>
        </div>
        <div className="flex items-center gap-4">
          <button 
            onClick={handleClearHistory}
            className="flex items-center gap-1.5 px-3 py-1 bg-zinc-900 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 text-xs font-semibold rounded-lg border border-zinc-800 transition-colors"
            title="Reset conversation session"
          >
            <RefreshCw size={12} />
            <span>Reset</span>
          </button>
          <div className="flex items-center gap-2 px-3 py-1 bg-zinc-900 rounded-full border border-zinc-800">
            <Sparkles size={14} className="text-yellow-500" />
            <span className="text-xs font-semibold text-zinc-400">Cloud + Local AI</span>
          </div>
        </div>
      </header>

      {/* Live Proactive & Self-Evolution Bar */}
      <ProactiveBar onQuickPrompt={(prompt) => setInput(prompt)} />

      {/* Messages */}
      <div 
        ref={scrollRef} 
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto p-8 space-y-8 min-h-0"
      >
        {displayMessages.map((msg) => (
          <div
            key={msg.id}
            className={cn(
              "flex gap-4 max-w-4xl mx-auto",
              msg.role === "user" ? "flex-row-reverse" : "flex-row"
            )}
          >
            <div
              className={cn(
                "w-10 h-10 rounded-xl flex items-center justify-center shrink-0 shadow-lg",
                msg.role === "user" ? "bg-zinc-800" : "bg-cyan-600"
              )}
            >
              {msg.role === "user" ? <User size={20} className="text-zinc-400" /> : <Bot size={20} className="text-white" />}
            </div>
            <div className={cn("flex flex-col gap-1.5 max-w-[85%]", msg.role === "user" ? "items-end text-right" : "items-start")}>
              <div
                className={cn(
                  "px-5 py-3.5 rounded-2xl text-[15px] leading-relaxed shadow-sm whitespace-pre-wrap break-words min-h-[44px]",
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
                  msg.content
                )}
              </div>
              <span className="text-[10px] font-bold text-zinc-600 uppercase tracking-widest px-1 min-h-[15px]">
                {isMounted && msg.timestamp ? dayjs(msg.timestamp).format("HH:mm") : null}
              </span>
            </div>
          </div>
        ))}
      </div>

      {/* Input */}
      <div className="p-8 pt-0 max-w-5xl mx-auto w-full">
        <div className="relative group">
          <div className="absolute -inset-1 bg-gradient-to-r from-cyan-500 to-purple-600 rounded-2xl blur opacity-25 group-focus-within:opacity-50 transition duration-1000 group-hover:duration-200" />
          <div className="relative flex items-center gap-2 bg-zinc-900 border border-zinc-800 rounded-2xl p-2 shadow-2xl">
            <input
              ref={inputRef}
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleSend()}
              placeholder={isListeningVoice ? "Listening... Bolo bro!" : "Ask me anything..."}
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
        <p className="text-center mt-4 text-[11px] font-bold text-zinc-600 uppercase tracking-[0.2em]">
          Powered by Local Reasoning Engine • {appName}
        </p>
      </div>
    </div>
  );
}


