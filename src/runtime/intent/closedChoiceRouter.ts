// ════════════════════════════════════════════════════════════════════════════════
// src/runtime/intent/closedChoiceRouter.ts — OpenHuman-Style Closed-Choice Intent Router
// When fast deterministic regexes don't match, classifies natural English/Hinglish
// (including typos and implicit follow-ups) into a strict closed action set + slots
// using active session context BEFORE falling back to tool-less conversationAgent.
// ════════════════════════════════════════════════════════════════════════════════

import { createLogger } from "@utils/logger.js";
import { DEFAULT_NUM_CTX } from "@llm/constants.js";
import { GenerationPresets, Models } from "@config/models.js";
import { getTaskContext, setActiveTarget, setRecentOptions } from "../../conversation/taskContextStore.js";
import { setPendingActionApproval } from "../../conversation/pendingIntentStore.js";
import { getChannelChatHistory } from "@memory/shortTerm.js";

const log = createLogger("intent/closedChoiceRouter");

export type ClosedChoiceAction =
  | "chat"
  | "web_search"
  | "open_option"
  | "browser_open_or_apply"
  | "youtube_action"
  | "file_op"
  | "system_info"
  | "multi_step_plan";

export interface ClosedChoiceDecision {
  action: ClosedChoiceAction;
  confidence: number;
  optionIndex?: number;
  query?: string;
  url?: string;
  commentText?: string;
  youtubeSubAction?: "play" | "search" | "comment" | "play_and_comment";
  wantsApply?: boolean;
}

export const CLOSED_CHOICE_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [
        "chat",
        "web_search",
        "open_option",
        "browser_open_or_apply",
        "youtube_action",
        "file_op",
        "system_info",
        "multi_step_plan",
      ],
    },
    confidence: { type: "number" },
    optionIndex: { type: "number" },
    query: { type: "string" },
    url: { type: "string" },
    commentText: { type: "string" },
    youtubeSubAction: { type: "string", enum: ["play", "search", "comment", "play_and_comment"] },
    wantsApply: { type: "boolean" },
  },
  required: ["action", "confidence"],
} as const;

const VALID_ACTIONS = new Set<ClosedChoiceAction>([
  "chat",
  "web_search",
  "open_option",
  "browser_open_or_apply",
  "youtube_action",
  "file_op",
  "system_info",
  "multi_step_plan",
]);

export interface ClosedChoiceDeps {
  chatFn?: (prompt: string, systemPrompt: string, signal?: AbortSignal) => Promise<string>;
  openUrlFn?: (url: string) => Promise<{ ok: boolean; mode: string; url: string; error?: string }>;
  searchFn?: (query: string) => Promise<{
    markdownTable?: string;
    items?: Array<{ title: string; url: string; snippet?: string }>;
    error?: string;
  }>;
  youtubeFn?: (
    query: string,
    action: "play" | "search" | "comment",
    selection?: "first",
    comment?: string,
    approved?: boolean
  ) => Promise<string>;
  systemInfoFn?: () => Promise<unknown>;
  runAgentBusFn?: (goal: string, channel: string, sessionId?: string) => Promise<string>;
}

async function defaultChatFn(prompt: string, systemPrompt: string, signal?: AbortSignal): Promise<string> {
  const { env } = await import("@config/index.js");
  const model = env.DEFAULT_MODEL || env.OLLAMA_PRIMARY_MODEL || Models.PRIMARY;
  const isLocal = env.LLM_PROVIDER === "local" || (!model.includes("gpt-") && !model.includes("claude-") && !model.includes("gemini-") && !model.includes("deepseek-"));
  if (isLocal) {
    const baseUrl = env.OLLAMA_BASE_URL.replace(/\/+$/, "");
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      ...(signal ? { signal } : {}),
      body: JSON.stringify({
        model,
        think: false,
        format: CLOSED_CHOICE_SCHEMA,
        stream: false,
        keep_alive: env.OLLAMA_KEEP_ALIVE,
        options: {
          ...GenerationPresets.classification,
          num_predict: 140,
          num_ctx: 1024,
        },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: prompt },
        ],
      }),
    });
    if (!res.ok) throw new Error(`Ollama router HTTP ${res.status}`);
    const data = (await res.json()) as { message?: { content?: string }; response?: string };
    return data?.message?.content ?? data?.response ?? "";
  }
  const { chat } = await import("@llm/client.js");
  return chat({
    model,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: prompt },
    ],
    format: CLOSED_CHOICE_SCHEMA as unknown as Record<string, unknown>,
    options: {
      ...GenerationPresets.classification,
      num_predict: 140,
      num_ctx: DEFAULT_NUM_CTX,
    },
    ...(signal ? { signal } : {}),
  } as any);
}

/**
 * Classifies natural English/Hinglish user input into a closed-choice action + slots,
 * grounded in active session context (`activeTarget` & `recentOptions`).
 */
export async function classifyClosedChoiceIntent(
  input: string,
  channel: string = "tui",
  sessionId?: string,
  deps?: ClosedChoiceDeps,
  externalSignal?: AbortSignal
): Promise<ClosedChoiceDecision> {
  const trimmed = input.trim();
  if (!trimmed) return { action: "chat", confidence: 1 };

  const taskCtx = getTaskContext(channel, sessionId) ?? (sessionId ? getTaskContext(channel) : undefined);
  const hasActiveContext = Boolean(taskCtx?.activeTarget?.url || taskCtx?.recentOptions?.length);

  // Skip LLM classification for ultra-short casual remarks when no active browser/option context exists
  const words = trimmed.split(/\s+/);
  if (
    !hasActiveContext &&
    words.length <= 2 &&
    !/\b(cpu|ram|battery|youtube|chrome|file|search|open|khol|chala|bata|dhoondh|apply|comment|remind|yaad|weather|screenshot|volume|next|continue|plan|option)\b/i.test(
      trimmed
    )
  ) {
    return { action: "chat", confidence: 0.9 };
  }

  const contextLines: string[] = [];
  if (taskCtx?.activeTarget?.url || taskCtx?.activeTarget?.title) {
    contextLines.push(
      `ActiveTarget: "${taskCtx.activeTarget.title ?? ""}" (${taskCtx.activeTarget.url ?? taskCtx.activeTarget.filePath ?? ""})`
    );
  }
  if (taskCtx?.recentOptions?.length) {
    const opts = taskCtx.recentOptions
      .slice(0, 6)
      .map((o) => `${o.index}. ${o.title} -> ${o.url}`)
      .join("\n");
    contextLines.push(`RecentOptions:\n${opts}`);
  }
  try {
    const recentChat = getChannelChatHistory(channel, 4, sessionId);
    if (recentChat.length > 0) {
      const chatLines = recentChat
        .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content.slice(0, 140)}`)
        .join("\n");
      contextLines.push(`RecentConversation:\n${chatLines}`);
    }
  } catch {
    // DB may be uninitialized in isolated unit tests
  }

  const systemPrompt = [
    "You are a strict closed-choice intent classifier for an autonomous personal AI assistant (English + Hinglish).",
    "Classify the user's message into ONE action:",
    "- chat: casual talk, greetings, conceptual Q&A, no computer/browser/file action needed.",
    "- web_search: search the web/platforms (LinkedIn, Internshala, Google, docs, etc.) for live info/links.",
    "- open_option: user picks a numbered option (e.g. '3rd', 'option 2', 'teesra') from RecentOptions.",
    "- browser_open_or_apply: user wants to open ActiveTarget/URL in Chrome or apply/act on it ('do it on behalf of me', 'open it in chrome', 'apply for it').",
    "- youtube_action: play/search a YouTube video/song, comment on the active video, OR open/play AND comment in one command (set youtubeSubAction to 'play', 'search', 'comment', or 'play_and_comment', with query and commentText slots).",
    "- file_op: read, write, create, list, or verify a local file/folder.",
    "- system_info: check laptop CPU, RAM, battery, processes, or system stats.",
    "- multi_step_plan: complex multi-step research/project/comparison workflow.",
    "Rules: Handle Hinglish and typos ('bahave'='behalf', 'linkinde'='linkedin'). Output ONLY valid JSON matching the schema.",
    contextLines.length > 0 ? `\nSession Context:\n${contextLines.join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), 12000);

  try {
    const fn = deps?.chatFn ?? defaultChatFn;
    const raw = await fn(trimmed, systemPrompt, controller.signal);
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return { action: "chat", confidence: 0.5 };
    const parsed = JSON.parse(jsonMatch[0]) as Partial<ClosedChoiceDecision>;
    const action = parsed.action && VALID_ACTIONS.has(parsed.action) ? parsed.action : "chat";
    const confidence =
      typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence)
        ? Math.max(0, Math.min(1, parsed.confidence))
        : 0.7;

    return {
      action,
      confidence,
      ...(typeof parsed.optionIndex === "number" ? { optionIndex: Math.trunc(parsed.optionIndex) } : {}),
      ...(typeof parsed.query === "string" && parsed.query.trim() ? { query: parsed.query.trim() } : {}),
      ...(typeof parsed.url === "string" && parsed.url.trim() ? { url: parsed.url.trim() } : {}),
      ...(typeof parsed.commentText === "string" && parsed.commentText.trim()
        ? { commentText: parsed.commentText.trim() }
        : {}),
      ...(parsed.youtubeSubAction ? { youtubeSubAction: parsed.youtubeSubAction } : {}),
      ...(typeof parsed.wantsApply === "boolean" ? { wantsApply: parsed.wantsApply } : {}),
    };
  } catch (err) {
    log.debug("Closed-choice classifier fell back to chat", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { action: "chat", confidence: 0.5 };
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onAbort);
  }
}

/**
 * Executes a non-chat closed-choice intent deterministically using Creater AI's real tools.
 * Returns `{ handled: false }` if action is `"chat"` or confidence is below threshold.
 */
export async function executeClosedChoiceIntent(
  rawInput: string,
  channel: string = "tui",
  sessionId?: string,
  deps?: ClosedChoiceDeps,
  signal?: AbortSignal
): Promise<{ handled: boolean; action: ClosedChoiceAction; reply: string }> {
  const decision = await classifyClosedChoiceIntent(rawInput, channel, sessionId, deps, signal);
  if (decision.action === "chat" || decision.confidence < 0.65) {
    return { handled: false, action: "chat", reply: "" };
  }

  log.info("Executing closed-choice intent", {
    action: decision.action,
    confidence: decision.confidence,
    channel,
  });

  const taskCtx = getTaskContext(channel, sessionId) ?? (sessionId ? getTaskContext(channel) : undefined);

  if (decision.action === "open_option" && taskCtx?.recentOptions?.length) {
    const idx = decision.optionIndex ?? 1;
    const picked = taskCtx.recentOptions[idx - 1];
    if (picked) {
      const openFn =
        deps?.openUrlFn ??
        (async (u: string) => (await import("../../tools/browserCopilot.js")).openUrlInLoggedInBrowser(u));
      const openRes = await openFn(picked.url);
      setActiveTarget(channel, { targetType: "url", title: picked.title, url: picked.url }, sessionId);
      const reply = openRes.ok
        ? `✅ **Option #${picked.index} Chrome me open kar diya hai:**\n**${picked.title}**\n🔗 ${picked.url}`
        : `⚠️ Browser open karne me issue aaya (${openRes.error ?? "unknown"}), link ye raha:\n🔗 ${picked.url}`;
      return { handled: true, action: "open_option", reply };
    }
  }

  if (decision.action === "browser_open_or_apply") {
    const targetUrl = decision.url || taskCtx?.activeTarget?.url || taskCtx?.recentOptions?.[0]?.url;
    const targetTitle = taskCtx?.activeTarget?.title || taskCtx?.recentOptions?.[0]?.title || targetUrl || "";
    if (targetUrl) {
      const openFn =
        deps?.openUrlFn ??
        (async (u: string) => (await import("../../tools/browserCopilot.js")).openUrlInLoggedInBrowser(u));
      const openRes = await openFn(targetUrl);
      setActiveTarget(channel, { targetType: "url", title: targetTitle, url: targetUrl }, sessionId);
      const applyNote = decision.wantsApply
        ? `\n\n🛡️ **Next Step:** Chrome window me login/details check kar lo — final submit tumhari confirmation ke bina nahi hoga.`
        : "";
      const reply =
        (openRes.ok
          ? `✅ **Chrome me open kar diya hai:**\n**${targetTitle}**\n🔗 ${targetUrl}`
          : `⚠️ Browser open karne me issue aaya (${openRes.error ?? "unknown"}), link:\n🔗 ${targetUrl}`) +
        applyNote;
      return { handled: true, action: "browser_open_or_apply", reply };
    }
  }

  if (decision.action === "web_search") {
    const q = decision.query || rawInput;
    const searchFn =
      deps?.searchFn ??
      (async (query: string) => {
        const { runVisibleBrowserCopilot } = await import("../../tools/browserCopilot.js");
        return runVisibleBrowserCopilot(query, { maxResults: 6 });
      });
    const res = await searchFn(q);
    if (Array.isArray(res.items) && res.items.length > 0) {
      setRecentOptions(channel, q, res.items, sessionId);
    }
    const reply = res.markdownTable || `⚠️ Search failed: ${res.error ?? "no results"}`;
    return { handled: true, action: "web_search", reply };
  }

  if (decision.action === "youtube_action") {
    const sub = decision.youtubeSubAction ?? (decision.commentText ? "comment" : "play");
    const commentText = decision.commentText?.trim();
    if (sub === "play_and_comment" && decision.query && commentText) {
      const ytFn =
        deps?.youtubeFn ??
        (async (query: string, act: "play" | "search" | "comment", sel?: "first", cmt?: string, app?: boolean) =>
          (await import("../../tools/laptop/computer.js")).playYouTube(query, act, sel, cmt, app));
      const playReply = await ytFn(decision.query, "play", "first", undefined, false);
      const playedTitleMatch = playReply.match(/^Playing\s+"([^"]+)"/i);
      const activeTitle = playedTitleMatch?.[1] || taskCtx?.activeTarget?.title || decision.query;
      setActiveTarget(channel, { targetType: "youtube_video", title: activeTitle }, sessionId);
      setPendingActionApproval(
        channel,
        {
          intent: "ACTION_APPROVAL",
          platform: "youtube",
          actionType: "youtube.comment",
          target: activeTitle,
          targetTitle: activeTitle,
          params: { commentText, mediaSubtype: "video" },
          approvalState: "pending",
          createdAt: Date.now(),
          expiresAt: Date.now() + 5 * 60 * 1000,
        },
        sessionId
      );
      return {
        handled: true,
        action: "youtube_action",
        reply: `${playReply}\n\n⏸️ Prepared comment "${commentText}" on "${activeTitle}". Reply "yes" or "approve" to publish, or "cancel" to abort.`,
      };
    }
    if (sub === "comment" && commentText) {
      const activeTitle = taskCtx?.activeTarget?.title || decision.query || "YouTube video";
      const activeId = taskCtx?.activeTarget?.id;
      setPendingActionApproval(
        channel,
        {
          intent: "ACTION_APPROVAL",
          platform: "youtube",
          actionType: "youtube.comment",
          target: activeId || activeTitle,
          targetTitle: activeTitle,
          params: { commentText, mediaSubtype: "video" },
          approvalState: "pending",
          createdAt: Date.now(),
          expiresAt: Date.now() + 5 * 60 * 1000,
        },
        sessionId
      );
      return {
        handled: true,
        action: "youtube_action",
        reply: `⏸️ Prepared comment "${commentText}" on "${activeTitle}". Reply "yes" or "approve" to publish, or "cancel" to abort.`,
      };
    }

    const q = decision.query || rawInput;
    const ytFn =
      deps?.youtubeFn ??
      (async (query: string, act: "play" | "search" | "comment", sel?: "first", cmt?: string, app?: boolean) =>
        (await import("../../tools/laptop/computer.js")).playYouTube(query, act, sel, cmt, app));
    const reply = await ytFn(q, sub === "play_and_comment" ? "play" : sub, "first", commentText, false);
    return { handled: true, action: "youtube_action", reply };
  }

  if (decision.action === "system_info") {
    const sysFn =
      deps?.systemInfoFn ?? (async () => (await import("../../tools/dispatcher.js")).dispatchTool("system.info", {}));
    const info = await sysFn();
    return {
      handled: true,
      action: "system_info",
      reply: `💻 **System Info:**\n\`\`\`json\n${JSON.stringify(info, null, 2)}\n\`\`\``,
    };
  }

  if (decision.action === "file_op" || decision.action === "multi_step_plan") {
    const busFn =
      deps?.runAgentBusFn ??
      (async (goal: string, ch: string, sid?: string) =>
        (await import("../../orchestration/agentBus.js")).runAgentBus({
          userGoal: goal,
          requestId: `cc-${Date.now()}`,
          channel: ch as "tui" | "telegram" | "voice" | "web",
          sessionId: sid,
        }));
    const reply = await busFn(rawInput, channel, sessionId);
    return { handled: true, action: decision.action, reply };
  }

  return { handled: false, action: "chat", reply: "" };
}
