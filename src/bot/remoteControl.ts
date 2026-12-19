// ════════════════════════════════════════════════════════════════════════════════
// src/bot/remoteControl.ts — Phone-to-Laptop Remote Control Command Router
// Works seamlessly over Telegram (anywhere on 4G/5G) or Tailscale Web UI so you
// can inspect laptop RAM/apps, find files, focus windows, check weather, or run
// parallel AI swarms right from your phone.
// ════════════════════════════════════════════════════════════════════════════════

import { invokePowerTool } from "../tools/powerTools.js";
import { getComposioStatus } from "../mcp/composioBridge.js";
import { listFabricPatterns } from "../skills/fabricPatterns.js";

export interface RemoteCommandResult {
  handled: boolean;
  reply: string;
}

/**
 * Handles structured remote slash-commands sent from a phone (Telegram / Web UI).
 * Returns `{ handled: false, reply: "" }` if the message should pass through to normal AI chat.
 */
export async function handlePhoneRemoteCommand(rawInput: string): Promise<RemoteCommandResult> {
  const trimmed = rawInput.trim();
  if (!trimmed.startsWith("/")) {
    return { handled: false, reply: "" };
  }

  const spaceIdx = trimmed.indexOf(" ");
  const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const argText = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

  if (cmd === "/doctor") {
    const res = await invokePowerTool("laptop_doctor");
    if (!res.ok) return { handled: true, reply: `❌ Laptop doctor error: ${res.error}` };
    const data = res.result as {
      doctor: {
        ram: { freeMb: number; totalMb: number; usedPercent: number; status: string };
        uptimeHours: number;
        openWindowCount: number;
        topApps: string[];
        advice: string;
      };
      vectorStore: { backend: string; count: number };
      semanticCache: { hits: number; size: number };
    };
    const d = data.doctor;
    return {
      handled: true,
      reply: [
        "🩺 **Laptop Doctor (Live Remote Check):**",
        `• RAM: ${d.ram.freeMb} MB free / ${d.ram.totalMb} MB (${d.ram.usedPercent}% used — ${d.ram.status})`,
        `• Uptime: ${d.uptimeHours} hrs | Open Windows: ${d.openWindowCount}`,
        d.topApps.length ? `• Active Apps: ${d.topApps.join(", ")}` : "• Active Apps: None",
        `• Vector DB: ${data.vectorStore.backend} (${data.vectorStore.count} entries) | Cache hits: ${data.semanticCache.hits}`,
        `• Tip: ${d.advice}`,
      ].join("\n"),
    };
  }

  if (cmd === "/find") {
    if (!argText) {
      return { handled: true, reply: "Usage: `/find <filename>` (e.g. `/find resume`)" };
    }
    const res = await invokePowerTool("search_pc_files", { query: argText, limit: 8 });
    if (!res.ok) return { handled: true, reply: `❌ Search error: ${res.error}` };
    const data = res.result as { backend: string; matches: string[]; durationMs: number };
    if (data.matches.length === 0) {
      return { handled: true, reply: `🔍 "${argText}" ke liye koi file nahi mili (${data.durationMs}ms).` };
    }
    return {
      handled: true,
      reply: `🔍 **Found ${data.matches.length} files** (${data.backend}, ${data.durationMs}ms):\n${data.matches
        .map((m) => `• ${m}`)
        .join("\n")}`,
    };
  }

  if (cmd === "/windows") {
    const res = await invokePowerTool("list_windows");
    if (!res.ok) return { handled: true, reply: `❌ Window list error: ${res.error}` };
    const wins = (res.result as Array<{ processName: string; title: string }>) ?? [];
    if (wins.length === 0) {
      return { handled: true, reply: "🪟 Koi visible window detect nahi hui." };
    }
    return {
      handled: true,
      reply: `🪟 **Open Laptop Windows (${wins.length}):**\n${wins
        .slice(0, 12)
        .map((w) => `• [${w.processName}] ${w.title}`)
        .join("\n")}`,
    };
  }

  if (cmd === "/focus") {
    if (!argText) {
      return { handled: true, reply: "Usage: `/focus <app name>` (e.g. `/focus chrome`)" };
    }
    const res = await invokePowerTool("focus_window", { title: argText });
    const focused = Boolean((res.result as { focused?: boolean } | undefined)?.focused);
    return {
      handled: true,
      reply: focused
        ? `✅ Laptop pe "${argText}" window focus kar di bro!`
        : `⚠️ "${argText}" naam ki koi open window nahi mili.`,
    };
  }

  if (cmd === "/weather") {
    const res = await invokePowerTool("get_weather", { locationName: argText || "India" });
    const w = res.result as { location: string; temperatureC: number; condition: string; windSpeedKmh: number } | null;
    if (!res.ok || !w) {
      return { handled: true, reply: "⚠️ Weather fetch nahi ho paya abhi." };
    }
    return {
      handled: true,
      reply: `🌦️ **${w.location} Weather:** ${w.temperatureC}°C, ${w.condition} (Wind: ${w.windSpeedKmh} km/h)`,
    };
  }

  if (cmd === "/apps") {
    const status = getComposioStatus();
    return {
      handled: true,
      reply: status.configured
        ? `🔌 **Composio MCP Connected:** Ready (${status.mcpUrl})`
        : "🔌 **Composio MCP Not Configured Yet:** `.env` me `COMPOSIO_MCP_URL` aur `COMPOSIO_API_KEY` daal do to Gmail, Calendar, Notion, GitHub, Spotify sab connect ho jayenge!",
    };
  }

  if (cmd === "/skills") {
    const list = listFabricPatterns();
    return {
      handled: true,
      reply: `🧩 **Ready Fabric Skills (${list.length}):**\n${list
        .map((p) => `• \`${p.id}\` — ${p.description}`)
        .join("\n")}`,
    };
  }

  if (cmd === "/backup") {
    const res = await invokePowerTool("backup_brain");
    const data = res.result as { ok: boolean; filesBackedUp?: string[]; totalBytes?: number; error?: string };
    if (!res.ok || !data?.ok) {
      return { handled: true, reply: `❌ Backup failed: ${data?.error ?? res.error}` };
    }
    const kb = Math.round((data.totalBytes ?? 0) / 1024);
    return {
      handled: true,
      reply: `💾 **Brain Backup Saved!** (${kb} KB)\nFiles: ${(data.filesBackedUp ?? []).join(", ")}`,
    };
  }

  if (cmd === "/weekly") {
    const res = await invokePowerTool("weekly_review");
    if (!res.ok) return { handled: true, reply: `❌ Weekly review failed: ${res.error}` };
    const data = res.result as { summaryMarkdown: string };
    return { handled: true, reply: data.summaryMarkdown };
  }

  return { handled: false, reply: "" };
}
