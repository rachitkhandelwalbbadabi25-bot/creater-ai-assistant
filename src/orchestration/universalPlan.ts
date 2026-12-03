// ════════════════════════════════════════════════════════════════════════════════
// src/orchestration/universalPlan.ts — Universal Multi-Action Plan & Decomposer
// Provides structured, dependency-aware task decomposition, target continuity,
// execution method selection (NATIVE -> DOM/MCP -> DESKTOP CUA), and evidence-
// based status tracking across all supported platforms.
// ════════════════════════════════════════════════════════════════════════════════

import { createLogger } from "@utils/logger.js";

const log = createLogger("orchestration/universalPlan");

export type ActionStatus =
  | "pending"
  | "running"
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "timed_out"
  | "partially_completed"
  | "verification_failed"
  | "cancelled"
  | "skipped";

export type ExecutionMethod = "native" | "dom" | "mcp" | "cua" | "llm";

export type ApprovalState =
  | "not_required"
  | "pending"
  | "approved"
  | "rejected"
  | "cancelled"
  | "expired"
  | "modified";

export type UniversalIntentCategory =
  | "information_retrieval"
  | "web_search"
  | "navigation"
  | "application_control"
  | "system_control"
  | "file_operation"
  | "content_creation"
  | "editing"
  | "communication"
  | "social_media_action"
  | "media_playback"
  | "data_extraction"
  | "summarization"
  | "scheduling"
  | "memory_operation"
  | "multi_step_workflow"
  | "follow_up"
  | "cancellation"
  | "approval_response";

export interface VerificationEvidence {
  verified: boolean;
  status: "VERIFIED" | "NOT_VERIFIED" | "VERIFICATION_UNAVAILABLE";
  method: string;
  expected?: string;
  observed?: string;
  reason: string;
  timestamp: number;
}

export interface RetryPolicy {
  maxAttempts: number;
  backoffMs: number;
  allowRetryAfterSideEffect: boolean;
}

export interface PlannedAction {
  id: string;
  type: string;
  category: UniversalIntentCategory;
  platform?: string;
  target?: string;
  targetFromStep?: string;
  params: Record<string, unknown>;
  dependsOn: string[];
  method: ExecutionMethod;
  fallbackMethods: ExecutionMethod[];
  expectedOutcome: string;
  requiresApproval: boolean;
  approvalState: ApprovalState;
  idempotent: boolean;
  timeoutMs: number;
  retryPolicy: RetryPolicy;
  status: ActionStatus;
  verificationRequirement: string;
  result?: unknown;
  evidence?: VerificationEvidence;
  error?: string;
}

export interface SharedTargetContext {
  targetType?: "youtube_video" | "youtube_channel" | "url" | "file" | "app" | "contact" | "product" | "generic";
  id?: string;
  url?: string;
  title?: string;
  channelName?: string;
  filePath?: string;
  app?: string;
  recipient?: string;
  verified?: boolean;
  metadata?: Record<string, unknown>;
}

export interface UniversalExecutionPlan {
  planId: string;
  rawInput: string;
  normalizedInput: string;
  language: "english" | "hinglish" | "hindi";
  script: "roman" | "devanagari";
  intents: UniversalIntentCategory[];
  actions: PlannedAction[];
  sharedContext: SharedTargetContext;
  overallStatus: ActionStatus;
  createdAt: number;
}

export interface PlanValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface DecomposeContext {
  activeTarget?: SharedTargetContext;
  hasPendingApproval?: boolean;
}

const DEVANAGARI_REGEX = /[\u0900-\u097F]/;
const HINGLISH_HINT_REGEX =
  /\b(ab|abhi|aur|bhai|chala|chalao|dekh|dekho|kar|karo|ki|ka|ko|likh|likho|pe|par|pehla|pehli|sabse|yaar)\b/i;

const NEGATED_COMMENT_REGEX =
  /\b(?:don'?t|do\s+not|without|skip|mat|na)\s+(?:add\s+a?\s*)?(?:comment|commenting)\b/i;

const YOUTUBE_HINT_REGEX =
  /\b(youtube|yt|livestream|live\s+stream|livestreaming|live\s+streaming|broadcast|replay|stream)\b/i;

const LIVE_NOW_REGEX =
  /\b(currently\s+live|live\s+now|right\s+now\s+live|abhi\s+live|ongoing\s+live(?:stream)?|is\s+live)\b/i;

const REPLAY_REGEX =
  /\b(replay|past\s+livestream|completed\s+livestream|recorded\s+livestream|previous\s+livestream|last\s+stream)\b/i;

const LIVESTREAM_REGEX =
  /\b(livestream|live\s*stream|livestreaming|live\s*streaming|stream|broadcast|replay)\b/i;

export function detectLanguageAndScript(input: string): {
  language: "english" | "hinglish" | "hindi";
  script: "roman" | "devanagari";
} {
  if (DEVANAGARI_REGEX.test(input)) {
    return { language: "hindi", script: "devanagari" };
  }
  if (HINGLISH_HINT_REGEX.test(input)) {
    return { language: "hinglish", script: "roman" };
  }
  return { language: "english", script: "roman" };
}

/**
 * Splits a natural-language instruction into ordered clauses on "and", "then", "aur", "," or ";"
 * while preserving quoted strings and URLs intact.
 */
export function splitIntoActionClauses(input: string): string[] {
  const clauses: string[] = [];
  let current = "";
  let quoteChar: string | null = null;
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    const isWordApostrophe =
      ch === "'" && /\w/.test(input[i - 1] || "") && /\w/.test(input[i + 1] || "");
    if (!isWordApostrophe && (ch === '"' || ch === "'" || ch === "“" || ch === "”") && input[i - 1] !== "\\") {
      if (!quoteChar) {
        quoteChar = ch === "“" ? "”" : ch;
      } else if (ch === quoteChar || (quoteChar === "”" && ch === "”")) {
        quoteChar = null;
      }
      current += ch;
      i += 1;
      continue;
    }

    if (!quoteChar) {
      const rest = input.slice(i);
      const hardSepMatch = rest.match(/^(?:\s*;\s*|\s*,\s*(?:and\s+|then\s+)?|\s+(?:and\s+then|then)\s+)/i);
      const softAndMatch = !hardSepMatch ? rest.match(/^\s+(?:and|aur)\s+/i) : null;
      const afterSoftAnd = softAndMatch ? rest.slice(softAndMatch[0].length) : "";
      const softAndStartsNewAction =
        Boolean(softAndMatch) &&
        /^(?:(?:also|please|then|now|abhi|ab|kindly)\s+)*(?:open|launch|go\s+to|visit|search|research|find|look\s*up|create|make|write|save|read|view|cat|inspect|list|check|show|display|tell|explain|describe|summarize|summarise|compare|verify|delete|remove|send|message|dm|post|comment|play|watch|subscribe|like|add|buy|checkout|remind|set|cancel|run|execute|print|put|type|copy|move|rename|update|edit)\b/i.test(
          afterSoftAnd
        );
      const sepMatch = hardSepMatch || (softAndStartsNewAction ? softAndMatch : null);
      if (sepMatch) {
        const trimmed = current.trim();
        if (trimmed) clauses.push(trimmed);
        current = "";
        i += sepMatch[0].length;
        continue;
      }
    }

    current += ch;
    i += 1;
  }

  const tail = current.trim();
  if (tail) clauses.push(tail);
  return clauses.length > 0 ? clauses : [input.trim()];
}

/**
 * Normalizes a YouTube search query by removing action verbs, filler words,
 * platform specifiers, and secondary action instructions while preserving the
 * channel/subject and optional media type qualifier.
 */
export function normalizeYouTubeSearchQuery(
  rawClause: string,
  mediaSubtype: "currently_live" | "latest_livestream" | "livestream_replay" | "latest_video" | "channel_open" | "video"
): string {
  let q = rawClause
    .replace(/'s\b/gi, "")
    .replace(/["'“”]/g, " ")
    .replace(/[.!?]+/g, " ")
    .replace(/\b(?:ok|okay|now|abhi|ab|bhai|bro|yaar|hey|hello|please|kindly|can\s+you|could\s+you)\b/gi, " ")
    .replace(/\b(?:open|launch|play|watch|search|find|show\s+me|go\s+to|chala|chalao|dikha|click|subscribe|like|comment)\b/gi, " ")
    .replace(/\b(?:on|in|pe|par)\s+youtube\b/gi, " ")
    .replace(/\byoutube\b/gi, " ")
    .replace(/\b(?:the|this|that|his|her|their|a|an|my|its|some)\b/gi, " ")
    .replace(/\b(?:first|top|pehli|pehla|sabse\s+pehli|sabse\s+pehla|video|videos|result|results)\b/gi, " ")
    .replace(/\b(?:currently|right)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Strip possessive 's and orphan "of"
  q = q
    .replace(/'s\b/gi, "")
    .replace(/^(?:of|for|to|from)\s+/i, "")
    .replace(/\s+(?:of|for|to|from|ki|ka|ko)$/i, "")
    .replace(/\s+\b(?:of|ki|ka|ko)\b\s+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Strip raw stream/video modifiers so we can re-attach clean canonical qualifiers
  const subject = q
    .replace(/\b(newest|latest|recent|last|completed|past|recorded|live\s*streaming|livestreaming|live\s*stream|livestream|stream|broadcast|replay|live)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  const cleanSubject = subject || q;
  if (!cleanSubject) return "";

  if (mediaSubtype === "currently_live") {
    return `${cleanSubject} live`.trim();
  }
  if (mediaSubtype === "latest_livestream" || mediaSubtype === "livestream_replay") {
    return `${cleanSubject} livestream`.trim();
  }
  return cleanSubject;
}

function extractCommentTextFromClause(clause: string): string | undefined {
  const quoted = clause.match(/["'“](.+?)["'”]/);
  if (quoted && quoted[1]?.trim()) {
    return quoted[1].trim();
  }

  let body = clause
    .replace(/^(?:please\s+)?(?:and\s+|then\s+|aur\s+)?(?:add\s+a?\s*)?(?:comment|write\s+a?\s*comment|post\s+a?\s*comment|leave\s+a?\s*comment|reply)\b/i, "")
    .trim();

  // Handle "comment on latest livestream ... that <comment>"
  const thatMatch = body.match(/^(?:on|in|under|to|pe|par)\s+.+?\bthat\s+(.+)$/i);
  if (thatMatch && thatMatch[1]?.trim()) {
    body = thatMatch[1].trim();
  } else {
    body = body
      .replace(/\s+(?:on|in|under|to|pe|par)\s+(?:their|thier|the|this|that|his|her|its|video|videos|livestream|stream|youtube|it|post)\b[\s\S]*$/i, "")
      .replace(/^(?:that|saying)\s+/i, "")
      .replace(/\s+(?:on\s+youtube|now|abhi|ab|please)$/i, "")
      .trim();
  }

  return body ? body.replace(/^["'“]|["'”]$/g, "").trim() : undefined;
}

function makeAction(partial: Omit<PlannedAction, "status" | "approvalState" | "retryPolicy" | "timeoutMs"> & {
  timeoutMs?: number;
  retryPolicy?: RetryPolicy;
  approvalState?: ApprovalState;
}): PlannedAction {
  const defaultTimeout =
    partial.method === "llm" ||
    partial.type === "content.summarize" ||
    partial.type === "web.compare_prices" ||
    partial.type === "task.execute_step"
      ? 90000
      : 45000;
  return {
    ...partial,
    timeoutMs: partial.timeoutMs ?? defaultTimeout,
    approvalState: partial.approvalState ?? (partial.requiresApproval ? "pending" : "not_required"),
    retryPolicy: partial.retryPolicy ?? {
      maxAttempts: partial.idempotent ? 2 : 1,
      backoffMs: 500,
      allowRetryAfterSideEffect: false,
    },
    status: "pending",
  };
}

/**
 * Universal Multi-Action Task Decomposer.
 * Converts any natural-language user command into a dependency-aware,
 * verifiable UniversalExecutionPlan.
 */
export function decomposeTask(rawInput: string, context: DecomposeContext = {}): UniversalExecutionPlan {
  const trimmed = rawInput.trim();
  const normalizedInput = trimmed.replace(/\s+/g, " ");
  const { language, script } = detectLanguageAndScript(normalizedInput);
  const actions: PlannedAction[] = [];
  const intents = new Set<UniversalIntentCategory>();
  const prevMeta = context.activeTarget?.metadata ? { ...context.activeTarget.metadata } : undefined;
  if (prevMeta) {
    delete prevMeta.lastSummary;
    delete prevMeta.extractedText;
  }
  const sharedContext: SharedTargetContext = context.activeTarget
    ? { ...context.activeTarget, ...(prevMeta ? { metadata: prevMeta } : {}) }
    : {};

  // Check explicit cancellation or approval responses first
  if (/^(?:cancel|stop|abort|never\s*mind|nvm|mat\s+karo|band\s+karo)\b/i.test(normalizedInput)) {
    intents.add("cancellation");
    actions.push(
      makeAction({
        id: "action_1",
        type: "workflow.cancel",
        category: "cancellation",
        params: { rawInput: normalizedInput },
        dependsOn: [],
        method: "native",
        fallbackMethods: [],
        expectedOutcome: "Pending workflow or approval is cancelled cleanly.",
        requiresApproval: false,
        idempotent: true,
        verificationRequirement: "pending_state_cleared",
      })
    );
    return finalizePlan(trimmed, normalizedInput, language, script, intents, actions, sharedContext);
  }

  // Multi-site open command (e.g. "Open Instagram and YouTube", "Open YouTube and Instagram in separate tabs")
  const cleanedForSites = normalizedInput.replace(/[.!?]+$/g, "").trim();
  const multiSiteMatch = cleanedForSites.match(
    /^(?:(?:ok|okay|now|abhi|ab|please)\s+)*(?:open|launch|go\s+to)\s+(.+?)(?:\s+in\s+separate\s+tabs?(?:\s+at\s+the\s+same\s+time)?|\s+at\s+the\s+same\s+time)?$/i
  );
  if (multiSiteMatch && multiSiteMatch[1] && /\s+(?:and|aur|,)\s+/i.test(multiSiteMatch[1])) {
    const siteMap: Record<string, string> = {
      youtube: "https://www.youtube.com",
      instagram: "https://www.instagram.com",
      linkedin: "https://www.linkedin.com",
      github: "https://www.github.com",
      google: "https://www.google.com",
      reddit: "https://www.reddit.com",
      twitter: "https://x.com",
      x: "https://x.com",
      amazon: "https://www.amazon.in",
      flipkart: "https://www.flipkart.com",
      whatsapp: "https://web.whatsapp.com",
    };
    const siteTokens = multiSiteMatch[1].split(/\s*(?:,|and|aur)\s*/i).map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (siteTokens.length >= 2 && siteTokens.every((s) => Boolean(siteMap[s]))) {
      intents.add("navigation");
      intents.add("multi_step_workflow");
      for (const site of siteTokens) {
        const url = siteMap[site]!;
        actions.push(
          makeAction({
            id: `action_${actions.length + 1}`,
            type: "browser.navigate",
            category: "navigation",
            platform: site,
            target: url,
            params: { url, newTab: true },
            dependsOn: [],
            method: "dom",
            fallbackMethods: ["native", "cua"],
            expectedOutcome: `Opened ${url} in browser tab.`,
            requiresApproval: false,
            idempotent: true,
            verificationRequirement: "url_match",
          })
        );
      }
      return finalizePlan(trimmed, normalizedInput, language, script, intents, actions, sharedContext);
    }
  }

  // Fast path: standalone system metrics query (avoid splitting "CPU and RAM" on "and")
  if (
    /^(?:(?:bro|bhai|yaar|hey|ok|okay|please)\s+)*(?:check|show|get|display|tell\s+me)\s+(?:my\s+)?(?:(?:laptop|pc|computer|device)(?:'s)?\s+)?(?:system\s+info|system\s+status|system\s+metrics|cpu|ram|memory|battery)[\s\w,]*$/i.test(
      normalizedInput
    ) &&
    !/\b(create|write|save|open|search|research|play)\b/i.test(normalizedInput)
  ) {
    intents.add("system_control");
    actions.push(
      makeAction({
        id: "action_1",
        type: "system.info",
        category: "system_control",
        target: "system",
        params: { instruction: normalizedInput },
        dependsOn: [],
        method: "native",
        fallbackMethods: [],
        expectedOutcome: "System hardware and resource metrics retrieved.",
        requiresApproval: false,
        idempotent: true,
        verificationRequirement: "tool_result_verified",
      })
    );
    return finalizePlan(trimmed, normalizedInput, language, script, intents, actions, sharedContext);
  }

  // Check negated comment instruction (e.g. "Play the video but don't comment")
  const hasNegatedComment = NEGATED_COMMENT_REGEX.test(normalizedInput);
  const cleanedForClauses = normalizedInput
    .replace(/\b(?:but|and)\s+(?:don'?t|do\s+not|never)\s+(?:add\s+a?\s*)?(?:comment|commenting)\b[\s\S]*/i, "")
    .replace(/\bwithout\s+commenting\b[\s\S]*/i, "")
    .trim();

  const clauses = splitIntoActionClauses(cleanedForClauses);
  const isYouTubeDomain =
    YOUTUBE_HINT_REGEX.test(normalizedInput) ||
    (/\b(video|videos|song|songs|gaana|gana|music|track)\b/i.test(normalizedInput) &&
      /\b(play|watch|subscribe|comment|chala|chalao)\b/i.test(normalizedInput)) ||
    sharedContext.targetType === "youtube_video";

  let lastMediaActionId: string | undefined;
  let lastBrowserActionId: string | undefined;
  let lastResearchActionId: string | undefined;
  let lastSummaryActionId: string | undefined;
  let lastDirActionId: string | undefined;
  let lastFileActionId: string | undefined;
  let lastReadActionId: string | undefined;
  let lastProductActionId: string | undefined;

  for (const rawClause of clauses) {
    const clause = rawClause
      .replace(/^(?:(?:ok|okay|bro|bhai|yaar|hey|please|kindly|also|now|abhi|ab)\s+)+/i, "")
      .trim();
    if (!clause) continue;
    const lower = clause.toLowerCase();
    const idx = actions.length + 1;
    const actionId = `action_${idx}`;

    // 1. YouTube / Video Comment Clause
    if (
      !hasNegatedComment &&
      /\b(?:comment|write\s+a?\s*comment|post\s+a?\s*comment|leave\s+a?\s*comment)\b/i.test(lower)
    ) {
      const commentText = extractCommentTextFromClause(clause);
      const isCommentWithImplicitVideoTarget =
        !lastMediaActionId &&
        /\b(?:latest|newest|recent|livestream|live\s*stream|livestreaming|stream)\b/i.test(lower) &&
        !/\bthis\s+video\b/i.test(lower);

      if (isCommentWithImplicitVideoTarget) {
        // Decompose into resolve/open target video FIRST, then comment on that exact video
        const mediaSubtype: "currently_live" | "latest_livestream" | "livestream_replay" | "latest_video" =
          LIVE_NOW_REGEX.test(lower)
            ? "currently_live"
            : REPLAY_REGEX.test(lower)
              ? "livestream_replay"
              : LIVESTREAM_REGEX.test(lower)
                ? "latest_livestream"
                : "latest_video";
        const query = normalizeYouTubeSearchQuery(
          clause.replace(/\bthat\s+[\s\S]+$/i, ""),
          mediaSubtype
        );
        const selectId = `action_${actions.length + 1}`;
        intents.add("media_playback");
        actions.push(
          makeAction({
            id: selectId,
            type: "youtube.select_and_play",
            category: "media_playback",
            platform: "youtube",
            target: query,
            params: { query, mediaSubtype, action: "play", requireChannelVerification: true },
            dependsOn: [],
            method: "dom",
            fallbackMethods: ["native", "cua"],
            expectedOutcome: `Correct ${mediaSubtype} video for "${query}" is opened and playing.`,
            requiresApproval: false,
            idempotent: true,
            verificationRequirement: "youtube_playback_verified",
          })
        );
        lastMediaActionId = selectId;
      }

      const commentActionId = `action_${actions.length + 1}`;
      intents.add("social_media_action");
      actions.push(
        makeAction({
          id: commentActionId,
          type: "youtube.comment",
          category: "social_media_action",
          platform: "youtube",
          target: sharedContext.url || sharedContext.title,
          targetFromStep: lastMediaActionId,
          params: {
            commentText: commentText || "",
            missingCommentText: !commentText,
          },
          dependsOn: lastMediaActionId ? [lastMediaActionId] : [],
          method: "dom",
          fallbackMethods: ["cua"],
          expectedOutcome: `Comment "${commentText || ""}" is published on the verified target video.`,
          requiresApproval: true,
          idempotent: false,
          verificationRequirement: "youtube_comment_published",
        })
      );
      continue;
    }

    // 2. YouTube Subscribe / Like Clause
    if (isYouTubeDomain && /\b(subscribe|like)\b/i.test(lower)) {
      const subAction = /\bsubscribe\b/i.test(lower) ? "youtube.subscribe" : "youtube.like";
      intents.add("social_media_action");
      actions.push(
        makeAction({
          id: actionId,
          type: subAction,
          category: "social_media_action",
          platform: "youtube",
          targetFromStep: lastMediaActionId,
          params: { action: subAction === "youtube.subscribe" ? "subscribe" : "like" },
          dependsOn: lastMediaActionId ? [lastMediaActionId] : [],
          method: "dom",
          fallbackMethods: ["cua"],
          expectedOutcome: `Action ${subAction} completed on target YouTube channel/video.`,
          requiresApproval: subAction === "youtube.subscribe",
          idempotent: true,
          verificationRequirement: "dom_state_changed",
        })
      );
      continue;
    }

    // 3. YouTube Playback / Channel / Livestream Clause
    if (
      isYouTubeDomain &&
      (/\b(play|watch|open|search|find|chala|chalao|dikha)\b/i.test(lower) || LIVESTREAM_REGEX.test(lower))
    ) {
      const isSearchOnly = /^(?:search|find|show\s+me)\b/i.test(lower) && !/\bplay\b/i.test(lower);
      const isOpenChannelOnly =
        /^open\s+/i.test(lower) && !LIVESTREAM_REGEX.test(lower) && !/\b(video|latest|newest|play)\b/i.test(lower);

      const mediaSubtype:
        | "currently_live"
        | "latest_livestream"
        | "livestream_replay"
        | "latest_video"
        | "channel_open"
        | "video" = LIVE_NOW_REGEX.test(lower)
        ? "currently_live"
        : REPLAY_REGEX.test(lower)
          ? "livestream_replay"
          : LIVESTREAM_REGEX.test(lower)
            ? "latest_livestream"
            : isOpenChannelOnly
              ? "channel_open"
              : /\b(latest|newest|recent)\b/i.test(lower)
                ? "latest_video"
                : "video";

      const query = normalizeYouTubeSearchQuery(clause, mediaSubtype);
      intents.add(isSearchOnly || isOpenChannelOnly ? "navigation" : "media_playback");
      actions.push(
        makeAction({
          id: actionId,
          type: isSearchOnly ? "youtube.search" : isOpenChannelOnly ? "youtube.open_channel" : "youtube.select_and_play",
          category: isSearchOnly || isOpenChannelOnly ? "navigation" : "media_playback",
          platform: "youtube",
          target: query,
          params: {
            query,
            mediaSubtype,
            action: isSearchOnly ? "search" : "play",
            requireChannelVerification: true,
          },
          dependsOn: [],
          method: isSearchOnly || isOpenChannelOnly ? "native" : "dom",
          fallbackMethods: ["native", "cua"],
          expectedOutcome: isSearchOnly
            ? `YouTube search results opened for "${query}".`
            : `Verified ${mediaSubtype} video for "${query}" is playing.`,
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: isSearchOnly ? "url_match" : "youtube_playback_verified",
        })
      );
      lastMediaActionId = actionId;
      continue;
    }

    // 4. Open Browser / Navigate Clause
    if (/^(?:open|launch|start)\s+(?:my\s+|the\s+)?(?:web\s+)?browser\b/i.test(lower)) {
      intents.add("navigation");
      actions.push(
        makeAction({
          id: actionId,
          type: "browser.open",
          category: "navigation",
          platform: "browser",
          target: "browser",
          params: {},
          dependsOn: [],
          method: "dom",
          fallbackMethods: ["native", "cua"],
          expectedOutcome: "Browser session is open and ready.",
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "browser_session_ready",
        })
      );
      lastBrowserActionId = actionId;
      continue;
    }

    // 5. Web Search / Find News / Find Product Clause
    if (/^(?:search(?:\s+(?:for|about))?|find|look\s*up|research)\b/i.test(lower)) {
      const searchQuery = clause
        .replace(/^(?:please\s+)?(?:search(?:\s+(?:for|about))?|find|look\s*up|research)\s+/i, "")
        .trim();
      intents.add("web_search");
      actions.push(
        makeAction({
          id: actionId,
          type: "browser.search",
          category: "web_search",
          platform: "web",
          target: searchQuery,
          params: { query: searchQuery },
          dependsOn: lastBrowserActionId ? [lastBrowserActionId] : [],
          method: "dom",
          fallbackMethods: ["mcp", "cua"],
          expectedOutcome: `Relevant results found for "${searchQuery}".`,
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "search_results_non_empty",
        })
      );
      lastResearchActionId = actionId;
      if (/\b(product|item|laptop|phone|keyboard|shoe|book)\b/i.test(lower)) {
        lastProductActionId = actionId;
      }
      continue;
    }

    // 5b. Create Folder / Directory Clause
    if (/\b(?:create|make|new)\s+(?:a\s+)?(?:folder|directory|dir)\b/i.test(lower)) {
      const dirMatch = clause.match(/\b(?:folder|directory|dir)\s+(?:named\s+|called\s+)?["'“]?([a-zA-Z0-9_.:/\\-]+)["'”]?/i);
      const dirName = dirMatch?.[1]?.trim() || `creater_dir_${Date.now()}`;
      intents.add("file_operation");
      actions.push(
        makeAction({
          id: actionId,
          type: "fs.create_directory",
          category: "file_operation",
          target: dirName,
          params: { path: dirName, instruction: clause },
          dependsOn: [],
          method: "native",
          fallbackMethods: ["mcp"],
          expectedOutcome: `Directory "${dirName}" created.`,
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "directory_exists",
        })
      );
      lastDirActionId = actionId;
      continue;
    }

    // 5c. System Info / Diagnostics Clause (CPU, RAM, battery, system stats)
    if (/\b(?:system\s+info|cpu\s+and\s+ram|ram\s+usage|cpu\s+usage|battery\s+status|system\s+status|check\s+(?:my\s+)?(?:system|cpu|ram|battery))\b/i.test(lower)) {
      intents.add("system_control");
      actions.push(
        makeAction({
          id: actionId,
          type: "system.info",
          category: "system_control",
          target: "system",
          params: { instruction: clause },
          dependsOn: [],
          method: "native",
          fallbackMethods: [],
          expectedOutcome: "System hardware and resource metrics retrieved.",
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "tool_result_verified",
        })
      );
      lastResearchActionId = actionId;
      continue;
    }

    // 5d. Read File Clause (handles "Read the file path", "Read ../../etc/hosts", "show me .env file")
    if (
      /\b(?:read|view|cat|inspect|show\s+me)\b/i.test(lower) &&
      (/\bfile\b/i.test(lower) ||
        /\.\.[\\/]/.test(clause) ||
        /(?:^|\s)\.env(?:\.[\w.-]+)?(?=\s|$|[.,!?])/i.test(lower) ||
        /(?:^|\s)[\w.-]+[\\/][\w.-]+\.[a-z0-9]{1,6}\b/i.test(clause))
    ) {
      const pathMatch =
        clause.match(/\bfile\s+["'“]?([a-zA-Z0-9_.\-/:\\~]+)["'”]?/i) ||
        clause.match(/["'“]?(\.\.[\\/][^\s"'”]+)["'”]?/) ||
        clause.match(/(?:^|\s)(\.env(?:\.[\w.-]+)?)(?=\s|$|[.,!?])/i) ||
        clause.match(/\b(?:read|view|cat|inspect|show(?:\s+me)?)\s+(?:the\s+)?["'“]?([a-zA-Z0-9_.\-/:\\~]+[\\/][^\s"'”]+|[a-zA-Z0-9_.\-]+\.[a-zA-Z0-9]{1,6})["'”]?/i);
      const filePath = pathMatch?.[1]?.trim();
      if (filePath) {
        intents.add("file_operation");
        actions.push(
          makeAction({
            id: actionId,
            type: "fs.read_file",
            category: "file_operation",
            target: filePath,
            params: { path: filePath, instruction: clause },
            dependsOn: lastFileActionId ? [lastFileActionId] : [],
            method: "native",
            fallbackMethods: [],
            expectedOutcome: `Read contents of "${filePath}".`,
            requiresApproval: false,
            idempotent: true,
            verificationRequirement: "tool_result_verified",
          })
        );
        lastReadActionId = actionId;
        continue;
      }
    }

    // Skip redundant trailing display clause right after fs.read_file ("and tell me what is inside")
    if (
      lastReadActionId &&
      /^(?:tell\s+me\s+what(?:'s|\s+is)\s+inside|show\s+(?:me\s+)?(?:its\s+)?contents?|print\s+it)$/i.test(lower)
    ) {
      continue;
    }

    // Explain / analyze / describe right after fs.read_file ("read foo.py and explain what it does")
    if (
      lastReadActionId &&
      /\b(?:explain|describe|analyze|analyse|summarize|summarise)\b/i.test(lower)
    ) {
      intents.add("summarization");
      actions.push(
        makeAction({
          id: actionId,
          type: "content.summarize",
          category: "summarization",
          targetFromStep: lastReadActionId,
          params: { instruction: clause },
          dependsOn: [lastReadActionId],
          method: "llm",
          fallbackMethods: [],
          expectedOutcome: "Read file contents explained accurately.",
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "non_empty_output",
        })
      );
      lastSummaryActionId = actionId;
      continue;
    }

    // 5e. List Directory Clause ("check what files exist in <dir>", "list files in <dir>")
    if (/\b(?:list|show|check)\b[\s\S]*\b(?:files?|contents?|entries)\b[\s\S]*\b(?:in|inside|under|of)\s+["'“]?([a-zA-Z0-9_.\-/:\\~]+)["'”]?/i.test(clause)) {
      const listMatch = clause.match(/\b(?:in|inside|under|of)\s+["'“]?([a-zA-Z0-9_.\-/:\\~]+)["'”]?/i);
      const dirPath = listMatch?.[1]?.replace(/[.!?]+$/, "").trim() || ".";
      intents.add("file_operation");
      actions.push(
        makeAction({
          id: actionId,
          type: "fs.list_directory",
          category: "file_operation",
          target: dirPath,
          params: { path: dirPath, instruction: clause },
          dependsOn: lastFileActionId ? [lastFileActionId] : lastDirActionId ? [lastDirActionId] : [],
          method: "native",
          fallbackMethods: [],
          expectedOutcome: `Listed files in "${dirPath}".`,
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "tool_result_verified",
        })
      );
      continue;
    }

    // 6. Save / Create Document / File / Code / Config / HTML Page Clause (check BEFORE summarize so "save a short summary into path.txt" works)
    if (
      /\b(save|write|create)\b/i.test(lower) &&
      (/\b(document|doc|file|note|report|script|code|program|config|html\s+page|webpage|web\s+page)\b/i.test(lower) ||
        /\b(?:into|in|to|at|as)\s+["'“]?[a-zA-Z0-9_.\-/\\]+\.[a-zA-Z0-9]{1,6}["'”]?/i.test(clause))
    ) {
      const saveAsMatch = clause.match(/\b(?:as|named|with\s+name)\s+["'“]?([a-zA-Z0-9_.\-/\\\s]+?)["'”]?[.!?]*$/i);
      const intoPathMatch = !saveAsMatch
        ? clause.match(/\b(?:into|in|to|at)\s+["'“]?([a-zA-Z0-9_.\-/\\]+\.[a-zA-Z0-9]{1,6})["'”]?/i)
        : null;
      const fileMatch = !saveAsMatch && !intoPathMatch ? clause.match(/\bfile\s+["'“]?([a-zA-Z0-9_.\-/\\]+)["'”]?/i) : null;
      const fileName = (saveAsMatch?.[1] || intoPathMatch?.[1] || fileMatch?.[1])?.trim();
      const inlineContentMatch = clause.match(
        /\b(?:with(?:\s+(?:content|text|body))?|saying|containing)\s+["'“]?(.+?)["'”]?[.!?]*$/i
      );
      const inlineContent =
        inlineContentMatch?.[1] && !/^name\s+/i.test(inlineContentMatch[1])
          ? inlineContentMatch[1].trim()
          : undefined;

      // If saving a summary right after a search/research step without an explicit summarize step yet, insert content.summarize first
      if (/\bsummary\b|\bsummarize\b|\bsummarise\b/i.test(lower) && lastResearchActionId && !lastSummaryActionId && !inlineContent) {
        const sumId = `action_${actions.length + 1}`;
        intents.add("summarization");
        actions.push(
          makeAction({
            id: sumId,
            type: "content.summarize",
            category: "summarization",
            targetFromStep: lastResearchActionId,
            params: { instruction: clause },
            dependsOn: [lastResearchActionId],
            method: "llm",
            fallbackMethods: ["dom"],
            expectedOutcome: "Extracted research summarized concisely.",
            requiresApproval: false,
            idempotent: true,
            verificationRequirement: "non_empty_output",
          })
        );
        lastSummaryActionId = sumId;
      }

      const writeId = `action_${actions.length + 1}`;
      intents.add("file_operation");
      const deps = [lastSummaryActionId || lastResearchActionId, lastDirActionId].filter(Boolean) as string[];
      actions.push(
        makeAction({
          id: writeId,
          type: "fs.write_document",
          category: "file_operation",
          target: fileName,
          targetFromStep: lastSummaryActionId || lastDirActionId,
          params: {
            instruction: clause,
            ...(fileName ? { fileName } : {}),
            ...(inlineContent ? { content: inlineContent } : {}),
          },
          dependsOn: deps,
          method: "native",
          fallbackMethods: ["mcp", "cua"],
          expectedOutcome: "Document created and saved to disk.",
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "file_exists",
        })
      );
      lastFileActionId = writeId;
      continue;
    }

    // 6b. Verify File Contents Clause
    if (/\b(?:verify|check|inspect)\b[\s\S]*\b(?:contents?|file|it)\b/i.test(lower) && lastFileActionId) {
      intents.add("file_operation");
      actions.push(
        makeAction({
          id: actionId,
          type: "fs.verify_file",
          category: "file_operation",
          targetFromStep: lastFileActionId,
          params: { instruction: clause },
          dependsOn: [lastFileActionId],
          method: "native",
          fallbackMethods: ["mcp"],
          expectedOutcome: "File existence and contents verified.",
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "file_exists",
        })
      );
      continue;
    }

    // 7. Summarize / Extract Clause
    if (/\b(summarize|summary|extract|compare\s+(?:its\s+)?price|compare)\b/i.test(lower)) {
      const isPriceCompare = /\bcompare\b/i.test(lower);
      intents.add(isPriceCompare ? "data_extraction" : "summarization");
      const deps = [lastResearchActionId || lastBrowserActionId].filter(Boolean) as string[];
      actions.push(
        makeAction({
          id: actionId,
          type: isPriceCompare ? "web.compare_prices" : "content.summarize",
          category: isPriceCompare ? "data_extraction" : "summarization",
          targetFromStep: lastResearchActionId || lastProductActionId,
          params: { instruction: clause },
          dependsOn: deps,
          method: "llm",
          fallbackMethods: ["dom"],
          expectedOutcome: isPriceCompare ? "Prices compared across candidates." : "Extracted content summarized accurately.",
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "non_empty_output",
        })
      );
      lastSummaryActionId = actionId;
      continue;
    }

    // 8. Add to cart / Purchase / Checkout Clause
    if (/\b(add\s+(?:it\s+)?to\s+(?:my\s+)?cart|checkout|buy|purchase)\b/i.test(lower)) {
      const isPurchase = /\b(checkout|buy|purchase)\b/i.test(lower);
      intents.add("social_media_action");
      actions.push(
        makeAction({
          id: actionId,
          type: isPurchase ? "commerce.purchase" : "commerce.add_to_cart",
          category: "social_media_action",
          platform: "web",
          targetFromStep: lastProductActionId || lastResearchActionId,
          params: { instruction: clause },
          dependsOn: [lastSummaryActionId || lastProductActionId || lastResearchActionId].filter(Boolean) as string[],
          method: "dom",
          fallbackMethods: ["cua"],
          expectedOutcome: isPurchase ? "Purchase completed after approval." : "Product added to cart.",
          requiresApproval: isPurchase,
          idempotent: !isPurchase,
          verificationRequirement: "cart_or_order_updated",
        })
      );
      continue;
    }

    // 9. Open Saved Document / Follow-up Open Clause
    if (/^(?:open|show)\s+(?:(?:that|the|this)\s+(?:saved\s+)?(?:document|file|report|note)|it)\b/i.test(lower)) {
      intents.add("file_operation");
      const deps = lastFileActionId ? [lastFileActionId] : [];
      actions.push(
        makeAction({
          id: actionId,
          type: "system.open_path",
          category: "file_operation",
          target: sharedContext.filePath,
          targetFromStep: lastFileActionId,
          params: { instruction: clause },
          dependsOn: deps,
          method: "native",
          fallbackMethods: ["cua"],
          expectedOutcome: "Saved document is opened and visible.",
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "file_opened",
        })
      );
      continue;
    }

    // 10. Generic Fallback Action (never discard!)
    intents.add("multi_step_workflow");
    actions.push(
      makeAction({
        id: actionId,
        type: "task.execute_step",
        category: "multi_step_workflow",
        params: { instruction: clause },
        dependsOn: actions.length > 0 ? [actions[actions.length - 1]!.id] : [],
        method: "dom",
        fallbackMethods: ["native", "mcp", "cua", "llm"],
        expectedOutcome: `Completed step: ${clause}`,
        requiresApproval: /\b(send|post|delete|remove|submit|pay|purchase)\b/i.test(lower),
        idempotent: false,
        verificationRequirement: "tool_result_verified",
      })
    );
  }

  if (actions.length > 1) {
    intents.add("multi_step_workflow");
  }

  return finalizePlan(trimmed, normalizedInput, language, script, intents, actions, sharedContext);
}

function finalizePlan(
  rawInput: string,
  normalizedInput: string,
  language: "english" | "hinglish" | "hindi",
  script: "roman" | "devanagari",
  intents: Set<UniversalIntentCategory>,
  actions: PlannedAction[],
  sharedContext: SharedTargetContext
): UniversalExecutionPlan {
  const plan: UniversalExecutionPlan = {
    planId: `plan_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    rawInput,
    normalizedInput,
    language,
    script,
    intents: Array.from(intents),
    actions,
    sharedContext,
    overallStatus: "pending",
    createdAt: Date.now(),
  };

  log.info("[UNIVERSAL_PLAN_DECOMPOSED]", {
    planId: plan.planId,
    intents: plan.intents,
    actionCount: plan.actions.length,
    actionTypes: plan.actions.map((a) => a.type),
  });

  return plan;
}

/**
 * Validates plan structure, dependencies, target continuity, and approval flags
 * before any execution begins.
 */
export function validateExecutionPlan(plan: UniversalExecutionPlan): PlanValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const seenIds = new Set<string>();

  if (!plan.actions || plan.actions.length === 0) {
    errors.push("Execution plan contains zero actions.");
    return { valid: false, errors, warnings };
  }

  for (const action of plan.actions) {
    if (seenIds.has(action.id)) {
      errors.push(`Duplicate action id detected: ${action.id}`);
    }
    seenIds.add(action.id);

    for (const dep of action.dependsOn) {
      if (!seenIds.has(dep) && !plan.actions.some((a) => a.id === dep)) {
        errors.push(`Action ${action.id} depends on unknown action ${dep}`);
      }
      if (dep === action.id) {
        errors.push(`Action ${action.id} cannot depend on itself`);
      }
    }

    if (action.targetFromStep && !plan.actions.some((a) => a.id === action.targetFromStep)) {
      errors.push(`Action ${action.id} references missing targetFromStep ${action.targetFromStep}`);
    }

    if (action.type === "youtube.comment" && action.params.missingCommentText === true) {
      warnings.push(`Action ${action.id} (youtube.comment) is missing explicit comment text.`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Computes overall plan status from individual action statuses.
 * Never reports "completed" when any action failed, awaits approval, or failed verification.
 */
export function computePlanOverallStatus(actions: PlannedAction[]): ActionStatus {
  if (actions.length === 0) return "failed";
  const statuses = actions.map((a) => a.status);

  if (statuses.every((s) => s === "completed")) return "completed";
  if (statuses.some((s) => s === "awaiting_approval")) {
    return statuses.some((s) => s === "completed") ? "partially_completed" : "awaiting_approval";
  }
  if (statuses.some((s) => s === "verification_failed")) {
    return statuses.some((s) => s === "completed") ? "partially_completed" : "verification_failed";
  }
  if (statuses.some((s) => s === "failed" || s === "timed_out")) {
    return statuses.some((s) => s === "completed") ? "partially_completed" : statuses.every((s) => s === "timed_out") ? "timed_out" : "failed";
  }
  if (statuses.some((s) => s === "cancelled")) {
    return statuses.some((s) => s === "completed") ? "partially_completed" : "cancelled";
  }
  if (statuses.some((s) => s === "running")) return "running";
  return "pending";
}

/**
 * Generates an accurate, evidence-backed summary directly from actual action states.
 * Never claims unverified or failed actions succeeded.
 */
export function formatPlanExecutionSummary(plan: UniversalExecutionPlan): string {
  const overall = computePlanOverallStatus(plan.actions);
  const completed = plan.actions.filter((a) => a.status === "completed");
  const awaiting = plan.actions.filter((a) => a.status === "awaiting_approval");
  const failed = plan.actions.filter(
    (a) => a.status === "failed" || a.status === "timed_out" || a.status === "verification_failed"
  );

  const lines: string[] = [];
  for (const a of plan.actions) {
    if (a.status === "completed") {
      const verifiedTag = a.evidence?.verified ? " (verified)" : " (unverified)";
      lines.push(`✅ ${a.type}${verifiedTag}: ${a.evidence?.observed || a.expectedOutcome}`);
    } else if (a.status === "awaiting_approval") {
      lines.push(`⏸️ ${a.type}: Awaiting user approval before executing external side effect.`);
    } else if (a.status === "verification_failed") {
      lines.push(`⚠️ ${a.type}: Verification failed — ${a.evidence?.reason || a.error || "outcome not confirmed"}`);
    } else if (a.status === "timed_out") {
      lines.push(`⏱️ ${a.type}: Timed out — ${a.error || "action exceeded timeout"}`);
    } else if (a.status === "failed") {
      lines.push(`❌ ${a.type}: Failed — ${a.error || "unknown error"}`);
    } else if (a.status === "cancelled") {
      lines.push(`🛑 ${a.type}: Cancelled.`);
    } else if (a.status === "skipped") {
      lines.push(`⏭️ ${a.type}: Skipped due to upstream failure.`);
    }
  }

  const header =
    overall === "completed"
      ? `Completed all ${completed.length} action(s) with verification.`
      : overall === "awaiting_approval"
        ? `Action prepared and awaiting your approval.`
        : overall === "cancelled"
          ? `Execution cancelled.`
          : overall === "timed_out"
            ? `Execution timed out (${failed.length} action(s) timed out).`
            : overall === "partially_completed"
              ? `Partially completed (${completed.length}/${plan.actions.length} succeeded; ${awaiting.length} awaiting approval, ${failed.length} failed).`
              : overall === "verification_failed"
                ? `Action attempted, but verification failed.`
                : `Execution failed (${failed.length} action(s) failed).`;

  const summaryDetail =
    typeof plan.sharedContext?.metadata?.lastSummary === "string" &&
    plan.sharedContext.metadata.lastSummary.trim().length > 0
      ? `\n\n${plan.sharedContext.metadata.lastSummary.trim()}`
      : "";

  return `${header}\n${lines.join("\n")}${summaryDetail}`;
}
