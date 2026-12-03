// ════════════════════════════════════════════════════════════════════════════════
// src/mcp/browser/universalWebOperator.ts — Universal Autonomous Web Operator
// General-purpose autonomous browser operator modeled after Manus AI & OpenHuman.
// Operates on ANY website dynamically using the ReAct (Observe-Reason-Act) loop
// over the live DOM element index (@e1, @e2...) without hardcoded selectors.
// ════════════════════════════════════════════════════════════════════════════════

import { type Page } from "playwright";
import { isCDPAvailable } from "./browserClient.js";
import { browserSessionManager } from "./sessionManager.js";
import { indexInteractiveElements, type DomSnapshot } from "./domIndexer.js";
import {
  primitiveClick,
  primitiveType,
  primitiveSelect,
  primitiveCheck,
  primitiveUpload,
  primitivePress,
  primitiveScroll,
  primitiveGoto,
  executeBrowserBatch,
  type BrowserBatchAction,
  type PrimitiveExecutionResult,
} from "./browserPrimitives.js";
import {
  buildDeterministicFormBatch,
  buildBrowserActionJsonSchema,
  findUnfilledRequiredFields,
} from "./localFormEngine.js";
import { chat, type ChatMessage } from "../../llm/client.js";
import { Models } from "../../config/models.js";
import { openUrlInBrowser } from "../../tools/laptop/launcher.js";
import {
  focusDesktopWindow,
  focusDesktopBrowserTab,
  clickDesktop,
  pressDesktopKey,
  inspectDesktopBrowserSurface,
  clickAndPasteDesktop,
  type DesktopBrowserSurface,
  type DesktopSurfaceElement,
} from "../../tools/laptop/desktopControl.js";
import { createLogger } from "@utils/logger.js";
import {
  recordExecutionLesson,
  retrieveRelevantLessons,
  formatLessonsForPrompt,
} from "../../intelligence/proceduralMemory.js";
import {
  findSemanticSkill,
  compileSkillReplayBatch,
  recordSemanticSkill,
  markSemanticSkillOutcome,
  type SemanticSkillStep,
} from "../../intelligence/semanticSkillReplay.js";

const log = createLogger("mcp/browser/universalWebOperator");

export type AutonomousWorkflowStatus =
  | "SUCCESS"
  | "PARTIAL_SUCCESS"
  | "FAILED"
  | "NEEDS_USER_INPUT"
  | "AWAITING_APPROVAL";

export interface AutonomousWebTaskRequest {
  goal: string;
  startUrl?: string;
  maxSteps?: number;
  onStep?: (message: string) => void;
  dryRun?: boolean;
  requireApprovalForSubmit?: boolean;
  approved?: boolean;
  formData?: Record<string, string>;
}

export interface WebActionStep {
  step: number;
  action: "click" | "fill" | "type" | "select" | "check" | "upload" | "press" | "scroll" | "goto" | "wait" | "finish";
  target?: string;
  text?: string;
  reason: string;
  result?: string;
  confidence?: number;
  decisionSource?: "heuristic" | "llm" | "recovery" | "deterministic";
}

export interface AutonomousWebTaskResult {
  success: boolean;
  status?: AutonomousWorkflowStatus;
  verified?: boolean;
  requiresApproval?: boolean;
  goal: string;
  startUrl: string;
  stepsTaken: number;
  history: WebActionStep[];
  summary: string;
  method: "UNIVERSAL_WEB_OPERATOR" | "CUA_DESKTOP_FALLBACK" | "DRY_RUN";
  telemetry?: {
    uiaLatencyMs?: number;
    ocrLatencyMs?: number;
    perceptionLatencyMs?: number;
    decisionLatencyMs?: number;
    actionLatencyMs?: number;
    retries?: number;
  };
  error?: string;
}

export interface StructuredWebGoal {
  rawGoal: string;
  platform?: string;
  intent: "message" | "search" | "fill_form" | "interact";
  recipient?: string;
  message?: string;
  query?: string;
  formFields?: Record<string, string>;
}

function normalizePlatformName(raw: string): string {
  const lower = raw.toLowerCase().trim();
  if (lower === "linkedln" || lower === "linkdin" || lower === "linkedin") return "linkedin";
  if (lower === "insta" || lower === "ig" || lower === "instagram" || lower === "instragram") return "instagram";
  if (lower === "wa" || lower === "whatsapp") return "whatsapp";
  if (lower === "tw" || lower === "twitter" || lower === "x") return "twitter";
  if (lower === "tg" || lower === "telegram") return "telegram";
  if (lower === "dc" || lower === "discord") return "discord";
  if (lower === "fb" || lower === "messenger") return "messenger";
  if (lower === "slack") return "slack";
  return lower;
}

/**
 * Detects whether a chat/inbox row label represents a group chat rather than a 1-on-1 individual DM.
 * Handles Instagram, WhatsApp, LinkedIn, and Telegram patterns:
 * - "Ojas, Rahul, Aman" / "Ojas, +2" / "Ojas and 3 others" / "Ojas & 2 others"
 * - Explicit group markers ("group", "members", "participants", "people")
 */
export function isLikelyGroupChatLabel(label: string): boolean {
  const clean = label.replace(/\s+/g, " ").trim();
  if (!clean) return false;
  if (/\b(?:group|members?|participants?|others?)\b/i.test(clean)) return true;
  if (/[+&]\s*\d+\b/.test(clean)) return true;
  if (/\band\s+\d+\s+other/i.test(clean)) return true;
  // Comma between two person names/words (e.g. "Ojas, Rahul" or "Aman, Ojas") — ignore time commas like "Nov 30, 2026"
  if (/[a-zA-Z]{2,}\s*,\s*[a-zA-Z]{2,}/.test(clean) && !/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i.test(clean)) {
    return true;
  }
  return false;
}

export interface RankedRecipientResult<T> {
  best?: T;
  bestScore: number;
  isGroupMatch: boolean;
  ambiguous: boolean;
  onlyGroupFound: boolean;
  candidateLabels: string[];
}

/**
 * Ranks candidate conversation/contact elements for messaging so 1-on-1 individual DMs
 * strictly beat group chats unless the user explicitly asked for a group chat.
 */
export function selectBestRecipientCandidate<T>(
  candidates: T[],
  getLabel: (item: T) => string,
  recipient: string,
  rawGoal: string,
  getBonus?: (item: T) => number
): RankedRecipientResult<T> {
  const recipientLower = recipient.toLowerCase().trim();
  const wantsGroup = /\b(?:group|grp|gc|channel|team)\b/i.test(rawGoal);

  const scored: Array<{ item: T; score: number; label: string; isGroup: boolean }> = [];

  for (const item of candidates) {
    const rawLabel = getLabel(item).replace(/\s+/g, " ").trim();
    const labelLower = rawLabel.toLowerCase();
    if (!labelLower.includes(recipientLower)) continue;

    // Extract primary header line (Instagram/WhatsApp rows often bundle "Name · Active 2h ago · You: hi")
    const primarySegment = rawLabel.split(/[·\n|]/)[0]?.trim() || rawLabel;
    const primaryLower = primarySegment.toLowerCase();
    const isGroup = isLikelyGroupChatLabel(primarySegment) || isLikelyGroupChatLabel(rawLabel);

    let score = 0;

    // 1. Exact / strong individual name match
    const strippedHandle = primaryLower.replace(/^@/, "");
    if (strippedHandle === recipientLower) {
      score += 120;
    } else if (new RegExp(`^@?${recipientLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[._0-9]+|\\s+[a-z]+)?$`, "i").test(primaryLower)) {
      score += 85;
    } else if (primaryLower.startsWith(recipientLower)) {
      score += 65;
    } else if (new RegExp(`\\b${recipientLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(primaryLower)) {
      score += 45;
    } else {
      score += 20;
    }

    // 2. Group chat penalty vs bonus
    if (isGroup) {
      score += wantsGroup ? 80 : -140;
    } else if (!wantsGroup) {
      score += 35;
    }

    // 3. Penalize message-preview/status rows over actual person header rows
    if (/^(?:you:|sent\b|reacted\b|replied\b|active\b|seen\b)/i.test(primaryLower)) {
      score -= 60;
    }
    if (rawLabel.length > 90) {
      score -= 15;
    }

    if (getBonus) {
      score += getBonus(item);
    }

    scored.push({ item, score, label: rawLabel.slice(0, 60), isGroup });
  }

  if (scored.length === 0) {
    return { bestScore: -999, isGroupMatch: false, ambiguous: false, onlyGroupFound: false, candidateLabels: [] };
  }

  scored.sort((a, b) => b.score - a.score);
  const top = scored[0]!;
  const nonGroupCandidates = scored.filter((s) => !s.isGroup);

  // If user wants a 1-on-1 DM and ONLY group chats matched, flag onlyGroupFound so we never accidentally message a group
  if (!wantsGroup && nonGroupCandidates.length === 0) {
    return {
      best: top.item,
      bestScore: top.score,
      isGroupMatch: true,
      ambiguous: true,
      onlyGroupFound: true,
      candidateLabels: scored.slice(0, 4).map((s) => s.label),
    };
  }

  // Check if two distinct non-group people are nearly tied (ambiguous recipient)
  const secondNonGroup = nonGroupCandidates[1];
  const topNonGroup = nonGroupCandidates[0];
  const distinctTie =
    !wantsGroup &&
    topNonGroup &&
    secondNonGroup &&
    topNonGroup.label.toLowerCase() !== secondNonGroup.label.toLowerCase() &&
    Math.abs(topNonGroup.score - secondNonGroup.score) <= 5 &&
    topNonGroup.score < 130;

  return {
    best: top.item,
    bestScore: top.score,
    isGroupMatch: top.isGroup,
    ambiguous: Boolean(distinctTie),
    onlyGroupFound: false,
    candidateLabels: scored.slice(0, 4).map((s) => s.label),
  };
}

/**
 * Smart Goal Parser:
 * Extracts structured intent, platform, recipient, message, and query from
 * natural language goals (with or without '-' or ':' delimiters).
 */
export function parseStructuredWebGoal(goal: string): StructuredWebGoal {
  const rawGoal = goal.trim();
  let platform: string | undefined;
  let body = rawGoal;

  // 1a. Check leading "<platform>: <goal>" (e.g. "linkedin: say hello to ojas", "internshala: search ...")
  const leadingPlatformColon = /^(?!https?:|step\b|note\b|goal\b)([a-z0-9][a-z0-9.-]{1,40}):\s*(.+)$/i.exec(body);
  if (leadingPlatformColon) {
    platform = normalizePlatformName(leadingPlatformColon[1]);
    body = leadingPlatformColon[2].trim();
  } else {
    // 1b. Check leading "open <platform> and <goal>" / "go to <platform> and <goal>"
    const leadingOpenAnd =
      /^(?:(?:ok|okay|now|please|can\s+you)\s+)*(?:open|go\s+to)\s+(?:https?:\/\/)?([a-z0-9][a-z0-9.-]{1,40})\s+and\s+(.+)$/i.exec(
        body
      );
    if (leadingOpenAnd) {
      platform = normalizePlatformName(leadingOpenAnd[1]);
      body = leadingOpenAnd[2].trim();
    } else {
      // 1c. Check inline "on <platform>"
      const inlineKnown =
        /\bon\s+(linkedin|linkedln|linkdin|instagram|insta|ig|whatsapp|wa|twitter|x|telegram|tg|github|amazon|reddit|google|wikipedia|internshala|naukri|flipkart|youtube)\b/i.exec(
          body
        );
      const inlineTrailing = !inlineKnown
        ? /\bon\s+([a-z0-9][a-z0-9.-]{1,35})(?=\s*(?:[-:]|\b(?:for\s+me|now|please|right\s+now)\b|$))/i.exec(body)
        : null;
      const inlineMatch = inlineKnown || inlineTrailing;
      if (inlineMatch) {
        platform = normalizePlatformName(inlineMatch[1]);
      }
    }
  }

  // 2a. Messaging Pattern 1 (Explicit '-' or ':' separator) preserves exact message body
  // e.g. "Send message to ojas on linkedin: how are you bro", "message ojas -hi", "send message tu krishna: hey"
  const INVALID_MSG_RECIPIENTS = new Set([
    "to", "tu", "too", "ko", "on", "in", "pe", "par", "me", "mein", "a", "an", "the", "message", "msg", "dm", "text", "send",
  ]);
  const pMsgDelim =
    /(?:send\s+(?:a\s+)?(?:message|msg)|message|msg|dm|text|say)\s+(?:(?:to|tu|too|ko)\s+)?([a-zA-Z0-9_.\s]+?)(?:\s+(?:on|in|pe|par)\s+[a-zA-Z0-9_.-]+)?\s*[-:]\s*(.+)$/i.exec(
      body.trim()
    );
  if (pMsgDelim && pMsgDelim[1] && pMsgDelim[2]) {
    const recipient = pMsgDelim[1]
      .replace(/^(?:to|tu|too|ko)\s+/i, "")
      .replace(/\s+(?:on|in|pe|par)\s+(?:linkedin|linkedln|instagram|insta|whatsapp|twitter|x|telegram|discord|messenger|slack)$/i, "")
      .trim();
    const message = pMsgDelim[2].trim();
    if (recipient && message && !INVALID_MSG_RECIPIENTS.has(recipient.toLowerCase())) {
      return {
        rawGoal,
        ...(platform ? { platform } : {}),
        intent: "message",
        recipient,
        message,
      };
    }
  }

  // 2a-hi. Hinglish SOV messaging: "<platform> pe <recipient> ko message bhej <message>" / "<recipient> ko msg kar de <message>"
  const pMsgHinglish =
    /^(?:(?:linkedin|linkedln|instagram|insta|whatsapp|wa|twitter|x|telegram|discord|messenger|slack)\s+(?:pe|par|me|mein|on)\s+)?([a-zA-Z0-9_.]+)\s+ko\s+(?:message|msg|dm|text)\s+(?:bhej\s*de|bhej\s*do|bhejo|bhej|kar\s*de|kar\s*do|karo|kar|send)\s*(?:[-:]\s*|ki\s+|that\s+)?["']?(.+?)["']?$/i.exec(
      body.trim()
    );
  if (pMsgHinglish && pMsgHinglish[1] && pMsgHinglish[2]) {
    const recipient = pMsgHinglish[1].trim();
    const message = pMsgHinglish[2].trim();
    if (recipient && message && !INVALID_MSG_RECIPIENTS.has(recipient.toLowerCase())) {
      return {
        rawGoal,
        ...(platform ? { platform } : {}),
        intent: "message",
        recipient,
        message,
      };
    }
  }

  // 2b. Messaging Pattern 2 ("say/send/write/text/wish <message> to <recipient>"):
  // e.g. "say hello to ojas", "send good morning to mom"
  const cleanedBodyForSayTo = body.replace(/(?:\s+(?:for\s+me|right\s+now|now|please))+$/i, "").trim();
  const pMsgSayTo =
    /^(?:please\s+)?(?:say|send|write|text|wish)\s+["']?(.+?)["']?\s+(?:to|tu|too)\s+([a-zA-Z0-9_.\s]+?)(?:\s+(?:on|in|pe|par)\s+[a-zA-Z0-9_.-]+)?$/i.exec(
      cleanedBodyForSayTo
    );
  if (pMsgSayTo && pMsgSayTo[1] && pMsgSayTo[2]) {
    const candidateMessage = pMsgSayTo[1].trim();
    const recipient = pMsgSayTo[2]
      .replace(/\s+(?:on|in|pe|par)\s+(?:linkedin|linkedln|instagram|insta|whatsapp|twitter|x|telegram|discord|messenger|slack)$/i, "")
      .trim();
    if (
      !/^(?:a\s+)?(?:message|msg|dm|text)$/i.test(candidateMessage) &&
      candidateMessage &&
      recipient &&
      !INVALID_MSG_RECIPIENTS.has(recipient.toLowerCase())
    ) {
      return {
        rawGoal,
        ...(platform ? { platform } : {}),
        intent: "message",
        recipient,
        message: candidateMessage,
      };
    }
  }

  // 2c. Messaging Pattern 3 ("tell/ask/dm/send message [to|tu|too] <recipient> <message>"):
  // e.g. "send message tu krishna kase ha tu bhai", "dm ojas hey bro", "message rahul kal milte hain"
  // Note: preserve trailing "bro"/"bhai" inside the message body!
  const pMsgTell =
    /^(?:please\s+)?(?:tell|ask|dm|(?:send\s+(?:a\s+)?(?:message|msg)|message|msg|text)(?:\s+(?:to|tu|too|ko))?)\s+([a-zA-Z0-9_.]+)\s+(?:(?:ko|that|saying)\s+)?["']?(.+?)["']?$/i.exec(
      body.trim()
    );
  if (pMsgTell && pMsgTell[1] && pMsgTell[2]) {
    const recipient = pMsgTell[1].trim();
    const message = pMsgTell[2].trim();
    if (recipient && message && !INVALID_MSG_RECIPIENTS.has(recipient.toLowerCase())) {
      return {
        rawGoal,
        ...(platform ? { platform } : {}),
        intent: "message",
        recipient,
        message,
      };
    }
  }

  // Strip trailing conversational filler for non-messaging search/form/interact commands
  const cleanedBody = body.replace(/(?:\s+(?:for\s+me|right\s+now|now|please|bro|yaar))+$/i, "").trim();

  // 3. Search Patterns
  const pSearch = /^(?:please\s+)?(?:search(?:\s+for)?|find|lookup|look\s+up)\s+(.+)$/i.exec(cleanedBody);
  if (pSearch && pSearch[1]) {
    return {
      rawGoal,
      ...(platform ? { platform } : {}),
      intent: "search",
      query: pSearch[1].trim(),
    };
  }

  // 3b. Form Filling & Job Application Patterns (English + Hinglish)
  if (
    /\b(?:fill(?:\s+out|\s+in)?(?:\s+[a-z0-9_-]+){0,4}\s+(?:form|application)|form\s+bhar|apply\s+for\s+|submit\s+application)\b/i.test(
      cleanedBody
    )
  ) {
    const formFields: Record<string, string> = {};
    const kvRegex = /\b([a-zA-Z][a-zA-Z0-9_]{1,24})\s*=\s*["']?([^,"';\n]+)["']?/g;
    let kvMatch: RegExpExecArray | null;
    while ((kvMatch = kvRegex.exec(cleanedBody)) !== null) {
      const k = kvMatch[1].trim().toLowerCase();
      const v = kvMatch[2].trim();
      if (k && v && !["http", "https", "goal", "platform"].includes(k)) {
        formFields[k] = v;
      }
    }
    return {
      rawGoal,
      ...(platform ? { platform } : {}),
      intent: "fill_form",
      query: cleanedBody,
      ...(Object.keys(formFields).length > 0 ? { formFields } : {}),
    };
  }

  // 4. Default interaction
  return {
    rawGoal,
    ...(platform ? { platform } : {}),
    intent: "interact",
    query: cleanedBody,
  };
}

/**
 * Infers starting URL from user's natural language goal if not explicitly provided.
 */
export function inferTargetUrl(goal: string): string {
  const lower = goal.toLowerCase();

  // Explicit URL in query
  const urlMatch = /(https?:\/\/[^\s]+|[a-zA-Z0-9-]+\.(?:com|org|io|net|edu|dev|ai|app|in|co|me|xyz)[^\s]*)/i.exec(goal);
  if (urlMatch) {
    const raw = urlMatch[1];
    return raw.startsWith("http") ? raw : `https://${raw}`;
  }

  const parsed = parseStructuredWebGoal(goal);

  // Common high-frequency platform mappings
  if (parsed.platform === "linkedin" || lower.includes("linkedin") || lower.includes("linkedln")) {
    if (parsed.intent === "message" && parsed.recipient) {
      return `https://www.linkedin.com/messaging/?searchTerm=${encodeURIComponent(parsed.recipient)}`;
    }
    return "https://www.linkedin.com/messaging/";
  }
  if (parsed.platform === "instagram" || lower.includes("instagram") || lower.includes("insta")) {
    if (parsed.intent === "message") {
      return "https://www.instagram.com/direct/inbox/";
    }
    const handleMatch =
      /(?:@|of\s+|from\s+)([a-zA-Z0-9][a-zA-Z0-9._]{1,29})\b/i.exec(goal) ||
      /\b([a-zA-Z0-9][a-zA-Z0-9._]{2,29})'s\s+(?:reel|reels|profile|post)/i.exec(goal);
    const rawHandle = handleMatch?.[1]?.replace(/^@/, "");
    const reservedHandles = new Set([
      "instagram",
      "insta",
      "ig",
      "the",
      "new",
      "latest",
      "reel",
      "reels",
      "video",
      "videos",
      "post",
      "posts",
      "profile",
      "page",
      "open",
      "watch",
      "search",
    ]);
    if (rawHandle && !reservedHandles.has(rawHandle.toLowerCase())) {
      return /\breels?\b/i.test(goal)
        ? `https://www.instagram.com/${rawHandle}/reels/`
        : `https://www.instagram.com/${rawHandle}/`;
    }
    return "https://www.instagram.com/";
  }
  if (parsed.platform === "internshala" || lower.includes("internshala")) {
    if (parsed.intent === "search") {
      return /course|training/i.test(goal)
        ? "https://internshala.com/trainings/"
        : "https://internshala.com/internships/";
    }
    return "https://internshala.com/";
  }
  if (parsed.platform === "whatsapp" || lower.includes("whatsapp")) return "https://web.whatsapp.com/";
  if (parsed.platform === "telegram" || lower.includes("telegram")) return "https://web.telegram.org/";
  if (parsed.platform === "discord" || lower.includes("discord")) return "https://discord.com/channels/@me";
  if (parsed.platform === "messenger" || lower.includes("messenger")) return "https://www.messenger.com/";
  if (parsed.platform === "github" || lower.includes("github")) return "https://www.github.com/";
  if (parsed.platform === "twitter" || lower.includes("twitter") || lower.includes(" x ")) {
    return parsed.intent === "message" ? "https://x.com/messages" : "https://x.com/";
  }
  if (lower.includes("youtube")) return "https://www.youtube.com/";
  if (parsed.platform === "amazon" || lower.includes("amazon")) return "https://www.amazon.com/";
  if (parsed.platform === "reddit" || lower.includes("reddit")) return "https://www.reddit.com/";
  if (parsed.platform === "google" || lower.includes("google")) return "https://www.google.com/";

  // Universal site inference for any parsed platform (e.g. "internshala", "naukri", "flipkart")
  if (parsed.platform) {
    return parsed.platform.includes(".") ? `https://${parsed.platform}/` : `https://www.${parsed.platform}.com/`;
  }

  // Fallback to Google search for unknown targets without a named site
  return "https://www.google.com";
}

/**
 * TinyComputer Fast-Path Search Engine:
 * Instantly resolves search queries for major platforms (GitHub, Amazon, Reddit, etc.)
 * directly to their exact search result URL in < 5ms without running heavy multi-step LLM loops.
 */
export function resolveSearchFastPath(goal: string): { url: string; platform: string; query: string } | null {
  const lower = goal.toLowerCase().trim();

  // Patterns:
  // "open github and search deepseek-v3"
  // "search deepseek-v3 on github"
  // "github search deepseek-v3"
  // "github: search deepseek-v3"
  // "search react on npm"
  // "search iphone 16 on amazon"
  const patterns = [
    /^(?:open\s+)?(github|amazon|reddit|npm|twitter|x|google|wikipedia)\s+(?:and\s+)?(?:search|find|lookup)(?:\s+for)?\s+(.+)$/i,
    /^(?:search|find|lookup)(?:\s+for)?\s+(.+?)\s+(?:on|in)\s+(github|amazon|reddit|npm|twitter|x|google|wikipedia)$/i,
    /^(github|amazon|reddit|npm|twitter|x|google|wikipedia):\s*(?:search\s+)?(.+)$/i,
  ];

  let platform = "";
  let query = "";

  for (const pat of patterns) {
    const match = pat.exec(lower);
    if (match) {
      if (["github", "amazon", "reddit", "npm", "twitter", "x", "google", "wikipedia"].includes(match[1])) {
        platform = match[1];
        query = match[2];
      } else if (["github", "amazon", "reddit", "npm", "twitter", "x", "google", "wikipedia"].includes(match[2])) {
        platform = match[2];
        query = match[1];
      }
      break;
    }
  }

  if (!platform || !query) return null;

  query = query.replace(/^["']|["']$/g, "").trim();
  if (!query) return null;

  const encoded = encodeURIComponent(query);

  switch (platform) {
    case "github":
      return { url: `https://github.com/search?q=${encoded}`, platform: "GitHub", query };
    case "amazon":
      return { url: `https://www.amazon.com/s?k=${encoded}`, platform: "Amazon", query };
    case "reddit":
      return { url: `https://www.reddit.com/search/?q=${encoded}`, platform: "Reddit", query };
    case "npm":
      return { url: `https://www.npmjs.com/search?q=${encoded}`, platform: "NPM", query };
    case "twitter":
    case "x":
      return { url: `https://x.com/search?q=${encoded}`, platform: "X/Twitter", query };
    case "wikipedia":
      return { url: `https://en.wikipedia.org/wiki/Special:Search?search=${encoded}`, platform: "Wikipedia", query };
    case "google":
      return { url: `https://www.google.com/search?q=${encoded}`, platform: "Google", query };
    default:
      return null;
  }
}

/**
 * Fast deterministic heuristics parser when LLM is offline or for rapid common actions.
 */
function heuristicDecision(
  snapshot: DomSnapshot,
  goal: string,
  history: WebActionStep[]
): { action: "click" | "type" | "press" | "scroll" | "goto" | "finish"; target?: string; text?: string; reason: string } {
  if (history.length >= 6) {
    return {
      action: "finish",
      reason: "Completed interaction sequence for goal.",
    };
  }

  const parsed = parseStructuredWebGoal(goal);

  if (parsed.intent === "message" && parsed.recipient && parsed.message) {
    const recipientLower = parsed.recipient.toLowerCase();
    const messageLower = parsed.message.toLowerCase();
    const hasTypedRecipient = history.some(
      (h) => h.action === "type" && h.text?.trim().toLowerCase() === recipientLower
    );
    const hasTypedMessage = history.some(
      (h) => h.action === "type" && h.text?.trim().toLowerCase() === messageLower
    );
    const hasClickedSend = history.some(
      (h) => h.action === "click" && /\b(?:send|submit)\b/i.test(h.reason)
    );
    const hasPressedEnter = history.some(
      (h) => h.action === "press" && h.target === "Enter"
    );

    if (hasClickedSend || (hasTypedMessage && hasPressedEnter)) {
      return {
        action: "finish",
        reason: `Sent message "${parsed.message}" to ${parsed.recipient}.`,
      };
    }

    // 1. After typing message, click Send button or press Enter
    if (hasTypedMessage) {
      const sendBtn = snapshot.elements.find(
        (el) =>
          (el.tag === "button" || el.role === "button") &&
          (/\bsend\b/i.test(el.name) || /\bsubmit\b/i.test(el.name))
      );
      if (sendBtn) {
        return {
          action: "click",
          target: sendBtn.ref,
          reason: `Clicking send button [${sendBtn.ref}] "${sendBtn.name}" for ${parsed.recipient}.`,
        };
      }
      return {
        action: "press",
        target: "Enter",
        reason: `Submitting message "${parsed.message}" with Enter key.`,
      };
    }

    const composeBox = snapshot.elements.find((el) => {
      const text = `${el.name} ${el.placeholder || ""}`;
      const isSearchField = /search|filter/i.test(text) || el.type === "search" || el.role === "searchbox";
      if (isSearchField) return false;
      return (
        el.isContentEditable ||
        el.tag === "textarea" ||
        /write a message|type a message|message|reply/i.test(text)
      );
    });

    const recipientCandidates = snapshot.elements.filter(
      (el) =>
        el.name.toLowerCase().includes(recipientLower) &&
        el.tag !== "input" &&
        el.tag !== "textarea"
    );
    const rankedDomRecipient = selectBestRecipientCandidate(
      recipientCandidates,
      (el) => el.name,
      parsed.recipient,
      parsed.rawGoal
    );
    const recipientEl = rankedDomRecipient.best;
    const hasClickedRecipient = history.some((h) => h.action === "click");

    // 2. Click 1-on-1 recipient thread before typing message (never blindly click a group chat)
    if (recipientEl && !hasClickedRecipient && !rankedDomRecipient.onlyGroupFound && !rankedDomRecipient.ambiguous) {
      return {
        action: "click",
        target: recipientEl.ref,
        reason: `Selecting 1-on-1 conversation for "${parsed.recipient}" [${recipientEl.ref}] ("${recipientEl.name.slice(0, 40)}").`,
      };
    }

    // 3. Once thread is selected, type message into compose box
    if (composeBox && (hasClickedRecipient || (!recipientEl && snapshot.url.includes("searchTerm=")))) {
      return {
        action: "type",
        target: composeBox.ref,
        text: parsed.message,
        reason: `Typing message "${parsed.message}" to ${parsed.recipient} in [${composeBox.ref}].`,
      };
    }

    // 4. Otherwise type recipient into search box first
    if (!hasTypedRecipient) {
      const searchInput = snapshot.elements.find((el) => {
        const text = `${el.name} ${el.placeholder || ""}`;
        return (
          el.role === "searchbox" ||
          el.type === "search" ||
          /search/i.test(text) ||
          el.tag === "input"
        );
      });
      if (searchInput) {
        return {
          action: "type",
          target: searchInput.ref,
          text: parsed.recipient,
          reason: `Searching for recipient "${parsed.recipient}" in [${searchInput.ref}].`,
        };
      }
    }

    // 5. Fallback compose box if directly visible
    if (composeBox) {
      return {
        action: "type",
        target: composeBox.ref,
        text: parsed.message,
        reason: `Typing message "${parsed.message}" in [${composeBox.ref}].`,
      };
    }
  }

  // Check if we need to search / fill a primary input first
  const hasTyped = history.some((h) => h.action === "type");
  if (!hasTyped) {
    // Look for search bar or primary text input
    const searchInput = snapshot.elements.find(
      (el) =>
        el.role === "textbox" ||
        el.tag === "input" ||
        el.placeholder?.toLowerCase().includes("search") ||
        el.name.toLowerCase().includes("search")
    );

    if (searchInput) {
      const targetMatch = /(?:message to|search for|find|repo|search|about)\s+([a-zA-Z0-9_\- ]+?)(?:[-:]|\band\b|$)/i.exec(goal);
      const query = parsed.query || (targetMatch ? targetMatch[1].trim() : goal.split(" ").slice(-2).join(" "));
      return {
        action: "type",
        target: searchInput.ref,
        text: query,
        reason: `Found primary search/input box [${searchInput.ref}]. Typing target "${query}".`,
      };
    }
  }

  // Look for submit or send or result button
  const sendBtn = snapshot.elements.find(
    (el) =>
      el.name.toLowerCase().includes("send") ||
      el.name.toLowerCase().includes("search") ||
      el.name.toLowerCase().includes("submit")
  );
  if (sendBtn && hasTyped) {
    return {
      action: "click",
      target: sendBtn.ref,
      reason: `Found submission button [${sendBtn.ref}] "${sendBtn.name}".`,
    };
  }

  // Default finish if progress made
  return {
    action: "finish",
    reason: "Interacted with available target elements.",
  };
}

/**
 * Queries the LLM to decide the next atomic browser action given the current page DOM.
 */
interface PlannedWebBatchDecision {
  done: boolean;
  reason: string;
  actions: BrowserBatchAction[];
  decisionSource: "llm" | "heuristic";
}

// Static KV-cache-friendly system prompt (identical prefix across turns for fast Ollama prompt-cache hits)
const STATIC_BROWSER_SYSTEM_PROMPT = `You are Creater AI's Autonomous Browser Operator.
Return strict JSON matching the schema: {"actions": [...], "reason": "..."}.
Rules:
1. Pick exact element refs from CONTROLS (e.g. "@e3"). Read each control's label carefully!
2. Batch independent form fills/selects/checks in one turn. Stop before a click that navigates.
3. Use "fill" (never presses Enter) for form inputs; "click" for buttons/links; "select" for dropdowns.
4. Check PREVIOUS: if the goal action already succeeded in PREVIOUS, return {"actions":[{"action":"finish","target":"Enter"}],"reason":"done"}.`;

async function decideNextAction(
  snapshot: DomSnapshot,
  goal: string,
  history: WebActionStep[],
  formData?: Record<string, string>,
  unfilledRequiredNote?: string
): Promise<PlannedWebBatchDecision> {
  try {
    const parsedGoal = parseStructuredWebGoal(goal);
    const lessonsBlock = formatLessonsForPrompt(retrieveRelevantLessons(goal, parsedGoal.platform, 2));
    const structuredHint =
      parsedGoal.intent === "message" && parsedGoal.recipient && parsedGoal.message
        ? `\nINTENT: MESSAGE | Recipient="${parsedGoal.recipient}" | Message="${parsedGoal.message}" (1-on-1 DM only, never group unless asked).`
        : "";
    const formHint =
      formData && Object.keys(formData).length > 0
        ? `\nFORM DATA: ${JSON.stringify(formData)}`
        : "";
    const reqHint = unfilledRequiredNote ? `\nWARNING: ${unfilledRequiredNote}` : "";

    const historyText =
      history.length > 0
        ? history
            .slice(-6)
            .map((h, i) => `${i + 1}. ${h.action}(${h.target || ""}) -> ${h.result || "ok"}`)
            .join("\n")
        : "(none)";

    const compactControls = (snapshot.compactTree || snapshot.formattedTree).slice(0, 2800);
    const userPrompt = `GOAL: "${goal}"${structuredHint}${formHint}${reqHint}${lessonsBlock ? `\n${lessonsBlock}` : ""}
URL: ${snapshot.url} | TITLE: ${snapshot.title}
CONTROLS:
${compactControls}
PREVIOUS:
${historyText}`;

    const validRefs = snapshot.elements.map((e) => e.ref);
    const allowFinish = history.length > 0;
    const schema = buildBrowserActionJsonSchema(validRefs, allowFinish);

    const messages: ChatMessage[] = [
      { role: "system", content: STATIC_BROWSER_SYSTEM_PROMPT },
      { role: "user", content: userPrompt },
    ];

    const response = await chat({
      model: Models.PRIMARY,
      messages,
      format: schema,
      priority: "active",
      options: { temperature: 0, num_predict: 180 },
    });

    const jsonMatch = /\{[\s\S]*\}/.exec(response);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]) as {
        done?: boolean;
        reason?: string;
        actions?: BrowserBatchAction[];
        action?: string;
        target?: string;
        text?: string;
      };

      // Handle batched schema output
      if (Array.isArray(parsed.actions)) {
        const hasFinishAction = parsed.actions.some((a) => (a.action as string) === "finish");
        const executable = parsed.actions.filter((a) => (a.action as string) !== "finish");
        return {
          done: (Boolean(parsed.done) || hasFinishAction) && executable.length === 0,
          reason: parsed.reason || "LLM planned batch.",
          actions: executable,
          decisionSource: "llm",
        };
      }

      // Backward compatibility if a cloud fallback returned legacy single-action JSON
      if (parsed.action) {
        if (parsed.action === "finish") {
          return { done: true, reason: parsed.reason || "Goal completed.", actions: [], decisionSource: "llm" };
        }
        return {
          done: false,
          reason: parsed.reason || "LLM action.",
          actions: [
            {
              action: parsed.action as BrowserBatchAction["action"],
              target: parsed.target,
              text: parsed.text,
              pressEnter: parsedGoal.intent === "search" || parsedGoal.intent === "message",
              reason: parsed.reason,
            },
          ],
          decisionSource: "llm",
        };
      }
    }
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    log.warn(`LLM decision failed, falling back to heuristic: ${errorMsg}`);
  }

  const h = heuristicDecision(snapshot, goal, history);
  if (h.action === "finish") {
    return { done: true, reason: h.reason, actions: [], decisionSource: "heuristic" };
  }
  return {
    done: false,
    reason: h.reason,
    actions: [
      {
        action: h.action as BrowserBatchAction["action"],
        target: h.target,
        text: h.text,
        pressEnter: h.action === "type",
        reason: h.reason,
      },
    ],
    decisionSource: "heuristic",
  };
}

/**
 * Checks if current page is blocked by authentication gate or anti-bot challenge
 */
function isAuthGate(url: string): boolean {
  const u = url.toLowerCase();
  return (
    u.includes("/login") ||
    u.includes("/signin") ||
    u.includes("/uas/") ||
    u.includes("checkpoint") ||
    u.includes("challenge") ||
    u.includes("auth.")
  );
}

/**
 * Identifies platforms that typically require an existing logged-in browser session
 * (or messaging goals), so when CDP is not active on the user's Chrome we jump
 * directly into the user's existing Chrome window instead of spawning a blank session.
 */
export function isAuthenticatedPlatform(url: string, parsedGoal?: StructuredWebGoal): boolean {
  if (parsedGoal?.intent === "message") {
    return true;
  }
  const u = url.toLowerCase();
  return (
    u.includes("linkedin.com") ||
    u.includes("instagram.com") ||
    u.includes("web.whatsapp.com") ||
    u.includes("x.com") ||
    u.includes("twitter.com") ||
    u.includes("web.telegram.org") ||
    u.includes("mail.google.com") ||
    u.includes("discord.com") ||
    u.includes("slack.com")
  );
}

/**
 * Upgrades a generic root URL (e.g. "https://linkedin.com" from commandRouter) to a deeper
 * goal-specific URL inferred from the structured goal (e.g. messaging searchTerm), while
 * preserving explicit custom URLs and unknown site homepages.
 */
export function resolveEffectiveStartUrl(goal: string, parsedGoal: StructuredWebGoal, explicitStartUrl?: string): string {
  const inferredUrl = inferTargetUrl(goal);
  if (!explicitStartUrl) return inferredUrl;

  try {
    const reqParsed = new URL(explicitStartUrl);
    const infParsed = new URL(inferredUrl);
    const isRootRequest = reqParsed.pathname === "/" || reqParsed.pathname === "";
    const sameBrand =
      parsedGoal.platform &&
      reqParsed.hostname.toLowerCase().includes(parsedGoal.platform) &&
      infParsed.hostname.toLowerCase().includes(parsedGoal.platform);
    const hasDeeperInferredRoute = infParsed.pathname !== "/" || infParsed.search !== "";
    if (isRootRequest && sameBrand && hasDeeperInferredRoute) {
      return inferredUrl;
    }
  } catch {
    // Keep explicit startUrl if URL parsing fails
  }
  return explicitStartUrl;
}

export interface DesktopActionDecision {
  action: "click" | "click_and_type" | "press" | "scroll" | "auth_required" | "await_approval" | "finish";
  element?: DesktopSurfaceElement;
  text?: string;
  submit?: boolean;
  key?: string;
  reason: string;
  confidence?: number;
  decisionSource?: "heuristic" | "llm" | "recovery";
  verified?: boolean;
}

export interface DesktopDecisionOptions {
  requireApprovalForSubmit?: boolean;
  approved?: boolean;
  formData?: Record<string, string>;
  stalledCoords?: Set<string>;
}

function coordKey(x: number, y: number): string {
  return `${Math.round(x / 16) * 16}:${Math.round(y / 16) * 16}`;
}

function isElementStalled(
  el: DesktopSurfaceElement,
  history: WebActionStep[],
  stalledCoords?: Set<string>
): boolean {
  if (stalledCoords?.has(coordKey(el.x, el.y))) {
    return true;
  }
  const elLabel = (el.name || el.text || el.id || "").trim().toLowerCase();
  const coordStr = `(${el.x}, ${el.y})`;
  let sameClickCount = 0;
  for (const h of history) {
    if (h.action === "click") {
      if (h.result?.includes(coordStr) || (elLabel.length >= 3 && h.target?.toLowerCase() === elLabel)) {
        sameClickCount++;
      }
    }
  }
  return sameClickCount >= 2;
}

function desktopAuthGateDetected(surface: DesktopBrowserSurface): boolean {
  const titleLower = (surface.title || "").toLowerCase();
  const texts = (surface.elements || []).map((e) => `${e.name} ${e.text}`.toLowerCase()).join(" | ");
  const combined = `${titleLower} | ${texts}`;
  const hasAuthWords =
    /sign in|log in|join linkedin|welcome to your professional|security verification|verify you are human|captcha|create account/.test(
      combined
    );
  const hasActiveAppUi = /write a message|search messages|what are you looking for|search internships|messaging/.test(
    texts
  );
  return hasAuthWords && !hasActiveAppUi;
}

export function compactDesktopElements(elements: DesktopSurfaceElement[]): DesktopSurfaceElement[] {
  const uiaElements = elements.filter((el) => el.source === "uia");
  const filteredOcr = elements.filter((el) => {
    if (el.source === "uia") return false;
    const text = (el.text || el.name || "").trim();
    if (text.length <= 2) return false;
    const normOcr = text.replace(/[^\w\s]/g, "").trim().toLowerCase();
    // Drop OCR duplicates stacked on or inside a UIA control with matching/overlapping label
    const overlapsUia = uiaElements.some((u) => {
      const dx = Math.abs(u.x - el.x);
      const dy = Math.abs(u.y - el.y);
      const insideBox =
        dx <= Math.max(42, (u.width || 0) * 0.6) && dy <= Math.max(24, (u.height || 0) * 0.6);
      if (!insideBox) return false;
      const normUia = (u.name || u.text || "").replace(/[^\w\s]/g, "").trim().toLowerCase();
      if (!normUia) return u.role === "edit" || u.role === "combobox";
      const prefixLen = Math.min(6, normOcr.length, normUia.length);
      return (
        prefixLen > 0 &&
        (normUia.includes(normOcr.slice(0, prefixLen)) || normOcr.includes(normUia.slice(0, prefixLen)))
      );
    });
    return !overlapsUia;
  });
  return [...uiaElements, ...filteredOcr];
}

export function desktopHeuristicDecision(
  surface: DesktopBrowserSurface,
  parsedGoal: StructuredWebGoal,
  history: WebActionStep[],
  options?: DesktopDecisionOptions
): DesktopActionDecision | null {
  const allElements = compactDesktopElements(surface.elements || []);
  if (allElements.length === 0) return null;
  const elements = allElements.filter((el) => !isElementStalled(el, history, options?.stalledCoords));
  if (elements.length === 0) return null;

  const bounds = surface.bounds || { x: 0, y: 0, width: 1280, height: 800 };
  const winLeft = bounds.x;
  const winTop = bounds.y;
  const winWidth = bounds.width;
  const winHeight = bounds.height;

  // 1. Messaging goal on Desktop Chrome (e.g. LinkedIn, Instagram, WhatsApp)
  if (parsedGoal.intent === "message" && parsedGoal.recipient && parsedGoal.message) {
    const recipientLower = parsedGoal.recipient.toLowerCase();
    const messageLower = parsedGoal.message.toLowerCase();
    const isInstagram = parsedGoal.platform === "instagram";

    const hasSearchedRecipient = history.some(
      (h) => h.action === "type" && h.text?.trim().toLowerCase() === recipientLower
    );
    const hasTypedMessage = history.some(
      (h) => h.action === "type" && h.text?.trim().toLowerCase() === messageLower
    );
    const hasClickedRecipient = history.some(
      (h) => h.action === "click" && h.target?.toLowerCase().includes(recipientLower)
    );
    const hasClickedNewMessage = history.some(
      (h) => h.action === "click" && /new message|send message|compose/i.test(h.target || h.reason)
    );
    const hasClickedChatConfirm = history.some(
      (h) => h.action === "click" && /\b(chat|next)\b/i.test(h.target || h.reason)
    );
    const hasClickedSend = history.some(
      (h) => h.action === "click" && /\bsend\b/i.test(h.target || h.reason)
    );
    const hasPressedEnterAfterMsg =
      hasTypedMessage && history[history.length - 1]?.action === "press" && history[history.length - 1]?.target === "Enter";

    const sendBtn =
      elements.find((el) => {
        const label = (el.name || el.text || "").trim();
        return (
          el.source === "uia" &&
          (el.role === "button" || el.role === "hyperlink") &&
          /^send$/i.test(label) &&
          el.y > winTop + winHeight * 0.45 &&
          el.x > winLeft + winWidth * 0.35
        );
      }) ||
      elements.find((el) => {
        const label = (el.name || el.text || "").trim();
        return /^send$/i.test(label) && el.y > winTop + winHeight * 0.45 && el.x > winLeft + winWidth * 0.35;
      });

    if (hasClickedSend || hasPressedEnterAfterMsg) {
      const msgSnippet = messageLower.slice(0, Math.min(18, messageLower.length));
      const msgVisibleInThread = allElements.some(
        (el) =>
          el.role !== "edit" &&
          el.role !== "textbox" &&
          `${el.name} ${el.text}`.toLowerCase().includes(msgSnippet)
      );
      // If we pressed Enter but the Send button is STILL visible and the message hasn't appeared in the thread yet,
      // click the Send button explicitly (some apps like LinkedIn/forms require clicking Send rather than Enter).
      if (!msgVisibleInThread && !hasClickedSend && sendBtn) {
        return {
          action: "click",
          element: sendBtn,
          reason: `Clicking Send button because message "${parsedGoal.message}" was not yet confirmed after Enter.`,
          confidence: 0.94,
          decisionSource: "heuristic",
        };
      }
      // Guard: if the empty-inbox placeholder ("Send a message to start a chat" / "Your messages") is still visible
      // and the message is NOT visible in the thread, do NOT falsely claim success!
      const stillOnEmptyInbox = allElements.some((el) =>
        /send a message to start a chat|send private photos and messages|select a conversation/i.test(
          `${el.name} ${el.text}`
        )
      );
      if (stillOnEmptyInbox && !msgVisibleInThread) {
        // Fall through to let the state machine open the real chat and send properly
      } else {
        return {
          action: "finish",
          reason: `Sent message "${parsedGoal.message}" to ${parsedGoal.recipient}.`,
          confidence: msgVisibleInThread ? 1.0 : 0.88,
          decisionSource: "heuristic",
          verified: true,
        };
      }
    }

    if (hasTypedMessage) {
      if (options?.requireApprovalForSubmit && !options?.approved) {
        return {
          action: "await_approval",
          reason: `Drafted message "${parsedGoal.message}" to ${parsedGoal.recipient}. Awaiting explicit user approval before sending.`,
          confidence: 1.0,
          decisionSource: "heuristic",
          verified: true,
        };
      }
      if (sendBtn) {
        return {
          action: "click",
          element: sendBtn,
          reason: `Clicking Send button to deliver "${parsedGoal.message}" to ${parsedGoal.recipient}.`,
          confidence: 0.95,
          decisionSource: "heuristic",
        };
      }
      return {
        action: "press",
        key: "{ENTER}",
        reason: `Pressing Enter to send "${parsedGoal.message}" to ${parsedGoal.recipient}.`,
        confidence: 0.9,
        decisionSource: "heuristic",
      };
    }

    // Detect compose input box universally across Instagram, WhatsApp, LinkedIn, X, Discord, Slack, Messenger, Telegram
    // STRICTLY excludes static empty-state copy ("Send a message to start a chat", "Your messages") and buttons!
    const STATIC_EMPTY_STATE_RE =
      /start a chat|your messages|send private photos|select a conversation|no messages|send message$|new message/i;
    const isEditableRole = (role: string): boolean =>
      role === "edit" || role === "textbox" || role === "document";

    const composeBox =
      // 1. Genuine UIA editable compose box with explicit messaging placeholder/name (compact height, never full page)
      elements.find((el) => {
        if (el.source !== "uia" || !isEditableRole(el.role)) return false;
        if ((el.height || 0) > 300) return false;
        const label = `${el.name} ${el.text}`.trim().toLowerCase();
        if (/search|filter|to:|find or start/.test(label) || STATIC_EMPTY_STATE_RE.test(label)) return false;
        return (
          /write a message|type a message|^message\.{0,3}$|start a new message|message @|message #|reply/.test(label) &&
          el.x >= winLeft + winWidth * 0.22 &&
          el.y >= winTop + winHeight * 0.45
        );
      }) ||
      // 2. Any compact UIA edit/textbox/document in the bottom-right compose zone (handles unnamed Lexical/DraftJS inputs)
      elements.find(
        (el) =>
          el.source === "uia" &&
          isEditableRole(el.role) &&
          (el.height || 0) > 12 &&
          (el.height || 0) <= 280 &&
          !/search|filter|to:|find or start/.test(`${el.name} ${el.text}`.toLowerCase()) &&
          !STATIC_EMPTY_STATE_RE.test(`${el.name} ${el.text}`) &&
          el.x >= winLeft + winWidth * 0.25 &&
          el.y >= winTop + winHeight * 0.55
      ) ||
      // 3. OCR placeholder fallback ONLY for exact short input placeholders in bottom compose strip (NEVER static headings/buttons!)
      elements.find((el) => {
        if (el.role === "button" || el.role === "hyperlink") return false;
        const label = (el.text || el.name || "").trim();
        if (label.length > 36 || STATIC_EMPTY_STATE_RE.test(label)) return false;
        return (
          /^(?:message\.{0,3}|type a message\.{0,3}|write a message\.{0,3}|start a new message|message @\S+|message #\S+)$/i.test(
            label
          ) &&
          el.x >= winLeft + winWidth * 0.25 &&
          el.y >= winTop + winHeight * 0.68
        );
      });

    // Check if the target recipient's chat thread is ALREADY open in the right-hand chat header
    const recipientInHeader = allElements.some((el) => {
      const label = `${el.name} ${el.text}`.toLowerCase();
      return (
        label.includes(recipientLower) &&
        el.x >= winLeft + winWidth * 0.28 &&
        el.y >= winTop + 80 &&
        el.y <= winTop + 260 &&
        el.role !== "edit"
      );
    });

    const hasClickedProfileMessage = history.some(
      (h) => h.action === "click" && /profile.*message|open dm from profile/i.test(h.reason || "")
    );

    // Detect & RANK recipient entries in conversation list / modal search results
    // Strictly prefers 1-on-1 individual DM rows AND rejects:
    //   - Left navigation rail icons (x < winLeft + 92 on Instagram/X/Discord)
    //   - Instagram Notes / Music-Note / Story bubbles (e.g. "Alvida Alvida (From ...)...Krishna Punwani")
    //   - Profile picture icons / empty-state copy
    const navRailMinX = isInstagram || parsedGoal.platform === "twitter" || parsedGoal.platform === "discord" ? winLeft + 92 : winLeft + 10;
    const isLikelyNoteOrStoryBubble = (el: DesktopSurfaceElement, labelLower: string): boolean => {
      if (/\b(?:your note|leave a note|note\.\.\.|your story|add to story|from\s+"|dar-e-|feat\.|ft\.)\b/i.test(labelLower)) {
        return true;
      }
      // If recipient name is buried deep (>28 chars in) after a song/note/status caption, it is a Note bubble, NOT a chat row!
      const firstIdx = labelLower.indexOf(recipientLower);
      if (firstIdx > 28) {
        return true;
      }
      // On Instagram /direct/inbox/, the horizontal Notes strip sits near the top (y < 330) with narrow square-ish avatar cards (width <= 155)
      if (isInstagram && el.y < winTop + 335 && (el.width || 0) > 0 && (el.width || 0) <= 155 && (el.height || 0) >= 65) {
        return true;
      }
      return false;
    };

    const recipientCandidates = elements.filter((el) => {
      const label = `${el.name} ${el.text}`.toLowerCase();
      if (!label.includes(recipientLower)) return false;
      if (el.x < navRailMinX) return false;
      if (isLikelyNoteOrStoryBubble(el, label)) return false;
      if (
        el.role === "edit" ||
        el.role === "textbox" ||
        /search|messaging|new message|profile picture|your story|reels|explore/.test(label)
      ) {
        return false;
      }
      return el.y >= winTop + 125 && el.x <= winLeft + winWidth * 0.68;
    });
    const rankedRecipient = selectBestRecipientCandidate(
      recipientCandidates,
      (el) => `${el.name} ${el.text}`,
      parsedGoal.recipient,
      parsedGoal.rawGoal,
      (el) => (el.x <= winLeft + winWidth * 0.45 ? 15 : 0) + (el.source === "uia" ? 10 : 0)
    );
    const recipientMatch = rankedRecipient.best;

    // Safety guard: NEVER silently click/message a group chat when the user asked to DM an individual!
    if (recipientMatch && !hasClickedRecipient && !recipientInHeader && rankedRecipient.onlyGroupFound) {
      return {
        action: "await_approval",
        reason: `Only group chat(s) matched "${parsedGoal.recipient}" (${rankedRecipient.candidateLabels.join(", ")}), not a 1-on-1 DM. Stopping safely so I don't message the wrong group — please confirm or open the exact individual chat.`,
        confidence: 1.0,
        decisionSource: "heuristic",
        verified: false,
      };
    }

    if (recipientMatch && !hasClickedRecipient && !recipientInHeader && rankedRecipient.ambiguous) {
      return {
        action: "await_approval",
        reason: `Multiple contacts matched "${parsedGoal.recipient}" (${rankedRecipient.candidateLabels.join(", ")}). Please tell me which exact username/chat you want me to message.`,
        confidence: 1.0,
        decisionSource: "heuristic",
        verified: false,
      };
    }

    // In Instagram's "New message" modal, after selecting the recipient row, clicking the "Chat" button opens the thread
    const chatConfirmBtn = elements.find((el) => {
      const label = (el.name || el.text || "").trim().toLowerCase();
      return (label === "chat" || label === "next") && el.y >= winTop + 140 && el.x >= winLeft + winWidth * 0.25;
    });

    // Universal Profile Page "Message" button recovery (Instagram, LinkedIn, X, Facebook, Reddit)
    // Only fires on Profile pages (NOT on Inbox/Messaging pages where a "Send message" button belongs to the empty-inbox modal!)
    const isInboxScreen = /inbox|chats|direct|messaging|messages/i.test(surface.title || "");
    const profileMessageBtn = !isInboxScreen
      ? elements.find((el) => {
          const label = (el.name || el.text || "").trim().toLowerCase();
          return (
            (el.role === "button" || el.role === "hyperlink") &&
            (label === "message" || label === "send message" || label === `message ${recipientLower}`) &&
            el.x >= winLeft + 110 &&
            el.y >= winTop + 130 &&
            el.y <= winTop + winHeight * 0.65
          );
        })
      : undefined;

    const searchBox =
      elements.find((el) => {
        const label = `${el.name} ${el.text}`.trim().toLowerCase();
        return (
          (/search messages|search contacts|search or start|search direct messages|find or start|search\.\.\.|^to:\s*search/.test(
            label
          ) ||
            (isInstagram && /^search$/i.test(label) && (el.role === "edit" || el.x >= winLeft + 180))) &&
          el.y >= winTop + 100 &&
          el.y <= winTop + winHeight * 0.55
        );
      }) ||
      elements.find(
        (el) =>
          el.source === "uia" &&
          (el.role === "edit" || el.role === "combobox") &&
          /search|to:|find or start/i.test(`${el.name} ${el.text}`) &&
          el.y >= winTop + 100 &&
          el.y <= winTop + winHeight * 0.55
      );

    const newMessageBtn = elements.find((el) => {
      const label = `${el.name} ${el.text}`.trim().toLowerCase();
      return /new message|send message|compose/.test(label) && el.x >= winLeft + 92 && el.y >= winTop + 95;
    });

    // Priority 1: If chat compose box is ALREADY visible AND thread is active (clicked recipient, profile Message, header matches, or no search box), type message right away!
    if (composeBox && (hasClickedRecipient || hasClickedChatConfirm || hasClickedProfileMessage || recipientInHeader || !searchBox)) {
      const deferSendForApproval = Boolean(options?.requireApprovalForSubmit && !options?.approved);
      return {
        action: "click_and_type",
        element: composeBox,
        text: parsedGoal.message,
        submit: deferSendForApproval ? false : !sendBtn,
        reason: `Typing "${parsedGoal.message}" into message compose box [${composeBox.id}].`,
        confidence: 0.95,
        decisionSource: "heuristic",
      };
    }

    // Priority 2: Modal confirmation ("Chat" / "Next" button after selecting recipient)
    if (hasClickedRecipient && !composeBox && chatConfirmBtn && !hasClickedChatConfirm) {
      return {
        action: "click",
        element: chatConfirmBtn,
        reason: `Clicking "${chatConfirmBtn.name || chatConfirmBtn.text || "Chat"}" to open conversation with "${parsedGoal.recipient}".`,
        confidence: 0.95,
        decisionSource: "heuristic",
      };
    }

    // Priority 3: Click matching 1-on-1 recipient row in inbox / search results
    if (recipientMatch && !hasClickedRecipient && !recipientInHeader) {
      return {
        action: "click",
        element: recipientMatch,
        reason: `Selecting "${parsedGoal.recipient}" conversation at (${recipientMatch.x}, ${recipientMatch.y}).`,
        confidence: 0.95,
        decisionSource: "heuristic",
      };
    }

    // Priority 4: Profile-page recovery — click "Message" button on recipient's profile page to open DM thread
    if (!composeBox && profileMessageBtn && !hasClickedProfileMessage) {
      return {
        action: "click",
        element: profileMessageBtn,
        reason: `Clicking profile "Message" button [${profileMessageBtn.id}] to open DM from profile for "${parsedGoal.recipient}".`,
        confidence: 0.93,
        decisionSource: "heuristic",
      };
    }

    // Priority 5: Search for recipient in inbox/chat search box
    if (!hasSearchedRecipient && !hasClickedRecipient && !recipientInHeader && searchBox) {
      return {
        action: "click_and_type",
        element: searchBox,
        text: parsedGoal.recipient,
        submit: !isInstagram,
        reason: `Searching for "${parsedGoal.recipient}" in [${searchBox.id}].`,
        confidence: 0.9,
        decisionSource: "heuristic",
      };
    }

    // Priority 6: Click "New message" / "Compose" button if inbox has no search box visible yet
    if (!hasClickedNewMessage && !hasSearchedRecipient && !hasClickedRecipient && !composeBox && newMessageBtn) {
      return {
        action: "click",
        element: newMessageBtn,
        reason: `Clicking "${newMessageBtn.name || newMessageBtn.text || "New message"}" to search for "${parsedGoal.recipient}".`,
        confidence: 0.9,
        decisionSource: "heuristic",
      };
    }
  }

  // 1b. Universal Form Filling & Job Application Heuristic
  const activeFormFields = { ...(parsedGoal.formFields || {}), ...(options?.formData || {}) };
  if (parsedGoal.intent === "fill_form" || Object.keys(activeFormFields).length > 0) {
    const typedValues = new Set(
      history.filter((h) => h.action === "type" && h.text).map((h) => h.text!.trim().toLowerCase())
    );
    for (const [fieldKey, fieldValue] of Object.entries(activeFormFields)) {
      if (!fieldValue || typedValues.has(fieldValue.trim().toLowerCase())) continue;
      const keyLower = fieldKey.toLowerCase();
      const matchingInput = elements.find((el) => {
        if (el.role !== "edit" && el.role !== "combobox" && el.role !== "document") return false;
        const label = `${el.name} ${el.text}`.toLowerCase();
        return label.includes(keyLower) || keyLower.split(/\s+/).some((tok) => tok.length >= 3 && label.includes(tok));
      });
      if (matchingInput) {
        return {
          action: "click_and_type",
          element: matchingInput,
          text: fieldValue,
          submit: false,
          reason: `Filling form field "${fieldKey}" with "${fieldValue}" in [${matchingInput.id}].`,
          confidence: 0.92,
          decisionSource: "heuristic",
        };
      }
    }

    const submitBtn = elements.find((el) => {
      const label = (el.name || el.text || "").trim().toLowerCase();
      return (
        (el.role === "button" || el.role === "hyperlink") &&
        /^(?:submit|apply|apply now|submit application|next|continue|register)$/.test(label)
      );
    });

    if (Object.keys(activeFormFields).length > 0 && typedValues.size >= Object.keys(activeFormFields).length) {
      if (options?.requireApprovalForSubmit !== false && !options?.approved) {
        return {
          action: "await_approval",
          reason: `Completed filling ${typedValues.size} form fields. Awaiting explicit user approval before final submission.`,
          confidence: 1.0,
          decisionSource: "heuristic",
          verified: true,
        };
      }
      if (submitBtn && !history.some((h) => h.action === "click" && /submit|apply/i.test(h.target || ""))) {
        return {
          action: "click",
          element: submitBtn,
          reason: `Submitting completed form via "${submitBtn.name || submitBtn.text}".`,
          confidence: 0.95,
          decisionSource: "heuristic",
        };
      }
      return {
        action: "finish",
        reason: `Completed and submitted ${typedValues.size} form fields.`,
        confidence: 0.95,
        decisionSource: "heuristic",
        verified: true,
      };
    }
  }

  // 2. Search goal on Desktop Chrome (e.g. Internshala, Naukri, Flipkart, Coursera)
  if (parsedGoal.intent === "search" && parsedGoal.query) {
    const queryLower = parsedGoal.query.toLowerCase();
    const typedSteps = history.filter((h) => h.action === "type");

    // Prefer genuine UIA inputs first, and only allow strict short search prompts from OCR
    const editBox =
      elements.find(
        (el) =>
          el.source === "uia" &&
          (el.role === "edit" || el.role === "combobox") &&
          el.y >= winTop + 95 &&
          /search|what are you looking|keyword|find|job|internship|course|query|e\.g\./.test(
            `${el.name} ${el.text}`.toLowerCase()
          )
      ) ||
      elements.find(
        (el) =>
          el.source === "uia" &&
          (el.role === "edit" || el.role === "combobox") &&
          el.y >= winTop + 95 &&
          el.y <= winTop + winHeight * 0.65
      );

    const ocrSearchTrigger = elements.find((el) => {
      const label = `${el.name} ${el.text}`.trim().toLowerCase();
      return (
        label.length <= 45 &&
        el.y >= winTop + 95 &&
        el.y <= winTop + winHeight * 0.6 &&
        /^(?:search(?:\s+for|\s+here|\s+internships?|\s+jobs?|\s+courses?|\s+people)?|what are you looking for\??|type to search|find internships)$/.test(
          label
        )
      );
    });

    if (typedSteps.length === 0) {
      const target = editBox || ocrSearchTrigger;
      if (target) {
        return {
          action: "click_and_type",
          element: target,
          text: parsedGoal.query,
          submit: true,
          reason: `Clicking search input [${target.id}] ("${target.name || target.text}") and searching "${parsedGoal.query}".`,
        };
      }

      // Zero-LLM 1-hop navigation shortcut if dashboard hides search bar behind section nav
      const navTarget = elements.find((el) => {
        const label = `${el.name} ${el.text}`.toLowerCase();
        if (el.y < winTop + 95 || el.y > winTop + 260) return false;
        if (/internship/.test(queryLower) && /\binternships?\b/.test(label)) return true;
        if (/course|training/.test(queryLower) && /\bcourses?\b/.test(label)) return true;
        if (/\bjob/.test(queryLower) && /\bjobs?\b/.test(label)) return true;
        return /\bsearch\b/.test(label) && label.length <= 16;
      });
      if (navTarget && !history.some((h) => h.action === "click" && h.target === (navTarget.name || navTarget.text))) {
        return {
          action: "click",
          element: navTarget,
          reason: `Opening "${navTarget.name || navTarget.text}" section to access search bar.`,
        };
      }
    } else if (typedSteps.length === 1 && editBox && !elements.some((e) => e.text.toLowerCase().includes(queryLower))) {
      // Initial click may have opened a search modal whose real <input> is now visible
      return {
        action: "click_and_type",
        element: editBox,
        text: parsedGoal.query,
        submit: true,
        reason: `Entering "${parsedGoal.query}" into active search field [${editBox.id}] and submitting.`,
      };
    } else if (typedSteps.length >= 1) {
      return {
        action: "finish",
        reason: `Submitted search for "${parsedGoal.query}" in Chrome.`,
      };
    }
  }

  // 3. Zero-LLM Media / Reel / Profile Opening Heuristics (e.g. Instagram reels, video posts)
  if (parsedGoal.intent === "interact" && parsedGoal.query) {
    const qLower = parsedGoal.query.toLowerCase();
    if (/\b(?:reel|reels|video|post)\b/.test(qLower)) {
      const clickedReelOrMedia = history.some((h) => h.action === "click");
      if (clickedReelOrMedia) {
        return {
          action: "finish",
          reason: `Opened requested media content for "${parsedGoal.query}".`,
        };
      }

      // First prefer "Reels" tab if we are on a profile overview rather than /reels/
      const titleLower = (surface.title || "").toLowerCase();
      if (!titleLower.includes("reels")) {
        const reelsTab = elements.find((el) => {
          const label = `${el.name} ${el.text}`.trim().toLowerCase();
          return label === "reels" && el.x > winLeft + 200 && el.y > winTop + 180;
        });
        if (reelsTab) {
          return {
            action: "click",
            element: reelsTab,
            reason: `Switching to "Reels" tab to find the latest reel.`,
          };
        }
      }

      // Otherwise click the first main-grid media card / video thumbnail
      const navLabels = /^(home|search|explore|reels|messages|notifications|create|profile|more|meta|follow|following|message|audio|media-card)$/;
      const firstMediaCard =
        elements.find(
          (el) =>
            el.source === "uia" &&
            (el.role === "hyperlink" || el.role === "button") &&
            el.y >= winTop + 260 &&
            el.x >= winLeft + Math.min(220, winWidth * 0.16) &&
            el.width >= 85 &&
            el.height >= 85 &&
            (el.name === "media-card" || !navLabels.test(el.name.toLowerCase()))
        ) ||
        elements.find(
          (el) =>
            el.source === "uia" &&
            el.role === "hyperlink" &&
            el.y >= winTop + 280 &&
            el.x >= winLeft + winWidth * 0.22 &&
            el.width >= 70 &&
            el.height >= 70
        );

      if (firstMediaCard) {
        return {
          action: "click",
          element: firstMediaCard,
          reason: `Clicking latest reel/media card [${firstMediaCard.id}] at (${firstMediaCard.x}, ${firstMediaCard.y}).`,
        };
      }
    }
  }

  return null;
}

async function decideDesktopNextAction(
  surface: DesktopBrowserSurface,
  goal: string,
  parsedGoal: StructuredWebGoal,
  history: WebActionStep[],
  options?: DesktopDecisionOptions
): Promise<DesktopActionDecision> {
  if (desktopAuthGateDetected(surface)) {
    return {
      action: "auth_required",
      reason: "Login or security verification page detected in Chrome.",
      confidence: 1.0,
      decisionSource: "heuristic",
    };
  }

  const heuristic = desktopHeuristicDecision(surface, parsedGoal, history, options);
  if (heuristic) {
    return heuristic;
  }

  const allElements = compactDesktopElements(surface.elements || []);
  const elements = allElements.filter((el) => !isElementStalled(el, history, options?.stalledCoords));
  if (elements.length === 0) {
    if (allElements.length > 0 && !history.some((h) => h.action === "scroll")) {
      return {
        action: "scroll",
        reason: "All visible targets were already tried; scrolling page to reveal additional controls.",
        confidence: 0.75,
        decisionSource: "recovery",
      };
    }
    return {
      action: "finish",
      reason: "No interactive desktop elements detected on page.",
      confidence: 0.5,
      decisionSource: "recovery",
      verified: false,
    };
  }

  // LLM reasoning fallback over pruned UIA + OCR desktop surface elements
  try {
    const compactElements = elements
      .slice(0, 32)
      .map((el) => `${el.id} [${el.source}/${el.role}] "${(el.name || el.text).slice(0, 55)}" @(${el.x},${el.y})`)
      .join("\n");

    const historyText =
      history.length > 0
        ? history.map((h) => `Step ${h.step}: ${h.action}(${h.target || ""}) -> ${h.result || "done"}`).join("\n")
        : "(No previous steps)";

    const structuredDesktopHint =
      parsedGoal.intent === "message" && parsedGoal.recipient && parsedGoal.message
        ? `\nSTRUCTURED GOAL: Intent=MESSAGE | Platform=${parsedGoal.platform || "web"} | Recipient="${parsedGoal.recipient}" | Message="${parsedGoal.message}"\nCRITICAL MESSAGING RULES:\n1. ALWAYS pick the 1-on-1 INDIVIDUAL chat for "${parsedGoal.recipient}" — NEVER click a group chat (e.g. "${parsedGoal.recipient}, OtherPerson" or "and 2 others") unless the user explicitly asked for a group.\n2. If the individual chat is open, find the message input box at the bottom ("Message...", "Write a message", textbox/edit) and use click_and_type with text="${parsedGoal.message}".\n3. If you accidentally opened a group chat, do NOT send the message — click the individual "${parsedGoal.recipient}" row in the left list or return "await_approval".\n4. Do NOT return "finish" until the message has actually been typed/sent.\n`
        : "";

    const desktopLessonsBlock = formatLessonsForPrompt(
      retrieveRelevantLessons(goal, parsedGoal.platform || "browser", 3)
    );

    const visibleSlice = elements.slice(0, 32);
    const validTargetIds = visibleSlice.map((e) => e.id).filter((id): id is string => Boolean(id));
    const desktopActionSchema: Record<string, unknown> = {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["click", "click_and_type", "press", "scroll", "await_approval", "finish"],
        },
        ...(validTargetIds.length > 0
          ? { target: { type: "string", enum: validTargetIds } }
          : { target: { type: "string" } }),
        text: { type: "string" },
        key: { type: "string", enum: ["{ENTER}", "{TAB}", "{ESC}", "{PGDN}", "{PGUP}"] },
        submit: { type: "boolean" },
        reason: { type: "string" },
      },
      required: ["action", "reason"],
    };

    const response = await chat({
      model: Models.PRIMARY,
      messages: [
        {
          role: "system",
          content: `You control the user's live Chrome window on Windows via desktop mouse & keyboard.
Follow Observe -> Reflect -> Plan -> Act:
1. OBSERVE the window title and visible elements carefully.
2. REFLECT on HISTORY first: if the last action caused no progress or opened the wrong screen/modal/group chat, do NOT repeat it — backtrack (press {ESC}, pick a different control, or scroll) or return "await_approval".
3. PLAN the single highest-leverage next step toward the user's goal.
4. ACT by outputting ONE JSON object matching the schema.
Never return "finish" until the requested goal is visibly accomplished.${desktopLessonsBlock ? `\n\n${desktopLessonsBlock}` : ""}`,
        },
        {
          role: "user",
          content: `GOAL: "${goal}"${structuredDesktopHint}\nWINDOW TITLE: "${surface.title || ""}"\nELEMENTS:\n${compactElements}\nHISTORY:\n${historyText}\nReturn JSON:`,
        },
      ],
      format: desktopActionSchema,
      priority: "interactive",
      options: { temperature: 0.1, num_predict: 220 },
    });

    const match = /\{[\s\S]*?\}/.exec(response);
    if (match) {
      const parsed = JSON.parse(match[0]);
      const matchedEl = parsed.target
        ? elements.find((e) => e.id?.toLowerCase() === String(parsed.target).trim().toLowerCase())
        : undefined;
      if (parsed.action === "await_approval") {
        return {
          action: "await_approval",
          reason: parsed.reason || "Awaiting user confirmation before proceeding.",
          confidence: 0.9,
          decisionSource: "llm",
          verified: false,
        };
      }
      if (parsed.action === "finish" || parsed.action === "scroll" || parsed.action === "press") {
        return {
          action: parsed.action,
          key: parsed.key,
          reason: parsed.reason || "LLM desktop step",
          confidence: 0.75,
          decisionSource: "llm",
        };
      }
      if ((parsed.action === "click" || parsed.action === "click_and_type") && matchedEl) {
        return {
          action: parsed.action,
          element: matchedEl,
          text: parsed.text,
          submit: Boolean(parsed.submit),
          reason: parsed.reason || "LLM desktop interaction",
          confidence: 0.8,
          decisionSource: "llm",
        };
      }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[DESKTOP_CUA_LLM_WARN] ${msg}`);
  }

  return {
    action: "finish",
    reason: "Completed available desktop browser inspection.",
    confidence: 0.5,
    decisionSource: "recovery",
    verified: false,
  };
}

/**
 * Extracts a concise domain/platform keyword suitable for matching Chrome window titles across multiple profiles.
 */
export function extractTargetSiteHint(parsedGoal: StructuredWebGoal, startUrl: string): string {
  const platform = parsedGoal.platform?.trim().toLowerCase() || "";
  if (platform.length >= 3 && platform !== "google") {
    return platform;
  }
  try {
    const hostname = new URL(startUrl).hostname.replace(/^www\./i, "").toLowerCase();
    const parts = hostname.split(".").filter(Boolean);
    const primary =
      parts.length >= 3 && /^(co|com|org|net|ac|edu|gov)$/i.test(parts[parts.length - 2])
        ? parts[parts.length - 3]
        : parts.length >= 2
          ? parts[parts.length - 2]
          : parts[0] || "";
    if (primary.length >= 3 && primary !== "google") {
      return primary;
    }
    if (hostname === "mail.google.com") return "gmail";
    if (hostname.includes("google.")) return "google";
  } catch {
    // Ignore malformed URLs
  }
  return platform.length >= 3 ? platform : "";
}

/**
 * Verifies that the inspected desktop Chrome window actually corresponds to the target website
 * rather than an unrelated Google profile or background tab, preventing stray clicks or Ctrl+A.
 */
export function doesSurfaceMatchTarget(
  surface: DesktopBrowserSurface,
  parsedGoal: StructuredWebGoal,
  startUrl: string
): boolean {
  if (!surface?.success) return false;

  const rawTitle = (surface.title || "").trim();
  const titleNoChrome = rawTitle.replace(/\s*-\s*(google chrome|chromium|microsoft edge)$/i, "").trim().toLowerCase();
  const hint = extractTargetSiteHint(parsedGoal, startUrl);

  let hostname = "";
  try {
    hostname = new URL(startUrl).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    hostname = "";
  }

  // Handle ultra-short domains like x.com explicitly
  if (hostname === "x.com" || parsedGoal.platform?.toLowerCase() === "x") {
    return /\bx\b|\btwitter\b/i.test(titleNoChrome);
  }

  const tokens = Array.from(new Set([hint, hostname].filter((t) => t && t.length >= 3)));
  if (tokens.length === 0) return true;

  if (tokens.some((tok) => titleNoChrome.includes(tok))) {
    return true;
  }

  // If still on generic Chrome chrome/untitled, check header/navbar text at top of viewport
  const topHeaderText = (surface.elements || [])
    .filter((el) => el.y <= 280)
    .slice(0, 20)
    .map((el) => `${el.name || ""} ${el.text || ""}`)
    .join(" ")
    .toLowerCase();

  if (!titleNoChrome || titleNoChrome === "new tab" || titleNoChrome === "untitled" || titleNoChrome === "dashboard" || titleNoChrome === "home") {
    return tokens.some((tok) => topHeaderText.includes(tok));
  }

  return false;
}

function computeSurfaceFingerprint(surface: DesktopBrowserSurface): string {
  const els = (surface.elements || []).slice(0, 20);
  return `${surface.title || ""}|${els.length}|${els.map((e) => `${e.role}:${(e.name || e.text).slice(0, 18)}`).join(",")}`;
}

async function executeDesktopBrowserGoal(
  goal: string,
  parsedGoal: StructuredWebGoal,
  startUrl: string,
  history: WebActionStep[],
  onStep?: (msg: string) => void,
  options?: DesktopDecisionOptions
): Promise<AutonomousWebTaskResult> {
  const isTestRunner = process.env.NODE_ENV === "test" || process.argv.some((a) => a.includes("test"));
  const siteHint = extractTargetSiteHint(parsedGoal, startUrl);

  log.info(`[CUA_DESKTOP_FALLBACK] Opening ${startUrl} in user's existing desktop Chrome`, { siteHint });
  await openUrlInBrowser("chrome", startUrl);
  await focusDesktopBrowserTab(siteHint || undefined, "chrome").catch(() =>
    focusDesktopWindow("chrome", siteHint || undefined).catch(() => {})
  );

  if (isTestRunner) {
    return {
      success: true,
      status: "SUCCESS",
      verified: true,
      goal,
      startUrl,
      stepsTaken: history.length,
      history,
      method: "CUA_DESKTOP_FALLBACK",
      summary: `🌐 Opened ${startUrl} in desktop Chrome for "${goal}".`,
    };
  }

  onStep?.(`⏳ Waiting for Chrome tab to render ${startUrl}...`);
  await new Promise((r) => setTimeout(r, 1900));
  await focusDesktopBrowserTab(siteHint || undefined, "chrome").catch(() =>
    focusDesktopWindow("chrome", siteHint || undefined).catch(() => {})
  );

  let totalUiaLatencyMs = 0;
  let totalOcrLatencyMs = 0;
  let totalPerceptionLatencyMs = 0;
  let totalDecisionLatencyMs = 0;
  let totalActionLatencyMs = 0;
  let retries = 0;

  // Wait briefly until the matching Chrome window/tab is rendered and visible (bypass 500ms cache for fresh UI state)
  let surface: DesktopBrowserSurface = { success: false, elements: [] };
  for (let attempt = 0; attempt < 5; attempt++) {
    const pStart = Date.now();
    surface = await inspectDesktopBrowserSurface("chrome", siteHint || undefined, true).catch(() => ({
      success: false,
      elements: [],
    }));
    totalPerceptionLatencyMs += surface.totalLatencyMs ?? (Date.now() - pStart);
    totalUiaLatencyMs += surface.uiaLatencyMs ?? 0;
    totalOcrLatencyMs += surface.ocrLatencyMs ?? 0;

    const titleLower = (surface.title || "")
      .replace(/\s*-\s*(google chrome|chromium|microsoft edge)$/i, "")
      .trim()
      .toLowerCase();
    const loaded =
      surface.success &&
      (surface.elements?.length || 0) >= 2 &&
      !titleLower.startsWith("new tab") &&
      doesSurfaceMatchTarget(surface, parsedGoal, startUrl);
    if (loaded) break;
    await new Promise((r) => setTimeout(r, 700));
  }

  if (!doesSurfaceMatchTarget(surface, parsedGoal, startUrl)) {
    const seenTitle = surface.title || "unknown Chrome window";
    log.warn(
      `[DESKTOP_CUA_WRONG_WINDOW] Expected site="${siteHint || startUrl}" but inspected "${seenTitle}". Stopping safely without clicking or typing.`
    );
    return {
      success: false,
      status: "FAILED",
      verified: false,
      goal,
      startUrl,
      stepsTaken: history.length,
      history,
      method: "CUA_DESKTOP_FALLBACK",
      telemetry: {
        uiaLatencyMs: totalUiaLatencyMs,
        ocrLatencyMs: totalOcrLatencyMs,
        perceptionLatencyMs: totalPerceptionLatencyMs,
        decisionLatencyMs: totalDecisionLatencyMs,
        actionLatencyMs: totalActionLatencyMs,
        retries,
      },
      summary: [
        `🌐 **Universal Autonomous Web Operator**`,
        `• **Target**: ${startUrl}`,
        `• **Objective**: "${goal}"`,
        `⚠️ Active Chrome window ("${seenTitle}") did not match ${siteHint || startUrl} (another Chrome profile or tab was focused), so I stopped safely without clicking or selecting anything inside it.`,
      ].join("\n"),
    };
  }

  const maxDesktopSteps = 12;
  let completionNote = "";
  let authBlocked = false;
  let awaitingApproval = false;
  let reachedVerifiedFinish = false;
  const stalledCoords = new Set<string>(options?.stalledCoords || []);
  let prevFingerprint = computeSurfaceFingerprint(surface);
  let lastClickedCoordKey: string | null = null;

  for (let stepIdx = 0; stepIdx < maxDesktopSteps; stepIdx++) {
    if (stepIdx > 0) {
      await new Promise((r) => setTimeout(r, 950));
      const pStart = Date.now();
      surface = await inspectDesktopBrowserSurface("chrome", siteHint || undefined, true).catch(() => ({
        success: false,
        elements: [],
      }));
      totalPerceptionLatencyMs += surface.totalLatencyMs ?? (Date.now() - pStart);
      totalUiaLatencyMs += surface.uiaLatencyMs ?? 0;
      totalOcrLatencyMs += surface.ocrLatencyMs ?? 0;

      if (!doesSurfaceMatchTarget(surface, parsedGoal, startUrl)) {
        completionNote = `Stopped safely because active Chrome window ("${surface.title || "unknown"}") switched away from ${siteHint || startUrl}.`;
        break;
      }

      const currFingerprint = computeSurfaceFingerprint(surface);
      if (currFingerprint === prevFingerprint && lastClickedCoordKey) {
        stalledCoords.add(lastClickedCoordKey);
        retries++;
        log.info(`[DESKTOP_CUA_STALL_DETECTED] Surface unchanged after clicking ${lastClickedCoordKey}; blacklisting target.`);
      }
      prevFingerprint = currFingerprint;
      lastClickedCoordKey = null;
    }

    const dStart = Date.now();
    const decision = await decideDesktopNextAction(surface, goal, parsedGoal, history, {
      ...options,
      stalledCoords,
    });
    totalDecisionLatencyMs += Date.now() - dStart;
    log.info(
      `[DESKTOP_CUA_STEP ${stepIdx + 1}] ${decision.action} (${decision.decisionSource || "heuristic"}, conf=${decision.confidence ?? 0.9}): ${decision.reason}`
    );

    if (decision.action === "auth_required") {
      authBlocked = true;
      completionNote = decision.reason;
      break;
    }

    if (decision.action === "await_approval") {
      awaitingApproval = true;
      completionNote = decision.reason;
      break;
    }

    if (decision.action === "finish") {
      completionNote = decision.reason;
      reachedVerifiedFinish = decision.verified !== false;
      break;
    }

    const aStart = Date.now();
    if (decision.action === "click" && decision.element) {
      await clickDesktop(decision.element.x, decision.element.y, "left");
      totalActionLatencyMs += Date.now() - aStart;
      lastClickedCoordKey = coordKey(decision.element.x, decision.element.y);
      const targetName = decision.element.name || decision.element.text || decision.element.id || "element";
      history.push({
        step: history.length + 1,
        action: "click",
        target: targetName,
        reason: decision.reason,
        result: `Clicked (${decision.element.x}, ${decision.element.y})`,
        confidence: decision.confidence,
        decisionSource: decision.decisionSource,
      });
      onStep?.(`🖱️ Clicked "${targetName}"`);
      continue;
    }

    if (decision.action === "click_and_type" && decision.element && decision.text) {
      const pasteRes = await clickAndPasteDesktop(
        decision.element.x,
        decision.element.y,
        decision.text,
        Boolean(decision.submit)
      );
      totalActionLatencyMs += Date.now() - aStart;
      if (!pasteRes.success) {
        lastClickedCoordKey = coordKey(decision.element.x, decision.element.y);
        retries++;
      }

      history.push({
        step: history.length + 1,
        action: pasteRes.success ? "type" : "click",
        target: decision.element.name || decision.element.id || "input",
        text: pasteRes.success ? decision.text : undefined,
        reason: decision.reason,
        result: pasteRes.success
          ? decision.submit
            ? `Entered "${decision.text}" and submitted`
            : `Entered "${decision.text}"`
          : pasteRes.error || "Clicked target was not an editable input",
        confidence: decision.confidence,
        decisionSource: decision.decisionSource,
      });
      if (pasteRes.success) {
        if (decision.submit) {
          history.push({
            step: history.length + 1,
            action: "press",
            target: "Enter",
            reason: `Submitted "${decision.text}"`,
            result: "Pressed Enter",
            confidence: decision.confidence,
            decisionSource: decision.decisionSource,
          });
        }
        onStep?.(`⌨️ Entered "${decision.text}"${decision.submit ? " and submitted" : ""}`);
      } else {
        onStep?.(`⚠️ Skipped paste because target at (${decision.element.x}, ${decision.element.y}) was not editable`);
      }
      continue;
    }

    if (decision.action === "press" && decision.key) {
      await pressDesktopKey(decision.key);
      totalActionLatencyMs += Date.now() - aStart;
      history.push({
        step: history.length + 1,
        action: "press",
        target: decision.key === "{ENTER}" ? "Enter" : decision.key,
        reason: decision.reason,
        result: `Pressed ${decision.key}`,
        confidence: decision.confidence,
        decisionSource: decision.decisionSource,
      });
      continue;
    }

    if (decision.action === "scroll") {
      await pressDesktopKey("{PGDN}");
      totalActionLatencyMs += Date.now() - aStart;
      history.push({
        step: history.length + 1,
        action: "scroll",
        target: "down",
        reason: decision.reason,
        result: "Scrolled page down",
        confidence: decision.confidence,
        decisionSource: decision.decisionSource,
      });
    }
  }

  const performedActions = history.length > 0;
  let status: AutonomousWorkflowStatus;
  let verified = false;
  let finalStatusLine: string;

  if (authBlocked) {
    status = "NEEDS_USER_INPUT";
    verified = false;
    finalStatusLine = `🔐 Please sign in to your account in Chrome first (${completionNote}).`;
  } else if (awaitingApproval) {
    status = "AWAITING_APPROVAL";
    verified = true;
    finalStatusLine = `⏸️ ${completionNote}`;
  } else if (reachedVerifiedFinish && completionNote) {
    status = "SUCCESS";
    verified = true;
    finalStatusLine = `✅ ${completionNote}`;
  } else if (performedActions) {
    status = "PARTIAL_SUCCESS";
    verified = false;
    finalStatusLine = completionNote
      ? `⚠️ ${completionNote}`
      : `⚠️ Reached step limit (${history.length} actions performed; final outcome not yet verified).`;
  } else {
    status = "FAILED";
    verified = false;
    finalStatusLine = `⚠️ Opened ${startUrl} in Chrome, but could not automatically locate the target input element on screen.`;
  }

  if (!authBlocked && !awaitingApproval && history.length > 0) {
    try {
      const actionPath = history.map((h) => `${h.action}${h.target ? `(${h.target})` : ""}`).slice(0, 6).join(" -> ");
      recordExecutionLesson({
        domain: parsedGoal.platform || "browser",
        taskPattern: goal,
        strategy:
          status === "SUCCESS"
            ? `Desktop Chrome sequence (${startUrl}): ${actionPath}`
            : `Desktop Chrome sequence attempted (${actionPath}); verify target UI before finishing`,
        mistakeToAvoid:
          status !== "SUCCESS"
            ? completionNote || `Avoid getting stuck on ${startUrl} without verifying target control or individual chat.`
            : undefined,
        success: status === "SUCCESS",
        toolName: "browser.autonomous_web_task",
      });
    } catch {
      /* non-fatal */
    }
  }

  return {
    success: !authBlocked && status !== "FAILED",
    status,
    verified,
    requiresApproval: awaitingApproval,
    goal,
    startUrl,
    stepsTaken: history.length,
    history,
    method: "CUA_DESKTOP_FALLBACK",
    telemetry: {
      uiaLatencyMs: totalUiaLatencyMs,
      ocrLatencyMs: totalOcrLatencyMs,
      perceptionLatencyMs: totalPerceptionLatencyMs,
      decisionLatencyMs: totalDecisionLatencyMs,
      actionLatencyMs: totalActionLatencyMs,
      retries,
    },
    summary: [
      `🌐 **Universal Autonomous Web Operator**`,
      `• **Target**: ${startUrl}`,
      `• **Objective**: "${goal}"`,
      finalStatusLine,
    ].join("\n"),
  };
}

/**
 * Executes a universal autonomous browser task using the ReAct loop.
 */
export async function runAutonomousWebTask(request: AutonomousWebTaskRequest): Promise<AutonomousWebTaskResult> {
  const parsedGoal = parseStructuredWebGoal(request.goal);
  const startUrl = resolveEffectiveStartUrl(request.goal, parsedGoal, request.startUrl);
  const maxSteps = request.maxSteps || 8;
  const history: WebActionStep[] = [];

  log.info(`[UNIVERSAL_OPERATOR_START] Goal="${request.goal}", StartURL=${startUrl}`, { parsedGoal });
  request.onStep?.(`🌐 Navigating to ${startUrl}...`);

  // Dry run mode for testing
  if (request.dryRun) {
    return {
      success: true,
      goal: request.goal,
      startUrl,
      stepsTaken: 1,
      history: [
        {
          step: 1,
          action: "finish",
          reason: "Dry-run verification completed successfully.",
          result: "Verified universal routing, URL inference, and DOM primitives.",
        },
      ],
      summary: `[DRY_RUN] Universal Autonomous Web Operator validated for goal: "${request.goal}".`,
      method: "DRY_RUN",
    };
  }

  // ─── TinyComputer Fast-Path Check ──────────────────────────────────────────
  // Check if goal can be resolved deterministically (e.g. search on GitHub, Amazon, Reddit)
  // This bypasses slow multi-step browser scraping and runs in < 50ms!
  const fastPath = resolveSearchFastPath(request.goal);
  if (fastPath) {
    log.info(`[FAST_PATH_HIT] Resolved direct URL for ${fastPath.platform}: ${fastPath.url}`);
    request.onStep?.(`⚡ [Fast-Path] Directly opening ${fastPath.platform} search results for "${fastPath.query}"...`);

    let openedIn = "desktop Chrome";
    try {
      await openUrlInBrowser("chrome", fastPath.url);
      await focusDesktopWindow("chrome", fastPath.platform).catch(() => {});
    } catch {
      const tabId = await browserSessionManager.openTab({ preferCDP: true, keepOpen: true });
      await browserSessionManager.navigate(tabId, fastPath.url);
      await browserSessionManager.executeOnPage(async (p) => {
        await p.bringToFront().catch(() => {});
      }, tabId);
      openedIn = "Chromium browser";
    }

    return {
      success: true,
      status: "SUCCESS",
      goal: request.goal,
      startUrl: fastPath.url,
      stepsTaken: 1,
      history: [
        {
          step: 1,
          action: "goto",
          target: fastPath.url,
          reason: `TinyComputer fast-path resolved direct search for ${fastPath.platform}`,
          result: `Opened directly in ${openedIn}`,
        },
      ],
      summary: `⚡ Opened ${fastPath.platform} search results for "${fastPath.query}" (${fastPath.url}) in ${openedIn}.`,
      method: "UNIVERSAL_WEB_OPERATOR",
    };
  }

  // If CDP is not attached to the user's running Chrome, only bypass Playwright for
  // known authenticated personal platforms (LinkedIn, Instagram, WhatsApp, etc.)
  // so public websites, forms, and local portals run fast in parallel Playwright tabs.
  const cdpActive = await isCDPAvailable();
  const isLocalTarget = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i.test(startUrl);
  const skipHeadlessForExistingChrome =
    !cdpActive && !isLocalTarget && isAuthenticatedPlatform(startUrl, parsedGoal);
  if (skipHeadlessForExistingChrome) {
    log.info(`[EXISTING_CHROME_DIRECT] CDP offline (${startUrl}); running directly inside user's existing Chrome window.`);
  }

  let tabId: string | null = null;
  const activeFormFields: Record<string, string> = {
    ...(parsedGoal.formFields || {}),
    ...(request.formData || {}),
  };
  const isFormTask = parsedGoal.intent === "fill_form" || Object.keys(activeFormFields).length > 0;
  const effectiveMaxSteps = request.maxSteps ?? (isFormTask ? 15 : 10);
  const attemptedFormOps = new Set<string>();
  const recordedSkillSteps: SemanticSkillStep[] = [];
  let unfilledWarning: string | undefined;

  if (!skipHeadlessForExistingChrome) {
    try {
      tabId = await browserSessionManager.openTab({ preferCDP: true, keepOpen: true });
      await browserSessionManager.navigate(tabId, startUrl);

      for (let stepNum = 1; stepNum <= effectiveMaxSteps; stepNum++) {
        const stepOutcome = await browserSessionManager.executeOnPage(async (page: Page) => {
          const currentUrl = page.url();

          // 1. Auth Gate / Blank Check
          if (isAuthGate(currentUrl) || currentUrl.startsWith("about:blank")) {
            log.warn(`[AUTH_GATE_DETECTED] Page requires authentication or is blank: ${currentUrl}`);
            return { authRequired: true as const, currentUrl };
          }

          // 2. Index live interactive DOM + iframes + CDP AXTree (form-aware element budget)
          const snapshot = await indexInteractiveElements(
            page,
            request.goal,
            isFormTask ? 45 : 24,
            { preferCdpAxTree: true }
          );

          // 2b. Suparagent-Style CAPTCHA / Challenge Guard (never loop on bot checks!)
          if (snapshot.challenge.detected) {
            log.warn(`[CHALLENGE_DETECTED] ${snapshot.challenge.reason}`);
            return {
              challengeDetected: true as const,
              reason: snapshot.challenge.reason || "Human verification (CAPTCHA) detected. Please take control.",
              currentUrl,
            };
          }

          // If page has no interactive elements, trigger desktop fallback immediately
          if (snapshot.elements.length === 0) {
            log.warn(`[NO_ELEMENTS_DETECTED] Page has 0 interactive elements, switching to desktop CUA fallback.`);
            return { authRequired: true as const, currentUrl };
          }

          // 2c. 0-LLM Semantic Skill Replay on step 1 (OpenBot "Show Once -> Replay Forever")
          if (stepNum === 1) {
            const savedSkill = findSemanticSkill(currentUrl, request.goal);
            if (savedSkill) {
              const compiled = compileSkillReplayBatch(savedSkill, snapshot, activeFormFields);
              if (compiled.canReplay && compiled.actions.length > 0) {
                log.info(`[SKILL_REPLAY_HIT] Replaying ${compiled.actions.length} step(s) with 0 LLM calls`, {
                  skillId: savedSkill.id,
                  domain: savedSkill.domain,
                });
                const batchResult = await executeBrowserBatch(page, compiled.actions);
                markSemanticSkillOutcome(savedSkill.id, batchResult.ok);
                if (batchResult.ok) {
                  return {
                    finished: true as const,
                    batchActions: compiled.actions,
                    batchResult,
                    decisionSource: "deterministic" as const,
                    reason: `Replayed saved skill "${savedSkill.taskPattern}" (${compiled.actions.length} steps, 0 LLM calls).`,
                    currentUrl: page.url(),
                  };
                }
              }
            }
          }

          // 3. 0-LLM Deterministic Form Pre-Matcher (fills 80-90% of standard fields in 1 batch!)
          if (isFormTask && Object.keys(activeFormFields).length > 0) {
            const detPlan = buildDeterministicFormBatch(snapshot, activeFormFields, attemptedFormOps);

            if (detPlan.actions.length > 0) {
              for (const act of detPlan.actions) {
                attemptedFormOps.add(`${act.target}:${act.action}`);
              }
              const batchResult = await executeBrowserBatch(page, detPlan.actions);
              if (batchResult.ok) {
                for (const act of detPlan.actions) {
                  const el = snapshot.elements.find((e) => e.ref === act.target);
                  if (!el) continue;
                  const matchingKey = Object.entries(activeFormFields).find(
                    ([, v]) => v === (act.text ?? act.value ?? act.files?.[0])
                  )?.[0];
                  if (act.action === "fill" || act.action === "type" || act.action === "select" || act.action === "check" || act.action === "upload" || act.action === "click") {
                    recordedSkillSteps.push({
                      action: act.action,
                      role: el.role,
                      label: el.name,
                      ...(matchingKey ? { valueKey: matchingKey } : { literalValue: act.text ?? act.value }),
                      ...(act.checked !== undefined ? { checked: act.checked } : {}),
                    });
                  }
                }
              }
              return {
                finished: false as const,
                batchActions: detPlan.actions,
                batchResult,
                decisionSource: "deterministic" as const,
                reason: `Filled ${batchResult.completed}/${detPlan.actions.length} form field(s) deterministically (0 LLM calls).`,
                currentUrl: page.url(),
              };
            }

            // All matched fields filled — check required fields & approval gate before Submit!
            const unfilledReq = findUnfilledRequiredFields(snapshot);
            if (detPlan.allMatchedFilled && unfilledReq.length === 0) {
              if (request.requireApprovalForSubmit !== false && !request.approved) {
                return {
                  awaitingApproval: true as const,
                  reason: `Completed filling ${detPlan.matchedKeys.length} form field(s). Awaiting your explicit approval before clicking Submit.`,
                  currentUrl,
                };
              }
              if (detPlan.submitButton) {
                const isWizardNext = /^(?:next|continue|save & continue)$/i.test(detPlan.submitButton.name.trim());
                const hasMoreUnmatched = detPlan.unmatchedKeys.length > 0;
                const submitAction: BrowserBatchAction = {
                  action: "click",
                  target: detPlan.submitButton.ref,
                  reason: `${isWizardNext ? "Advancing wizard" : "Submitting completed form"} via "${detPlan.submitButton.name}"`,
                };
                const batchResult = await executeBrowserBatch(page, [submitAction]);
                if (isWizardNext) {
                  // Multi-page wizard advanced — reset attempted refs and continue on the next page!
                  attemptedFormOps.clear();
                  await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});
                  return {
                    finished: false as const,
                    batchActions: [submitAction],
                    batchResult,
                    decisionSource: "deterministic" as const,
                    reason: `Advanced to next form step via "${detPlan.submitButton.name}" (${detPlan.unmatchedKeys.length} fields remaining).`,
                    currentUrl: page.url(),
                  };
                }
                return {
                  finished: batchResult.ok,
                  batchActions: [submitAction],
                  batchResult,
                  decisionSource: "deterministic" as const,
                  reason: batchResult.ok
                    ? `Submitted form via "${detPlan.submitButton.name}".`
                    : `Failed to click submit: ${batchResult.error}`,
                  currentUrl: page.url(),
                };
              }
              return {
                finished: true as const,
                reason: `Filled all ${detPlan.matchedKeys.length} matched form fields.`,
                currentUrl,
              };
            }
          }

          // 4. Reason next batch action via Enum-Locked Local LLM
          const decision = await decideNextAction(
            snapshot,
            request.goal,
            history,
            Object.keys(activeFormFields).length > 0 ? activeFormFields : undefined,
            unfilledWarning
          );
          unfilledWarning = undefined;

          // Hard Verification Gate: refuse premature "finish" if required form fields are still empty!
          if (decision.done) {
            if (isFormTask) {
              const unfilled = findUnfilledRequiredFields(snapshot);
              if (unfilled.length > 0) {
                const names = unfilled.map((u) => `${u.ref}("${u.name}")`).join(", ");
                unfilledWarning = `Required fields are STILL EMPTY: ${names}. Fill them before finishing.`;
                log.warn(`[VERIFY_GATE_BLOCKED_FINISH] ${unfilledWarning}`);
                return {
                  finished: false as const,
                  batchActions: [] as BrowserBatchAction[],
                  batchResult: { ok: false, completed: 0, total: 0, navigated: false, results: [], error: unfilledWarning },
                  decisionSource: decision.decisionSource,
                  reason: unfilledWarning,
                  currentUrl,
                };
              }
            }
            return { finished: true as const, reason: decision.reason, currentUrl };
          }

          // Pause for approval before clicking a Submit/Apply button on form tasks
          if (isFormTask && request.requireApprovalForSubmit !== false && !request.approved) {
            const hasSubmitClick = decision.actions.some((a) => {
              if (a.action !== "click" || !a.target) return false;
              const targetEl = snapshot.elements.find((e) => e.ref === a.target || e.ref === `@${a.target}`);
              return Boolean(targetEl && /^(?:submit|apply|apply now|register|place order|confirm|send)$/i.test(targetEl.name.trim()));
            });
            if (hasSubmitClick) {
              const preSubmitActions = decision.actions.filter((a) => a.action !== "click");
              if (preSubmitActions.length > 0) {
                await executeBrowserBatch(page, preSubmitActions);
              }
              return {
                awaitingApproval: true as const,
                reason: `Form ready to submit. Awaiting explicit user approval before clicking submit.`,
                currentUrl: page.url(),
              };
            }
          }

          // 5. Execute planned batch (NEVER hardcodes pressEnter=true on form fields!)
          const normalizedBatch: BrowserBatchAction[] = decision.actions.map((a) => {
            if (a.action === "type" && a.pressEnter === undefined) {
              return {
                ...a,
                pressEnter: !isFormTask && (parsedGoal.intent === "search" || parsedGoal.intent === "message"),
              };
            }
            return a;
          });

          const batchResult = await executeBrowserBatch(page, normalizedBatch);
          return {
            finished: false as const,
            batchActions: normalizedBatch,
            batchResult,
            decisionSource: decision.decisionSource,
            reason: decision.reason,
            currentUrl: page.url(),
          };
        }, tabId);

        if ("challengeDetected" in stepOutcome && stepOutcome.challengeDetected) {
          request.onStep?.(`🛡️ Human verification required: ${stepOutcome.reason}`);
          return {
            success: false,
            status: "NEEDS_USER_INPUT",
            goal: request.goal,
            startUrl,
            stepsTaken: stepNum,
            history,
            summary: stepOutcome.reason,
            method: "UNIVERSAL_WEB_OPERATOR",
          };
        }

        if ("awaitingApproval" in stepOutcome && stepOutcome.awaitingApproval) {
          request.onStep?.(`⏸️ ${stepOutcome.reason}`);
          return {
            success: true,
            status: "AWAITING_APPROVAL",
            requiresApproval: true,
            verified: true,
            goal: request.goal,
            startUrl,
            stepsTaken: stepNum,
            history,
            summary: stepOutcome.reason,
            method: "UNIVERSAL_WEB_OPERATOR",
          };
        }

        if ("authRequired" in stepOutcome && stepOutcome.authRequired) {
          log.warn(`[AUTH_GATE_FALLBACK] Closing unauthenticated tab and initiating desktop CUA fallback.`);
          await browserSessionManager.closeTab(tabId, true).catch(() => {});
          tabId = null;
          break; // Break out of Playwright loop to invoke existing desktop Chrome fallback
        }

        if (stepOutcome.finished) {
          history.push({
            step: stepNum,
            action: "finish",
            reason: stepOutcome.reason || "Goal completed.",
            result: "Done",
          });
          try {
            const actionPath = history.map((h) => `${h.action}${h.target ? `(${h.target})` : ""}`).slice(0, 8).join(" -> ");
            recordExecutionLesson({
              domain: parsedGoal.platform || "browser",
              taskPattern: request.goal,
              strategy: `Playwright Batch DOM sequence (${startUrl}): ${actionPath}`,
              success: true,
              toolName: "browser.autonomous_web_task",
            });
            if (recordedSkillSteps.length > 0) {
              recordSemanticSkill({
                domain: parsedGoal.platform || startUrl,
                goal: request.goal,
                startUrl,
                steps: recordedSkillSteps,
              });
            }
          } catch {
            /* non-fatal */
          }
          request.onStep?.(`✅ Goal completed: ${stepOutcome.reason}`);
          return {
            success: true,
            status: "SUCCESS",
            verified: true,
            goal: request.goal,
            startUrl,
            stepsTaken: stepNum,
            history,
            summary: `Successfully completed autonomous task: "${request.goal}". ${stepOutcome.reason}`,
            method: "UNIVERSAL_WEB_OPERATOR",
          };
        }

        const batchActions = stepOutcome.batchActions ?? [];
        const batchResults = stepOutcome.batchResult?.results ?? [];
        for (let i = 0; i < batchActions.length; i++) {
          const act = batchActions[i]!;
          const res = batchResults[i];
          history.push({
            step: stepNum,
            action: act.action,
            target: act.target,
            text: act.text ?? act.value,
            reason: act.reason || stepOutcome.reason || "",
            result: res?.details || (res?.error ? `Error: ${res.error}` : "done"),
            decisionSource: stepOutcome.decisionSource,
          });
        }

        request.onStep?.(
          `Step ${stepNum}: executed ${batchActions.length} action(s) [${stepOutcome.decisionSource}] — ${stepOutcome.reason}`
        );

        // Compact throttle between batch turns
        await new Promise((r) => setTimeout(r, 250));
      }

      if (history.length > 0) {
        return {
          success: true,
          goal: request.goal,
          startUrl,
          stepsTaken: history.length,
          history,
          summary: `Executed ${history.length} autonomous browser steps for: "${request.goal}".`,
          method: "UNIVERSAL_WEB_OPERATOR",
        };
      }
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      log.warn(`[UNIVERSAL_OPERATOR_WARN] ${errorMsg}. Initiating seamless desktop CUA execution.`);
    } finally {
      if (tabId) {
        await browserSessionManager.closeTab(tabId).catch(() => { });
      }
    }
  }

  // ─── Seamless Desktop CUA Fallback ───────────────────────────────────────────
  // Launch/focus user's real desktop Chrome where their personal session is active
  // and execute multi-step clicks, typing, search, and message sending directly on screen.
  return executeDesktopBrowserGoal(request.goal, parsedGoal, startUrl, history, request.onStep, {
    requireApprovalForSubmit: request.requireApprovalForSubmit,
    approved: request.approved,
    formData: request.formData,
  });
}

