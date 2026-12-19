"use client";

import { useState, useEffect, useSyncExternalStore } from "react";
import Sidebar from "@/components/Sidebar";
import ChatInterface, { type ChatMessage } from "@/components/ChatInterface";
import SkillsHub from "@/components/SkillsHub";
import MemoryExplorer from "@/components/MemoryExplorer";
import Analytics from "@/components/Analytics";
import Settings from "@/components/Settings";
import AgentsHub from "@/components/AgentsHub";
import PowerToolsManager from "@/components/PowerToolsManager";
import CuaControlBar from "@/components/CuaControlBar";

const DEFAULT_MESSAGE: ChatMessage = {
  id: "welcome",
  role: "assistant",
  content: "👋 Hey! Main Creater hoon — tumhara personal AI assistant. Kuch bhi poocho!",
  timestamp: new Date().toISOString(),
};

const emptySubscribe = () => () => {};

export default function Home() {
  const [activeTab, setActiveTab] = useState("Chat");
  // Keep visited tabs mounted (display:none when inactive) so switching tabs is 0ms instant with zero reload!
  const [visitedTabs, setVisitedTabs] = useState<Record<string, boolean>>({ Chat: true });
  const [messages, setMessages] = useState<ChatMessage[]>([DEFAULT_MESSAGE]);
  const [pendingChatPrompt, setPendingChatPrompt] = useState<string | null>(null);
  const mounted = useSyncExternalStore(emptySubscribe, () => true, () => false);

  const handleSelectTab = (tab: string) => {
    setVisitedTabs((prev) => (prev[tab] ? prev : { ...prev, [tab]: true }));
    setActiveTab(tab);
  };

  // Synchronize from localStorage asynchronously after client mount
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      try {
        const saved = localStorage.getItem("creater_chat_history");
        if (saved) {
          const parsed = JSON.parse(saved) as unknown;
          if (Array.isArray(parsed) && parsed.length > 0) {
            setMessages(parsed as ChatMessage[]);
          }
        }
      } catch (err) {
        console.error("Failed to load initial chat history:", err);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  // Debounced localStorage save (1200ms so streaming tokens never thrash disk/main thread)
  useEffect(() => {
    if (!mounted || messages.length <= 1) return;
    const timer = setTimeout(() => {
      try {
        localStorage.setItem("creater_chat_history", JSON.stringify(messages.slice(-50)));
      } catch (err) {
        console.error("Failed to save chat history:", err);
      }
    }, 1200);
    return () => clearTimeout(timer);
  }, [messages, mounted]);

  const sendPromptToChat = (prompt: string) => {
    setPendingChatPrompt(prompt);
    handleSelectTab("Chat");
  };

  return (
    <main className="flex min-h-screen bg-zinc-950 text-zinc-200 selection:bg-cyan-500/30">
      <Sidebar activeTab={activeTab} setActiveTab={handleSelectTab} />

      <div className="flex-1 flex flex-col h-screen overflow-hidden min-w-0 relative">
        <CuaControlBar />
        {/* Chat */}
        <div className={activeTab === "Chat" ? "flex-1 flex flex-col min-h-0 min-w-0" : "hidden"}>
          <ChatInterface
            appName="Creater"
            messages={messages}
            setMessages={setMessages}
            pendingPrompt={pendingChatPrompt}
            onConsumePendingPrompt={() => setPendingChatPrompt(null)}
          />
        </div>

        {/* Skills */}
        {visitedTabs["Skills"] && (
          <div className={activeTab === "Skills" ? "flex-1 flex flex-col min-h-0 overflow-y-auto" : "hidden"}>
            <SkillsHub onUseSkillInChat={sendPromptToChat} />
          </div>
        )}

        {/* Agents */}
        {visitedTabs["Agents"] && (
          <div className={activeTab === "Agents" ? "flex-1 overflow-y-auto" : "hidden"}>
            <AgentsHub onUseInChat={sendPromptToChat} />
          </div>
        )}

        {/* Power Tools */}
        {visitedTabs["Power Tools"] && (
          <div className={activeTab === "Power Tools" ? "flex-1 overflow-y-auto" : "hidden"}>
            <PowerToolsManager onUseInChat={sendPromptToChat} />
          </div>
        )}

        {/* Memory */}
        {visitedTabs["Memory"] && (
          <div className={activeTab === "Memory" ? "flex-1 flex flex-col min-h-0 overflow-y-auto" : "hidden"}>
            <MemoryExplorer />
          </div>
        )}

        {/* Analytics */}
        {visitedTabs["Analytics"] && (
          <div className={activeTab === "Analytics" ? "flex-1 flex flex-col min-h-0 overflow-y-auto" : "hidden"}>
            <Analytics />
          </div>
        )}

        {/* Settings */}
        {visitedTabs["Settings"] && (
          <div className={activeTab === "Settings" ? "flex-1 flex flex-col min-h-0 overflow-y-auto" : "hidden"}>
            <Settings />
          </div>
        )}
      </div>
    </main>
  );
}
