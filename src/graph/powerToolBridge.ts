// ════════════════════════════════════════════════════════════════════════════════
// src/graph/powerToolBridge.ts — Natural-Language Power Tools Bridge (Phase 10)
// Connects all 14 Phases 1–7 superpowers directly into the main supervisor loop
// (TUI, Voice, Web UI, Telegram) with high-precision triggers so normal chat and
// existing laptop/browser commands are never hijacked.
// ════════════════════════════════════════════════════════════════════════════════

import { invokePowerTool, isPowerToolEnabled, listPowerTools } from "../tools/powerTools.js";
import { handlePhoneRemoteCommand } from "../bot/remoteControl.js";
import { tryHandleFastOsControl } from "../tools/osFastControls.js";
import { routeAndExecuteWithQwen } from "../llm/qwenIntentRouter.js";
import { matchVoiceMacro } from "../voice/voiceMacros.js";
import { planTeamGoal, executeGoalRun } from "../orchestration/goalRunner.js";
import { runDreamModeConsolidation } from "../orchestration/promptEvolver.js";
import {
  listDynamicPowerTools,
  runDynamicPowerTool,
  synthesizeDynamicToolFromSpec,
} from "../tools/selfCodingToolMaker.js";
import { generateBattlePlanRadar } from "../proactive/battlePlanRadar.js";
import { getWifiMeshInfo } from "../network/wifiMesh.js";
import { openUrlInLoggedInBrowser } from "../tools/browserCopilot.js";
import { getTaskContext, setActiveTarget, setRecentOptions } from "../conversation/taskContextStore.js";
import { getChannelChatHistory } from "@memory/shortTerm.js";
import { createLogger } from "@utils/logger.js";

const log = createLogger("graph/powerToolBridge");

export interface PowerToolBridgeResult {
  handled: boolean;
  toolName?: string;
  reply: string;
}

const YT_URL_RE = /(https?:\/\/(?:www\.)?(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/)[a-zA-Z0-9_-]{11}[^\s]*)/i;
const DOC_PATH_RE = /((?:[a-zA-Z]:\\[^\s"']+|[^\s"']+)\.(?:pdf|docx|xlsx|xls|csv))\b/i;

const ORDINAL_WORDS: Record<string, number> = {
  first: 1, "1st": 1, pehla: 1, pehle: 1, pahla: 1, one: 1,
  second: 2, "2nd": 2, dusra: 2, doosra: 2, dusre: 2, two: 2,
  third: 3, "3rd": 3, teesra: 3, tisra: 3, teesre: 3, three: 3,
  fourth: 4, "4th": 4, chautha: 4, four: 4,
  fifth: 5, "5th": 5, paanchwa: 5, panchwa: 5, five: 5,
  sixth: 6, "6th": 6, chhatha: 6, six: 6,
};

/**
 * Deterministically parses natural English/Hinglish references to a numbered option
 * (e.g. "i like this 3 one option", "open 3rd", "option 2", "teesra wala khol", "#3").
 */
export function parseOptionSelection(
  input: string,
  maxOptions: number
): { index: number; intent: "open" | "apply" | "details" } | null {
  const lower = input.toLowerCase().trim();
  if (!lower || maxOptions <= 0) return null;

  // Must look like a follow-up reference to an option/item/link/result
  const hasOptionCue =
    /\b(option|wala|wale|link|result|item|number|no\.?|pick|select|like|choose|open|khol|apply|details?|about|bata|baare)\b|#\d+/i.test(
      lower
    ) || /^(?:1st|2nd|3rd|4th|5th|6th|first|second|third|fourth|fifth|sixth|pehla|dusra|teesra|\d)\b/i.test(lower);
  if (!hasOptionCue) return null;

  // Avoid stealing explicit new web search commands
  if (/^(?:bro\s+|yaar\s+)?(?:search|find|research|google)\s+/i.test(lower)) return null;

  let chosenIndex: number | null = null;

  // 1. Explicit digit patterns: "option 3", "3 one option", "3rd one", "#3", "open 3", "3 wala"
  const numMatch =
    lower.match(/(?:option|number|no\.?|link|result|item|#)\s*(\d{1,2})\b/) ||
    lower.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s*(?:one\s+option|one|option|wala|wale|link|result|item)\b/) ||
    lower.match(/\b(?:like|pick|select|choose|open|khol|apply(?:\s+(?:on|to|for))?)\s+(?:this\s+|the\s+)?(\d{1,2})(?:st|nd|rd|th)?\b/) ||
    lower.match(/^(\d{1,2})(?:st|nd|rd|th)?$/);

  if (numMatch?.[1]) {
    const parsed = Number.parseInt(numMatch[1], 10);
    if (parsed >= 1 && parsed <= maxOptions) {
      chosenIndex = parsed;
    }
  }

  // 2. Ordinal / Hinglish word fallback: "third one", "teesra wala", "first option"
  if (chosenIndex === null) {
    for (const [word, idx] of Object.entries(ORDINAL_WORDS)) {
      if (idx > maxOptions) continue;
      const re = new RegExp(`\\b${word}\\b`, "i");
      if (re.test(lower)) {
        chosenIndex = idx;
        break;
      }
    }
  }

  if (chosenIndex === null) return null;

  const isDetails = /\b(about|details?|bata|baare|info|explain|summary|kya\s+hai)\b/i.test(lower) &&
    !/\b(open|khol|apply|click|visit|go\s+to)\b/i.test(lower);
  const isApply = /\b(apply|submit|form)\b/i.test(lower);

  return {
    index: chosenIndex,
    intent: isDetails ? "details" : isApply ? "apply" : "open",
  };
}

/**
 * Checks whether `rawInput` explicitly requests one of the 14 Power Tools
 * (either via slash command or high-confidence Hinglish/English phrasing)
 * and executes it immediately.
 */
export async function tryHandlePowerTool(
  rawInput: string,
  channel: string = "tui",
  sessionId?: string,
  deps?: { openUrlFn?: typeof openUrlInLoggedInBrowser }
): Promise<PowerToolBridgeResult> {
  const trimmed = rawInput.trim();
  if (!trimmed) return { handled: false, reply: "" };

  // -3. Deterministic Follow-Up Option Selector (Zero-Hallucination on recent search results)
  let taskCtx = getTaskContext(channel, sessionId) ?? (sessionId ? getTaskContext(channel) : undefined);

  // If in-memory context was cleared by server restart, recover recent options/URL from SQLite chat history
  if (!taskCtx?.recentOptions?.length && !taskCtx?.activeTarget?.url) {
    try {
      const history = getChannelChatHistory(channel as "tui" | "telegram" | "web" | "voice", 8, sessionId);
      for (let i = history.length - 1; i >= 0; i--) {
        const msg = history[i];
        if (!msg || msg.role !== "assistant" || !msg.content) continue;
        const numberedLinks = Array.from(
          msg.content.matchAll(/^\s*\d+\.\s+\*\*\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)\*\*/gm)
        );
        if (numberedLinks.length > 0) {
          taskCtx = setRecentOptions(
            channel,
            "recent results",
            numberedLinks.map((m) => ({ title: m[1]!, url: m[2]! })),
            sessionId
          );
          break;
        }
        const anyLink = msg.content.match(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/) || msg.content.match(/(https?:\/\/[^\s)>\]"']+)/);
        if (anyLink) {
          const url = anyLink[2] || anyLink[1] || "";
          const title = anyLink[2] ? anyLink[1]! : url;
          if (url) {
            taskCtx = setActiveTarget(channel, { targetType: "url", title, url }, sessionId);
            break;
          }
        }
      }
    } catch {
      // Ignore if DB not initialized in isolated unit tests
    }
  }

  if (taskCtx?.recentOptions && taskCtx.recentOptions.length > 0) {
    const selection = parseOptionSelection(trimmed, taskCtx.recentOptions.length);
    if (selection) {
      const picked = taskCtx.recentOptions[selection.index - 1]!;
      setActiveTarget(
        channel,
        {
          targetType: "url",
          title: picked.title,
          url: picked.url,
        },
        sessionId
      );

      if (selection.intent === "details") {
        return {
          handled: true,
          toolName: "copilot_option_details",
          reply: [
            `📌 **Option #${picked.index}: ${picked.title}**`,
            `🔗 ${picked.url}`,
            picked.snippet ? `📝 ${picked.snippet}` : "",
            "",
            `Bolo bro — isko tumhare logged-in Chrome me open kar doon?`,
          ]
            .filter(Boolean)
            .join("\n"),
        };
      }

      const openFn = deps?.openUrlFn ?? openUrlInLoggedInBrowser;
      const openRes = await openFn(picked.url);
      const browserLabel =
        openRes.mode === "cdp"
          ? "tumhare running logged-in Chrome"
          : "persistent Creater Chrome profile (`data/creater-chrome-profile`)";

      const actionLine = openRes.ok
        ? `✅ **Option #${picked.index} open kar diya hai** ${browserLabel} me!`
        : `⚠️ Browser open karne me issue aaya (${openRes.error ?? "unknown error"}), par exact link ye raha:`;

      const applyNote =
        selection.intent === "apply"
          ? `\n\n🛡️ **Safety Note:** Final application submit karne se pehle us Chrome window me login/details check kar lo — aur agar form fill me help chahiye toh bolo!`
          : `\n\n💡 Agar is profile me pehli baar login karoge, toh next time se login saved rahega.`;

      return {
        handled: true,
        toolName: "copilot_option_open",
        reply: [
          actionLine,
          `**${picked.title}**`,
          `🔗 ${picked.url}`,
          picked.snippet ? `📝 ${picked.snippet}` : "",
        ]
          .filter(Boolean)
          .join("\n") + applyNote,
      };
    }
  }

  // -2.5. Deterministic Pronoun Follow-Up ("open it in chrome", "apply for it", "ok do it now", "on the bahave of me")
  const fallbackTargetUrl = taskCtx?.activeTarget?.url || taskCtx?.recentOptions?.[0]?.url;
  const fallbackTargetTitle = taskCtx?.activeTarget?.title || taskCtx?.recentOptions?.[0]?.title || fallbackTargetUrl;
  if (fallbackTargetUrl) {
    const lowerFollowup = trimmed.toLowerCase();
    const isPronounBrowserFollowup =
      /\b(?:open|khol|launch)\b.*\b(?:it|this|that|chrome|browser)\b/i.test(lowerFollowup) ||
      /\b(?:apply\s+(?:for|on|to)\s+(?:it|this|that)|on\s+(?:the\s+)?(?:behalf|behave|bahave)\s+of\s+me|khud\s+se\s+kar|you\s+(?:have\s+to\s+)?do\s+it)\b/i.test(
        lowerFollowup
      ) ||
      /^(?:ok(?:ay)?|yes|haan|ha|ji|sure|alright|chal|bro|yaar)[\s,]*(?:do\s+it|kar\s+de|khol\s+de|go\s+ahead|proceed)(?:\s+(?:now|abhi|bro|yaar))?[.!]*$/i.test(
        lowerFollowup
      );
    const isNewSearchOrCommand =
      /^(?:bro\s+|yaar\s+)?(?:search|find|research|google)\s+/i.test(lowerFollowup) ||
      trimmed.startsWith("/");

    if (isPronounBrowserFollowup && !isNewSearchOrCommand) {
      const openFn = deps?.openUrlFn ?? openUrlInLoggedInBrowser;
      const openRes = await openFn(fallbackTargetUrl);
      setActiveTarget(
        channel,
        {
          targetType: "url",
          title: fallbackTargetTitle,
          url: fallbackTargetUrl,
        },
        sessionId
      );

      const browserLabel =
        openRes.mode === "cdp"
          ? "tumhare running logged-in Chrome"
          : "persistent Creater Chrome profile (`data/creater-chrome-profile`)";

      const wantsApply = /\b(apply|submit|form|behalf|behave)\b/i.test(lowerFollowup);
      const actionLine = openRes.ok
        ? `✅ **Chrome me open kar diya hai** (${browserLabel}):`
        : `⚠️ Chrome launch me issue aaya (${openRes.error ?? "unknown error"}), direct link ye raha:`;

      const applyNote = wantsApply
        ? `\n\n🛡️ **Next Step:** Us opened Chrome window me agar login ya job select karni hai toh select kar lo — main final submit tumhari confirmation ke bina nahi karunga. Agar koi specific form field fill karwana ho toh bolo!`
        : "";

      return {
        handled: true,
        toolName: "copilot_active_target_open",
        reply: [
          actionLine,
          `**${fallbackTargetTitle}**`,
          `🔗 ${fallbackTargetUrl}`,
        ].join("\n") + applyNote,
      };
    }
  }

  // -2. Structured Intent Router powered by qwen3:4b (replaces fragile keyword/regex matching)
  // Handles ANY natural English, Hinglish, or typo-heavy OS/CUA command with think:false + strict Zod schema.
  if (!trimmed.startsWith("/")) {
    const qwenRes = await routeAndExecuteWithQwen(trimmed);
    if (qwenRes.handled) {
      return {
        handled: true,
        toolName: qwenRes.toolName ?? "qwen_intent_router",
        reply: qwenRes.reply,
      };
    }
  }

  // -1. #61 Custom Voice Macros (e.g. "night mode" -> run multi-step commands)
  const voiceMacro = matchVoiceMacro(trimmed);
  if (voiceMacro && voiceMacro.steps.length > 0) {
    const stepReplies: string[] = [];
    for (const step of voiceMacro.steps.slice(0, 6)) {
      const subOs = await tryHandleFastOsControl(step);
      if (subOs.handled) {
        stepReplies.push(`• ${subOs.reply}`);
        continue;
      }
      if (step.startsWith("/")) {
        const subCmd = await handlePhoneRemoteCommand(step);
        if (subCmd.handled) {
          stepReplies.push(`• ${subCmd.reply.slice(0, 140)}`);
          continue;
        }
      }
      stepReplies.push(`• Queued: ${step}`);
    }
    return {
      handled: true,
      toolName: "voice_macro",
      reply: `🎙️ **Voice Macro "${voiceMacro.phrase}" Executed:**\n${stepReplies.join("\n")}`,
    };
  }

  // 0. Check user-configured custom triggers from Power Tools Manager
  const lowerTrimmed = trimmed.toLowerCase();
  for (const tool of listPowerTools()) {
    if (!tool.enabled || !tool.customTrigger) continue;
    const trig = tool.customTrigger.trim().toLowerCase();
    if (!trig) continue;
    if (lowerTrimmed === trig || lowerTrimmed.startsWith(`${trig} `)) {
      const rest = trimmed.slice(trig.length).trim();
      const args: Record<string, unknown> = rest
        ? { input: rest, query: rest, goal: rest, text: rest, code: rest, title: rest, preset: rest }
        : {};
      const res = await invokePowerTool(tool.name, args);
      if (!res.ok) {
        return { handled: true, toolName: tool.name, reply: `⚠️ ${tool.name}: ${res.error}` };
      }
      const formatted = typeof res.result === "string" ? res.result : JSON.stringify(res.result, null, 2);
      return { handled: true, toolName: tool.name, reply: `⚡ **${tool.name}**\n${formatted.slice(0, 2200)}` };
    }
  }

  // 0.5 Check self-coded dynamic power tools (#17)
  for (const dyn of listDynamicPowerTools()) {
    if (!dyn.enabled) continue;
    const trig = dyn.trigger.toLowerCase();
    if (lowerTrimmed === trig || lowerTrimmed.startsWith(`${trig} `)) {
      const rest = trimmed.slice(trig.length).trim();
      const dynRes = await runDynamicPowerTool(dyn.name, rest);
      return {
        handled: true,
        toolName: `dynamic:${dyn.name}`,
        reply: dynRes.ok
          ? `🧬 **${dyn.name}** (${dyn.trigger}):\n\`${JSON.stringify(dynRes.value, null, 2)}\``
          : `⚠️ Dynamic tool "${dyn.name}" error: ${dynRes.error}`,
      };
    }
  }

  // 1. Reuse all structured remote slash commands (/doctor, /find, /windows, /focus, /weather, /apps, /skills)
  if (trimmed.startsWith("/")) {
    const slashToolMap: Record<string, string> = {
      "/doctor": "laptop_doctor",
      "/find": "search_pc_files",
      "/windows": "list_windows",
      "/focus": "focus_window",
      "/weather": "get_weather",
      "/apps": "composio_apps",
      "/backup": "backup_brain",
      "/weekly": "weekly_review",
      "/parallel": "run_parallel_swarm",
      "/sandbox": "run_code_sandbox",
      "/fabric": "run_fabric_skill",
      "/ocr": "read_screen_ocr",
      "/ui": "read_active_ui_tree",
      "/music": "play_focus_music",
      "/promotions": "list_skill_promotions",
      "/boost": "pc_ram_boost",
      "/optimize": "self_optimize",
      "/pin": "pin_memory",
      "/desktop": "desktop_autonomous_agent",
      "/browse": "visible_browser_copilot",
      "/mcp": "universal_mcp_hub",
    };
    const firstCmd = trimmed.split(/\s+/)[0]?.toLowerCase() ?? "";
    const mappedTool = slashToolMap[firstCmd];
    if (mappedTool && !isPowerToolEnabled(mappedTool)) {
      return {
        handled: true,
        toolName: mappedTool,
        reply: `⏸️ **${mappedTool}** abhi Power Tools Manager mein disabled hai. Use Power Tools tab mein ON kar do bro!`,
      };
    }

    const remote = await handlePhoneRemoteCommand(trimmed);
    if (remote.handled) {
      return { handled: true, toolName: "remote_command", reply: remote.reply };
    }

    // Explicit /parallel <goal>
    const parallelMatch = trimmed.match(/^\/parallel\s+(.+)$/i);
    if (parallelMatch?.[1]) {
      const res = await invokePowerTool("run_parallel_swarm", { goal: parallelMatch[1].trim() });
      if (!res.ok) return { handled: true, toolName: "run_parallel_swarm", reply: `❌ Parallel swarm error: ${res.error}` };
      const data = res.result as { mergedSummary: string; wallClockMs: number; succeeded: number; results: unknown[] };
      return {
        handled: true,
        toolName: "run_parallel_swarm",
        reply: `⚡ **Parallel Swarm Done** (${data.succeeded}/${data.results.length} succeeded in ${data.wallClockMs}ms):\n\n${data.mergedSummary}`,
      };
    }

    // Explicit /sandbox <code>
    const sandboxMatch = trimmed.match(/^\/sandbox\s+([\s\S]+)$/i);
    if (sandboxMatch?.[1]) {
      const res = await invokePowerTool("run_code_sandbox", { code: sandboxMatch[1].trim() });
      const data = res.result as { ok: boolean; value?: unknown; logs?: string[]; error?: string; durationMs: number };
      if (!res.ok || !data?.ok) {
        return { handled: true, toolName: "run_code_sandbox", reply: `❌ Sandbox error: ${data?.error ?? res.error}` };
      }
      const logsBlock = data.logs?.length ? `\nLogs:\n${data.logs.join("\n")}` : "";
      return {
        handled: true,
        toolName: "run_code_sandbox",
        reply: `🔒 **Sandbox Output** (${data.durationMs}ms):\n\`${JSON.stringify(data.value)}\`${logsBlock}`,
      };
    }

    // Explicit /fabric <patternId> <text>
    const fabricMatch = trimmed.match(/^\/fabric\s+([a-z0-9_]+)\s+([\s\S]+)$/i);
    if (fabricMatch?.[1] && fabricMatch?.[2]) {
      const res = await invokePowerTool("run_fabric_skill", {
        patternId: fabricMatch[1],
        input: fabricMatch[2].trim(),
      });
      const data = res.result as { ok: boolean; output?: string; error?: string };
      return {
        handled: true,
        toolName: "run_fabric_skill",
        reply: data?.ok && data.output ? data.output : `❌ Skill error: ${data?.error ?? res.error}`,
      };
    }

    // Explicit /ocr — Zero-RAM Windows WinRT screen OCR
    if (/^\/ocr$/i.test(trimmed)) {
      const res = await invokePowerTool("read_screen_ocr");
      const data = res.result as { ok: boolean; text?: string; lineCount?: number; durationMs?: number; error?: string };
      return {
        handled: true,
        toolName: "read_screen_ocr",
        reply: data?.ok
          ? `👁️ **Screen OCR** (${data.lineCount} lines, ${data.durationMs}ms):\n\n${(data.text ?? "").slice(0, 2000)}`
          : `⚠️ Screen OCR error: ${data?.error ?? res.error}`,
      };
    }

    // Explicit /ui — Native Windows active window UI Accessibility Tree
    if (/^\/ui$/i.test(trimmed)) {
      const res = await invokePowerTool("read_active_ui_tree");
      const data = res.result as { ok: boolean; summaryText?: string; durationMs?: number; error?: string };
      return {
        handled: true,
        toolName: "read_active_ui_tree",
        reply: data?.ok
          ? `🪟 **Active UI Tree** (${data.durationMs}ms):\n${data.summaryText}`
          : `⚠️ UI Tree error: ${data?.error ?? res.error}`,
      };
    }

    // Explicit /music [lofi|coding|rain|chill|stop]
    const musicMatch = trimmed.match(/^\/music(?:\s+(\S+))?$/i);
    if (musicMatch) {
      const arg = (musicMatch[1] ?? "lofi").toLowerCase();
      const res = await invokePowerTool("play_focus_music", arg === "stop" ? { stop: true } : { preset: arg });
      const data = res.result as { message?: string; stopped?: boolean };
      return {
        handled: true,
        toolName: "play_focus_music",
        reply: arg === "stop"
          ? (data?.stopped ? "🔇 Focus music band kar diya bro." : "ℹ️ Koi focus music nahi chal raha tha.")
          : (data?.message ?? "🎵 Music updated!"),
      };
    }

    // Explicit /boost — #64 PC / RAM Turbo Booster
    if (/^\/boost$/i.test(trimmed)) {
      const res = await invokePowerTool("pc_ram_boost");
      const data = res.result as { summary?: string };
      return {
        handled: true,
        toolName: "pc_ram_boost",
        reply: res.ok && data?.summary ? data.summary : `⚠️ Boost error: ${res.error}`,
      };
    }

    // Explicit /optimize — #22 Self-Healing & Auto-Optimizer
    if (/^\/optimize$/i.test(trimmed)) {
      const res = await invokePowerTool("self_optimize");
      const data = res.result as { summary?: string };
      return {
        handled: true,
        toolName: "self_optimize",
        reply: res.ok && data?.summary ? data.summary : `⚠️ Optimize error: ${res.error}`,
      };
    }

    // Explicit /pin <fact> — #77 Pin important memory forever
    const pinMatch = trimmed.match(/^\/pin\s+([\s\S]+)$/i);
    if (pinMatch?.[1]) {
      const res = await invokePowerTool("pin_memory", { content: pinMatch[1].trim() });
      return {
        handled: true,
        toolName: "pin_memory",
        reply: res.ok
          ? `📌 **Memory Pinned Forever:** "${pinMatch[1].trim()}"`
          : `⚠️ Pin error: ${res.error}`,
      };
    }

    // Explicit /goal <big goal> — #16 Auto-Pilot Goal Mode with SQLite Checkpoints (#34)
    const goalMatch = trimmed.match(/^\/goal\s+([\s\S]+)$/i);
    if (goalMatch?.[1]) {
      const planned = planTeamGoal(goalMatch[1].trim(), true);
      const ran = await executeGoalRun(planned.id);
      return {
        handled: true,
        toolName: "goal_runner",
        reply: `🚀 **Auto-Pilot Goal ${ran.status.toUpperCase()}** (${ran.steps.length} checkpointed steps — Time-Travel ready in Agents tab):\n\n${ran.finalSummary ?? "Completed."}`,
      };
    }

    // Explicit /dream — #57 Dream Mode Nightly Brain Consolidation
    if (/^\/dream$/i.test(trimmed)) {
      const report = await runDreamModeConsolidation();
      return {
        handled: true,
        toolName: "dream_mode",
        reply: report.summary,
      };
    }

    // Explicit /maketool <spec> — #17 Self-Coding Tool Maker
    const makeToolMatch = trimmed.match(/^\/maketool\s+([\s\S]+)$/i);
    if (makeToolMatch?.[1]) {
      const synth = await synthesizeDynamicToolFromSpec(makeToolMatch[1].trim());
      return {
        handled: true,
        toolName: "self_coding_tool_maker",
        reply:
          synth.ok && synth.tool
            ? `🧬 **New Self-Coded Tool Saved & Tested!**\n• **Name:** \`${synth.tool.name}\`\n• **Chat Trigger:** \`${synth.tool.trigger} <input>\`\n• **Sandbox Test Output:** \`${JSON.stringify(synth.testResult)}\``
            : `❌ Tool synthesis failed: ${synth.error}`,
      };
    }

    // Explicit /desktop [inspect|click <name>|type <text>] — #31 Windows Desktop Autonomous Agent
    const desktopMatch = trimmed.match(/^\/desktop(?:\s+(inspect|click|type)(?:\s+([\s\S]+))?)?$/i);
    if (desktopMatch) {
      const sub = (desktopMatch[1] ?? "inspect").toLowerCase();
      const arg = (desktopMatch[2] ?? "").trim();
      const action =
        sub === "click" ? "click_element" : sub === "type" ? "type_text" : "inspect";
      const res = await invokePowerTool("desktop_autonomous_agent", {
        action,
        targetName: action === "click_element" ? arg : undefined,
        text: action === "type_text" ? arg : undefined,
      });
      const data = res.result as { message?: string; uiSummary?: string };
      return {
        handled: true,
        toolName: "desktop_autonomous_agent",
        reply: data?.uiSummary ? `${data.message}\n\n${data.uiSummary}` : (data?.message ?? `⚠️ ${res.error}`),
      };
    }

    // Explicit /browse <query> — #21 Visible Browser Co-Pilot
    const browseMatch = trimmed.match(/^\/browse\s+([\s\S]+)$/i);
    if (browseMatch?.[1]) {
      const res = await invokePowerTool("visible_browser_copilot", { query: browseMatch[1].trim() });
      const data = res.result as { markdownTable?: string; error?: string };
      return {
        handled: true,
        toolName: "visible_browser_copilot",
        reply: data?.markdownTable ?? `⚠️ Browser Co-Pilot error: ${res.error ?? data?.error}`,
      };
    }

    // Explicit /mcp — #35 Universal MCP Plugin Hub status
    if (/^\/mcp$/i.test(trimmed)) {
      const res = await invokePowerTool("universal_mcp_hub");
      const data = res.result as { servers?: Array<{ name: string; url: string; enabled: boolean; discoveredTools: unknown[] }> };
      const list = data?.servers ?? [];
      return {
        handled: true,
        toolName: "universal_mcp_hub",
        reply:
          list.length > 0
            ? `🔌 **Universal MCP Hub (${list.length} servers):**\n${list
                .map((s) => `• **${s.name}** (${s.enabled ? "🟢 ON" : "⏸️ OFF"}) — ${s.discoveredTools.length} tools — \`${s.url}\``)
                .join("\n")}`
            : "🔌 Abhi koi external MCP server add nahi kiya hai — Power Tools / Settings mein 1-click add kar sakte ho!",
      };
    }

    // Explicit /radar — #44 Proactive Battle Plan Radar
    if (/^\/radar$/i.test(trimmed)) {
      const snap = await generateBattlePlanRadar();
      return {
        handled: true,
        toolName: "battle_plan_radar",
        reply: snap.summary,
      };
    }

    // Explicit /mesh — #43 Home Wi-Fi QR Mesh info
    if (/^\/mesh$/i.test(trimmed)) {
      const mesh = getWifiMeshInfo(3000);
      return {
        handled: true,
        toolName: "wifi_mesh",
        reply: `📱 **Home Wi-Fi Mesh Ready:**\n• **Phone URL:** ${mesh.phoneUrl}\n• **6-Digit PIN:** \`${mesh.pin}\`\n• **Local AirDrop Items:** ${mesh.dropZoneCount}\n_(Phone aur laptop same Wi-Fi pe hone chahiye)_`,
      };
    }

    // Explicit /promotions — 1-click skill promotion candidates
    if (/^\/promotions$/i.test(trimmed)) {
      const res = await invokePowerTool("list_skill_promotions");
      const data = res.result as { candidateCount: number; candidates: Array<{ suggestion: string }> };
      return {
        handled: true,
        toolName: "list_skill_promotions",
        reply:
          data?.candidateCount > 0
            ? `🧬 **Skill Promotion Candidates (${data.candidateCount}):**\n${data.candidates.map((c) => `• ${c.suggestion}`).join("\n")}`
            : "🧬 Abhi koi repeated workflow 3+ baar detect nahi hua — jaise hi hoga main suggest kar dunga!",
      };
    }

    return { handled: false, reply: "" };
  }

  const lower = trimmed.toLowerCase();

  // 2. Universal Natural-Language Music Playback & Stop (works for ANY genre/song/artist)
  if (/\b(stop|band|off|pause)\s+(?:the\s+)?(?:[\w-]+\s+)?(?:music|musics|beats|gaana|songs?)\b|\b(?:music|musics|lofi|gaana)\s+(?:band|stop|off)\b/i.test(lower)) {
    const res = await invokePowerTool("play_focus_music", { stop: true });
    const data = res.result as { stopped?: boolean };
    return {
      handled: true,
      toolName: "play_focus_music",
      reply: data?.stopped
        ? "🔇 Music band kar diya bro!"
        : "ℹ️ Background mpv music nahi chal raha tha (agar browser tab mein chal raha hai toh tab close/pause kar do).",
    };
  }

  const hasExplicitYouTubeTarget = /\byoutube\b/i.test(lower);
  if (
    !hasExplicitYouTubeTarget &&
    /\b(?:play|chala|chalao|laga|lagao|sunao)\b.*\b(?:music|musics|song|songs|beats|gaana|gaane|lofi|lo-fi|ambience)\b|\b(?:lofi|lo-fi)\s+(?:music|musics|beats|songs?)\b/i.test(lower)
  ) {
    const presetOrUrl = /\blofi|lo-fi\b/i.test(lower)
      ? "lofi"
      : /\bcoding|synth/i.test(lower)
        ? "coding"
        : /\brain|study\s+ambience/i.test(lower)
          ? "rain"
          : /\bchill|indian\s+lofi/i.test(lower)
            ? "chill"
            : (() => {
                const q = trimmed
                  .replace(/\b(bro|yaar|now|abhi|please|plz|play|chala|chalao|laga|lagao|sunao)\b/gi, " ")
                  .replace(/\s+/g, " ")
                  .trim();
                return `https://www.youtube.com/results?search_query=${encodeURIComponent(q || "lofi music")}`;
              })();

    const res = await invokePowerTool("play_focus_music", { preset: presetOrUrl });
    const data = res.result as { message?: string };
    return {
      handled: true,
      toolName: "play_focus_music",
      reply: data?.message ?? `🎵 Music chala diya bro!`,
    };
  }

  // 2.5 Quick-Info DuckDuckGo Lookup ONLY (scores, who won, temp, price, news, facts).
  // All real actions, websites, YouTube, clicking, typing, and multi-step tasks go straight to the Browser/CUA pipeline.
  const isLocalFileSearch = /\b(my\s+pc|local\s+file|files?\s+in|folder|downloads|desktop|documents|c:\\|d:\\|\.pdf|\.docx|\.xlsx|\.ts|\.js)\b/i.test(lower);
  const isBrowserOrActionTask =
    /\b(?:save|write|create|export|reopen|verify|open|go\s+to|visit|navigate|login|log\s+in|sign\s+in|apply|submit|fill|download|upload|comment|commnet|comnt|like|subscribe|follow|post|reply|send|message|dm|click|tap|type|watch|play|chala|chalao|khol|kholo)\b/i.test(lower) ||
    /\b(?:youtube|instagram|twitter|linkedin|github|gmail|whatsapp|amazon|flipkart|browser|chrome|tab|tabs)\b/i.test(lower);
  const isQuickInfoQuery =
    /\b(?:score|match|winner|who\s+won|kon\s+jeeta|kaun\s+jeeta|temp(?:erature)?|weather|mausam|news|price|rate|stock|crypto|bitcoin|release\s+date|net\s+worth|who\s+is|what\s+is|when\s+is|latest\s+news|live\s+score|ipl|cricket|football)\b/i.test(lower);
  const isExplicitSearchIntent =
    isQuickInfoQuery &&
    (/\b(?:search|find|lookup|look\s+up|google|check|bata|batao|what|who|when|score|temp|price|winner|news|rate)\b/i.test(lower) ||
      trimmed.endsWith("?"));

  if (isExplicitSearchIntent && !isLocalFileSearch && !isBrowserOrActionTask) {
    const wantsApply = /\b(apply|on\s+(?:the\s+)?(?:behalf|behave)\s+of\s+me|mere\s+liye\s+apply)\b/i.test(lower);
    const cleanedQuery = trimmed
      .replace(/\b(bro|yaar|now|abhi|please|plz|kindly|can you|could you|hey creater)\b/gi, " ")
      .replace(/\b(and\s+)?apply\s+on\s+(?:the\s+)?(?:behalf|behave)\s+of\s+me\b/gi, " ")
      .replace(/^\s*(?:search|find|research|look\s+up|look\s+for|dhund|dhoondh|google)\s+(?:for\s+|me\s+|about\s+|on\s+)?/i, "")
      .replace(/\s+/g, " ")
      .trim();

    const finalQuery = cleanedQuery.length >= 2 ? cleanedQuery : trimmed;
    const res = await invokePowerTool("visible_browser_copilot", {
      query: finalQuery,
      maxResults: 6,
    });
    const data = res.result as {
      markdownTable?: string;
      items?: Array<{ title: string; url: string; snippet?: string }>;
      error?: string;
    };
    if (Array.isArray(data?.items) && data.items.length > 0) {
      setRecentOptions(channel, finalQuery, data.items, sessionId);
    }
    const table = data?.markdownTable ?? `⚠️ Browser Co-Pilot error: ${res.error ?? data?.error}`;
    const applyNote = wantsApply
      ? `\n\n🛡️ **Safety Note:** External platforms pe login aur personal confirmation zaroori hota hai — upar live results nikaal diye hain, bas option number bolo (jaise "option 3") main logged-in Chrome me open kar dunga!`
      : "";

    return {
      handled: true,
      toolName: "visible_browser_copilot",
      reply: `${table}${applyNote}`,
    };
  }

  // 3. Natural-language Laptop Doctor / RAM Health check
  if (/\b(laptop doctor|ram health|check laptop health|ram kitni free|ram check kar|memory status check)\b/i.test(lower)) {
    const remote = await handlePhoneRemoteCommand("/doctor");
    return { handled: true, toolName: "laptop_doctor", reply: remote.reply };
  }

  // 3. Natural-language Weather check
  if (/\b(aaj ka mausam|mausam kaisa|weather bata|current weather)\b/i.test(lower)) {
    const remote = await handlePhoneRemoteCommand("/weather");
    return { handled: true, toolName: "get_weather", reply: remote.reply };
  }

  // 4. Natural-language Composio Connected Apps status
  if (/\b(composio status|connected apps bata|kaunse apps connected)\b/i.test(lower)) {
    const remote = await handlePhoneRemoteCommand("/apps");
    return { handled: true, toolName: "composio_apps", reply: remote.reply };
  }

  // 5. Natural-language YouTube Summary / Quiz (requires explicit YouTube URL + summary/quiz intent)
  const ytMatch = trimmed.match(YT_URL_RE);
  if (ytMatch?.[1] && /\b(summar|hinglish|quiz|flashcard|wisdom|takeaway|bata)\b/i.test(lower)) {
    const pattern = /\b(quiz|flashcard)\b/i.test(lower)
      ? "create_quiz"
      : /\b(wisdom|takeaway)\b/i.test(lower)
        ? "extract_wisdom"
        : "summarize_hinglish";
    log.info("PowerToolBridge invoking summarize_youtube", { pattern });
    const res = await invokePowerTool("summarize_youtube", { url: ytMatch[1], pattern });
    if (!res.ok) {
      return { handled: true, toolName: "summarize_youtube", reply: `⚠️ YouTube summary failed: ${res.error}` };
    }
    const data = res.result as { title: string; summary: string; wordCount: number };
    return {
      handled: true,
      toolName: "summarize_youtube",
      reply: `🎥 **${data.title}** (${data.wordCount} words transcript)\n\n${data.summary}`,
    };
  }

  // 6. Natural-language Local Spreadsheet Analyst (.xlsx/.csv + analyze/total/stats)
  const docMatch = trimmed.match(DOC_PATH_RE);
  if (docMatch?.[1]) {
    const filePath = docMatch[1];
    if (/\.(?:xlsx|xls|csv)$/i.test(filePath) && /\b(analyz|total|stats|kharch|sum|group|report)\b/i.test(lower)) {
      const res = await invokePowerTool("analyze_spreadsheet", { filePath });
      if (!res.ok) return { handled: true, toolName: "analyze_spreadsheet", reply: `⚠️ Analysis failed: ${res.error}` };
      const data = res.result as { summaryText: string };
      return { handled: true, toolName: "analyze_spreadsheet", reply: `📊 **Data Analysis:**\n${data.summaryText}` };
    }
    if (/\.(?:pdf|docx)$/i.test(filePath) && /\b(read|padh|extract|khol|content)\b/i.test(lower)) {
      const res = await invokePowerTool("read_document", { filePath });
      if (!res.ok) return { handled: true, toolName: "read_document", reply: `⚠️ Document read failed: ${res.error}` };
      const data = res.result as { fileName: string; format: string; text: string; charCount: number };
      return {
        handled: true,
        toolName: "read_document",
        reply: `📄 **${data.fileName}** (${data.format}, ${data.charCount} chars):\n\n${data.text.slice(0, 2000)}`,
      };
    }
  }

  return { handled: false, reply: "" };
}
