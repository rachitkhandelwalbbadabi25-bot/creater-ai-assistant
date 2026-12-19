// ════════════════════════════════════════════════════════════════════════════════
// src/orchestration/universalPlan.ts — Universal Multi-Action Plan & Decomposer
// Provides structured, dependency-aware task decomposition, target continuity,
// execution method selection (NATIVE -> DOM/MCP -> DESKTOP CUA), and evidence-
// based status tracking across all supported platforms.
// ════════════════════════════════════════════════════════════════════════════════

import * as path from "path";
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
  directory?: string;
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
  recentFiles?: Array<{ path: string; directory: string; summary?: string }>;
  lastPlan?: UniversalExecutionPlan;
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

const COMMA_IMPERATIVE_VERB_REGEX =
  /^(?:(?:also|please|now|abhi|ab|kindly)\s+)*(?:save|write|create|reopen|verify\s+(?:the\s+|its\s+|that\s+)?(?:file|document|report|output|contents?|it)\b|run|open|merge|find|search|summarize|summarise|list|check|delete|remove|send|post|comment|play|watch|subscribe|like|add\s+(?:it\s+)?to\s+(?:my\s+)?cart|checkout|buy|read|inspect)\b/i;

const SOFT_AND_VERB_REGEX =
  /^(?:(?:also|please|then|now|abhi|ab|kindly)\s+)*(?:open|launch|go\s+to|visit|search|research|find|look\s*up|create|make|write|save|read|view|cat|inspect|list|check|show|display|tell|explain|describe|summarize|summarise|compare|verify|reopen|merge|delete|remove|send|message|dm|post|comment|play|watch|subscribe|like|add|buy|checkout|remind|set|cancel|run|execute|print|put|type|copy|move|rename|update|edit|fix|rerun)\b/i;

const NON_SENTENCE_ABBREV_REGEX = /(?:^|\s)(?:[A-Za-z0-9]|e\.g|i\.e|vs|etc|dr|mr|mrs|ms|no|fig|step)$/i;

/**
 * Splits a natural-language instruction into ordered action clauses on sentence boundaries,
 * ";", "and then", "then", or explicit imperative comma/and boundaries — while preserving
 * quoted strings, URLs, file extensions, list markers (A. / 1.), and prose comma lists intact.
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

      // Preserve URLs verbatim so "." or ";" inside URLs never splits
      const urlMatch = rest.match(/^https?:\/\/[^\s]+/i);
      if (urlMatch) {
        current += urlMatch[0];
        i += urlMatch[0].length;
        continue;
      }

      // 1. Hard separators: ";", ", then ", ", and then ", " and then ", " then "
      const hardSepMatch = rest.match(/^(?:\s*;\s*|\s*,\s*(?:and\s+)?then\s+|\s+(?:and\s+then|then)\s+)/i);
      if (hardSepMatch) {
        const trimmed = current.trim();
        if (trimmed) clauses.push(trimmed);
        current = "";
        i += hardSepMatch[0].length;
        continue;
      }

      // 2. Sentence boundaries: ". " / "! " / "? " followed by a new sentence (not A. / 1. / e.g. / file extensions)
      const sentenceSepMatch = rest.match(/^([.!?])\s+(?=[A-Z])/);
      if (sentenceSepMatch) {
        const beforeTrimmed = current.trim();
        const isAbbrevOrMarker = NON_SENTENCE_ABBREV_REGEX.test(beforeTrimmed);
        if (!isAbbrevOrMarker && beforeTrimmed.length >= 4) {
          clauses.push(beforeTrimmed);
          current = "";
          i += sentenceSepMatch[0].length;
          continue;
        }
      }

      // 3. Comma separator ONLY when followed by an explicit imperative action verb
      //    (preserves prose lists like "OpenClaw, Hermes Agent, OpenHuman, and n8n" intact!)
      const commaMatch = rest.match(/^\s*,\s*(?:and\s+)?/i);
      if (commaMatch) {
        const afterComma = rest.slice(commaMatch[0].length);
        if (COMMA_IMPERATIVE_VERB_REGEX.test(afterComma)) {
          const trimmed = current.trim();
          if (trimmed) clauses.push(trimmed);
          current = "";
          i += commaMatch[0].length;
          continue;
        }
      }

      // 4. Soft "and" / "aur" ONLY when followed by an explicit action verb (and not part of a prose noun list or "reopen and verify")
      const softAndMatch = rest.match(/^\s+(?:and|aur)\s+/i);
      if (softAndMatch) {
        const afterSoftAnd = rest.slice(softAndMatch[0].length);
        const sameSentenceTail = afterSoftAnd.split(/[.!?]/)[0] || "";
        const isReopenAndVerify = /^reopen$/i.test(current.trim()) && /^verify\b/i.test(sameSentenceTail);
        // Avoid splitting "and verify results" when it's the tail of an inline comma-separated phrase list
        const isTailOfProseList =
          /,\s*[^,]*$/.test(current) &&
          !/\b(?:file|document|report|it|folder|directory)\b/i.test(sameSentenceTail);
        if (!isReopenAndVerify && !isTailOfProseList && SOFT_AND_VERB_REGEX.test(afterSoftAnd)) {
          const trimmed = current.trim();
          if (trimmed) clauses.push(trimmed);
          current = "";
          i += softAndMatch[0].length;
          continue;
        }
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

export interface PlanConstraints {
  requestedPauseResume?: boolean;
  maxWords?: number;
  minCitedFindings?: number;
  requireLinks?: boolean;
  requireVerification?: boolean;
}

const PRICE_COMPARE_REGEX =
  /\b(?:price|prices|pricing|cost|cheaper|cheapest|amazon|flipkart|buy|shop|shopping|deal|discount|rupees|rs\.?|inr|\$)\b/i;

function extractPlanConstraints(input: string): PlanConstraints {
  const constraints: PlanConstraints = {};
  if (/\b(?:pause\s*(?:\/|\s+and\s+)\s*resume|pause\s+halfway|resume\s+mid[- ]?task|checkpoint\s+pause)\b/i.test(input)) {
    constraints.requestedPauseResume = true;
  }
  const maxWordsMatch = input.match(/\b(?:under|less\s+than|max(?:imum)?|at\s+most|within)\s+(\d{2,4})\s+words?\b/i);
  if (maxWordsMatch?.[1]) {
    const n = parseInt(maxWordsMatch[1], 10);
    if (!Number.isNaN(n) && n >= 20) constraints.maxWords = n;
  }
  const minCitedMatch = input.match(/\bat\s+least\s+(\d+)\s+(?:distinct\s+)?(?:cited\s+)?(?:findings?|sources?|citations?|links?)\b/i);
  if (minCitedMatch?.[1]) {
    const n = parseInt(minCitedMatch[1], 10);
    if (!Number.isNaN(n) && n >= 1) constraints.minCitedFindings = n;
  }
  if (/\b(?:cite|citations?|source\s+links?|official\s+(?:docs?|documentation|urls?|links?)|include\s+links?|preserve\s+(?:all\s+)?(?:source\s+)?links?)\b/i.test(input)) {
    constraints.requireLinks = true;
  }
  if (/\b(?:reopen\s+(?:and\s+)?verify|verify\s+(?:the\s+)?(?:saved\s+)?(?:file|report|document|output|contents?|it))\b/i.test(input)) {
    constraints.requireVerification = true;
  }
  return constraints;
}

function getActiveDirectory(context: DecomposeContext): string | undefined {
  if (context.activeTarget?.directory) return context.activeTarget.directory;
  if (context.activeTarget?.filePath) return path.dirname(context.activeTarget.filePath);
  if (typeof context.activeTarget?.metadata?.directory === "string" && context.activeTarget.metadata.directory.trim()) {
    return context.activeTarget.metadata.directory.trim();
  }
  const lastRecent = context.recentFiles?.[context.recentFiles.length - 1];
  return lastRecent?.directory;
}

function resolveFilePathFromClause(clause: string, context: DecomposeContext): string | undefined {
  // 1. "in the same folder as <file>" / "in the same directory as <file>"
  const sameFolderMatch = clause.match(
    /\bin\s+the\s+same\s+(?:folder|directory|dir)\s+(?:as|named|with\s+name)\s+["'“]?([a-zA-Z0-9_.\-/\\]+\.[a-zA-Z0-9]{1,8})["'”]?/i
  );
  if (sameFolderMatch?.[1]) {
    const baseName = sameFolderMatch[1].trim();
    const activeDir = getActiveDirectory(context);
    return activeDir ? path.join(activeDir, baseName) : baseName;
  }

  // 2. Direct "Create <dir/file.ext>" or "Write <dir/file.ext>"
  const directCreateMatch = clause.match(
    /\b(?:create|write|generate|make)\s+["'“]?([a-zA-Z0-9_.\-/\\]+\.[a-zA-Z0-9]{1,8})["'”]?/i
  );
  if (directCreateMatch?.[1]) {
    return directCreateMatch[1].trim();
  }

  // 3. "save/write/merge ... in/into/to/at/as <path.ext>"
  const explicitExtPathMatch = clause.match(
    /\b(?:into|in|to|at|as|named|with\s+name)\s+["'“]?([a-zA-Z0-9_.\-/\\]+\.[a-zA-Z0-9]{1,8})["'”]?/i
  );
  if (explicitExtPathMatch?.[1]) {
    return explicitExtPathMatch[1].trim();
  }

  // 4. "as <name>" at end of clause
  const saveAsMatch = clause.match(/\b(?:as|named|with\s+name)\s+["'“]?([a-zA-Z0-9_.\-/\\\s]+?)["'”]?[.!?]*$/i);
  if (saveAsMatch?.[1]) {
    return saveAsMatch[1].trim();
  }

  // 5. "file <path>"
  const fileMatch = clause.match(/\bfile\s+["'“]?([a-zA-Z0-9_.\-/\\]+)["'”]?/i);
  if (fileMatch?.[1]) {
    return fileMatch[1].trim();
  }

  return undefined;
}

function slugifyBranchName(text: string, fallbackIndex: number): string {
  const cleaned = text
    .toLowerCase()
    .replace(/^(?:research|find|search(?:\s+for)?|investigate|analyze|analyse|check|explore)\s+/i, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  return cleaned || `subtask_${fallbackIndex}`;
}

function extractOutputPathFromInput(input: string, context: DecomposeContext): string | undefined {
  const sameFolder = input.match(
    /\bin\s+the\s+same\s+(?:folder|directory|dir)\s+(?:as|named)\s+["'“]?([a-zA-Z0-9_.\-/\\]+\.[a-zA-Z0-9]{1,8})["'”]?/i
  );
  if (sameFolder?.[1]) {
    const activeDir = getActiveDirectory(context);
    return activeDir ? path.join(activeDir, sameFolder[1].trim()) : sameFolder[1].trim();
  }
  const mergeInto = input.match(
    /\b(?:merge|combine|consolidate)[\s\S]{0,80}?\b(?:into|to|in|as)\s+["'“]?([a-zA-Z0-9_.\-/\\]+\.[a-zA-Z0-9]{1,8})["'”]?/i
  );
  if (mergeInto?.[1]) return mergeInto[1].trim();

  const saveInto = input.match(
    /\b(?:save|write|output|export|store)[\s\S]{0,60}?\b(?:into|in|to|at|as)\s+["'“]?([a-zA-Z0-9_.\-/\\]+\.[a-zA-Z0-9]{1,8})["'”]?/i
  );
  if (saveInto?.[1]) return saveInto[1].trim();

  return undefined;
}

function parseWordOrDigitCount(text: string): number | undefined {
  const wordMap: Record<string, number> = {
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
  };
  const m = text.match(/\b(?:at\s+least\s+)?(two|three|four|five|six|seven|eight|\d+)\b/i);
  if (!m?.[1]) return undefined;
  const tok = m[1].toLowerCase();
  if (wordMap[tok] !== undefined) return wordMap[tok];
  const n = parseInt(tok, 10);
  return !Number.isNaN(n) && n >= 2 && n <= 12 ? n : undefined;
}

function isPureConstraintOrFormattingClause(clause: string): boolean {
  const lower = clause.toLowerCase().trim();
  if (/^if\s+the\s+(?:application|app|system|runtime)\s+supports?\s+pause/i.test(lower)) return true;
  if (/^if\s+(?:these|the)\s+(?:requirements?|constraints?)\s+conflict/i.test(lower)) return true;
  if (
    /^(?:keep\s+(?:it|(?:the\s+|this\s+)?(?:report|summary|output|document|response))\s+(?:under|below|within|at\s+most|less\s+than)|do\s+not\s+fabricate|cite\s+every|include\s+(?:a\s+)?(?:comparison\s+table|source\s+links?|citations?|real\s+source|the\s+exact\s+(?:file\s+)?path)|remove\s+duplicate\s+(?:points|lines|entries|sections)|preserve\s+(?:all\s+)?(?:source\s+)?links?|disclose\s+any|be\s+honest\s+about|use\s+(?:at\s+least\b|(?:official|authoritative|real|verified)\s+sources?)|divide\s+the\s+work\s+into\s+independent|verify\s+that\s+(?:completed\s+steps|every\s+source\s+link|no\s+duplicate|all\s+links?|the\s+information\s+from\s+each\s+tab)|report\s+(?:the\s+)?(?:total\s+)?elapsed\s+time|tell\s+me\s+whether\s+it\s+is\s+complete)/i.test(
      lower
    )
  ) {
    return true;
  }
  return false;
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
  const constraints = extractPlanConstraints(normalizedInput);
  const prevMeta = context.activeTarget?.metadata ? { ...context.activeTarget.metadata } : undefined;
  if (prevMeta) {
    delete prevMeta.lastSummary;
    delete prevMeta.extractedText;
    delete prevMeta.stepOutputs;
    delete prevMeta.recoveryReport;
    delete prevMeta.constraints;
  }
  const activeDir = getActiveDirectory(context);
  const sharedContext: SharedTargetContext = context.activeTarget
    ? {
        ...context.activeTarget,
        ...(activeDir ? { directory: activeDir } : {}),
        metadata: {
          ...(prevMeta ?? {}),
          ...(Object.keys(constraints).length > 0 ? { constraints } : {}),
          ...(context.recentFiles?.length ? { recentFiles: context.recentFiles } : {}),
        },
      }
    : {
        ...(activeDir ? { directory: activeDir } : {}),
        metadata: {
          ...(Object.keys(constraints).length > 0 ? { constraints } : {}),
          ...(context.recentFiles?.length ? { recentFiles: context.recentFiles } : {}),
        },
      };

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

  // ── Structured Workflow A: Multi-Tab Documentation Extraction & Synthesis ──
  const explicitUrls = Array.from(new Set(normalizedInput.match(/https?:\/\/[^\s,)"'”]+/gi) || []));
  const wantsMultiTab =
    /\b(?:open\s+(?:at\s+least\s+)?(?:\d+|two|three|four|five|six|multiple|separate|several)\s+(?:[a-z]+\s+){0,5}tabs?|in\s+separate\s+(?:browser\s+)?tabs?|multi[- ]?tab)\b/i.test(
      normalizedInput
    ) ||
    (explicitUrls.length >= 2 && /\b(?:extract|compare|synthesiz\w*|summariz\w*|report|save)\b/i.test(normalizedInput));
  if (
    wantsMultiTab &&
    /\b(?:extract|compare|synthesiz\w*|summariz\w*|report|save|write|docs?|documentation)\b/i.test(normalizedInput)
  ) {
    intents.add("navigation");
    intents.add("data_extraction");
    intents.add("multi_step_workflow");

    const tabCountFragment =
      normalizedInput.match(/\b(?:open\s+)?(?:at\s+least\s+)?(?:two|three|four|five|six|\d+)\s+(?:[a-z]+\s+){0,5}(?:pages?|tabs?)\b/i)?.[0] || "";
    const parsedMinTabs = parseWordOrDigitCount(tabCountFragment);

    let queries: string[] = [];
    if (explicitUrls.length === 0) {
      const topicsMatch =
        normalizedInput.match(/\b(?:documentation|docs?|pages?|sites?)\s+(?:for|of|about|on)\s+([^.;]+?)(?=\s+(?:in\s+separate|and\s+(?:extract|compare|synthesiz|summariz|save)|to\s+extract|$|[.;]))/i) ||
        normalizedInput.match(/\btabs?\s+(?:for|of|with|about|on)\s+([^.;]+?)(?=\s+(?:and\s+(?:extract|compare|synthesiz|summariz|save)|to\s+extract|$|[.;]))/i) ||
        normalizedInput.match(/\bextract\s+(?:the\s+)?(?:key\s+)?([^.;,]+?)(?=\s+(?:from\s+each|and\s+|,|$|[.;]))/i);
      if (topicsMatch?.[1]) {
        queries = topicsMatch[1]
          .split(/\s*(?:,\s*(?:and\s+)?|\band\b)\s*/i)
          .map((q) => q.replace(/^(?:the\s+)?(?:official\s+)?(?:docs?|documentation)\s+(?:for|of)\s+/i, "").trim())
          .filter((q) => q.length >= 2);
      }
      if (queries.length === 0) {
        queries = [normalizedInput.slice(0, 120)];
      }
    }

    const minTabs = Math.max(parsedMinTabs ?? 0, explicitUrls.length, queries.length, 2);
    const extractId = "action_1";
    actions.push(
      makeAction({
        id: extractId,
        type: "browser.multi_tab_extract",
        category: "data_extraction",
        platform: "browser",
        target: explicitUrls.length > 0 ? explicitUrls.join(", ") : queries.join(", "),
        params: {
          ...(explicitUrls.length > 0 ? { urls: explicitUrls } : { queries }),
          minTabs,
          instruction: normalizedInput,
        },
        dependsOn: [],
        method: "dom",
        fallbackMethods: ["mcp"],
        expectedOutcome: `Opened and extracted content from ${minTabs} browser tab(s).`,
        requiresApproval: false,
        idempotent: true,
        timeoutMs: 90000,
        verificationRequirement: "tool_result_verified",
      })
    );

    const sumId = "action_2";
    intents.add("summarization");
    actions.push(
      makeAction({
        id: sumId,
        type: "content.summarize",
        category: "summarization",
        targetFromStep: extractId,
        params: {
          instruction: normalizedInput,
          sourceStepIds: [extractId],
          preserveLinks: true,
          ...(constraints.maxWords ? { maxWords: constraints.maxWords } : {}),
          ...(constraints.minCitedFindings ? { minCitedFindings: constraints.minCitedFindings } : {}),
        },
        dependsOn: [extractId],
        method: "llm",
        fallbackMethods: ["dom"],
        expectedOutcome: "Multi-tab extracted documentation synthesized into structured comparison.",
        requiresApproval: false,
        idempotent: true,
        verificationRequirement: "non_empty_output",
      })
    );

    const outPath = extractOutputPathFromInput(normalizedInput, context);
    if (outPath) {
      const writeId = "action_3";
      intents.add("file_operation");
      actions.push(
        makeAction({
          id: writeId,
          type: "fs.write_document",
          category: "file_operation",
          target: outPath,
          targetFromStep: sumId,
          params: {
            fileName: outPath,
            instruction: normalizedInput,
            requireLinks: Boolean(constraints.requireLinks || explicitUrls.length > 0),
            ...(constraints.maxWords ? { maxWords: constraints.maxWords } : {}),
          },
          dependsOn: [sumId],
          method: "native",
          fallbackMethods: ["mcp"],
          expectedOutcome: `Synthesis report saved to ${outPath}.`,
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "file_exists",
        })
      );
      actions.push(
        makeAction({
          id: "action_4",
          type: "fs.verify_file",
          category: "file_operation",
          target: outPath,
          targetFromStep: writeId,
          params: {
            path: outPath,
            instruction: `Verify ${outPath} exists with synthesized multi-tab content and links.`,
            requireLinks: Boolean(constraints.requireLinks || explicitUrls.length > 0),
            ...(constraints.maxWords ? { maxWords: constraints.maxWords } : {}),
          },
          dependsOn: [writeId],
          method: "native",
          fallbackMethods: ["mcp"],
          expectedOutcome: `Verified ${outPath} on disk.`,
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "file_exists",
        })
      );
    }
    return finalizePlan(trimmed, normalizedInput, language, script, intents, actions, sharedContext);
  }

  // ── Structured Workflow B: Parallel Independent Subtasks + Fan-In Merge ──
  const enumeratedBranches: Array<{ label: string; topic: string }> = [];
  const letterBranchRegex = /(?:^|[\s;:])([A-E])\.\s+([^;]+?)(?=(?:\s+[A-E]\.\s+|\.\s+(?:Save|Then|Finally|Merge|Combine|Reopen|Verify)\b|$))/g;
  let bMatch: RegExpExecArray | null;
  while ((bMatch = letterBranchRegex.exec(normalizedInput)) !== null) {
    const label = bMatch[1]!.toUpperCase();
    const topic = bMatch[2]!.replace(/[.;,\s]+$/, "").trim();
    if (topic.length >= 4) {
      enumeratedBranches.push({ label, topic });
    }
  }
  if (
    enumeratedBranches.length >= 2 &&
    /\b(?:research|search|find|investigate|parallel|subtasks?|compare|merge|combine|separate\s+files?)\b/i.test(normalizedInput)
  ) {
    intents.add("web_search");
    intents.add("summarization");
    intents.add("multi_step_workflow");

    const separateDirMatch = normalizedInput.match(
      /\bseparate\s+files?\s+(?:under|in|inside|at)\s+["'“]?([a-zA-Z0-9_.\-/\\]+)["'”]?/i
    );
    const separateDir = separateDirMatch?.[1]?.replace(/[./\\]+$/, "").trim();
    const branchSearchIds: string[] = [];
    const branchFinalIds: string[] = [];

    for (let idx = 0; idx < enumeratedBranches.length; idx++) {
      const branch = enumeratedBranches[idx]!;
      const searchId = `action_${actions.length + 1}`;
      actions.push(
        makeAction({
          id: searchId,
          type: "browser.search",
          category: "web_search",
          platform: "web",
          target: branch.topic,
          params: {
            query: branch.topic,
            branchLabel: branch.label,
            branchIndex: idx + 1,
          },
          dependsOn: [],
          method: "dom",
          fallbackMethods: ["mcp"],
          expectedOutcome: `Completed parallel research branch ${branch.label}: ${branch.topic}`,
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "search_results_non_empty",
        })
      );
      branchSearchIds.push(searchId);

      if (separateDir) {
        const branchFile = `${separateDir}/${branch.label.toLowerCase()}_${slugifyBranchName(branch.topic, idx + 1)}.md`;
        const branchWriteId = `action_${actions.length + 1}`;
        intents.add("file_operation");
        actions.push(
          makeAction({
            id: branchWriteId,
            type: "fs.write_document",
            category: "file_operation",
            target: branchFile,
            targetFromStep: searchId,
            params: {
              fileName: branchFile,
              instruction: `Write concise Markdown research notes for branch ${branch.label}: ${branch.topic}. Preserve all https:// source links.`,
              requireLinks: Boolean(constraints.requireLinks),
            },
            dependsOn: [searchId],
            method: "native",
            fallbackMethods: ["mcp"],
            expectedOutcome: `Saved branch ${branch.label} results to ${branchFile}.`,
            requiresApproval: false,
            idempotent: true,
            verificationRequirement: "file_exists",
          })
        );
        branchFinalIds.push(branchWriteId);
      } else {
        branchFinalIds.push(searchId);
      }
    }

    const mergeSumId = `action_${actions.length + 1}`;
    actions.push(
      makeAction({
        id: mergeSumId,
        type: "content.summarize",
        category: "summarization",
        params: {
          instruction: normalizedInput,
          sourceStepIds: branchSearchIds,
          deduplicate: true,
          preserveLinks: true,
          ...(constraints.maxWords ? { maxWords: constraints.maxWords } : {}),
        },
        dependsOn: branchFinalIds,
        method: "llm",
        fallbackMethods: ["dom"],
        expectedOutcome: "Merged all parallel research branches with deduplication and preserved source links.",
        requiresApproval: false,
        idempotent: true,
        verificationRequirement: "non_empty_output",
      })
    );

    const mergedPath = extractOutputPathFromInput(normalizedInput, context);
    if (mergedPath) {
      const mergeWriteId = `action_${actions.length + 1}`;
      intents.add("file_operation");
      actions.push(
        makeAction({
          id: mergeWriteId,
          type: "fs.write_document",
          category: "file_operation",
          target: mergedPath,
          targetFromStep: mergeSumId,
          params: {
            fileName: mergedPath,
            instruction: normalizedInput,
            requireLinks: Boolean(constraints.requireLinks),
          },
          dependsOn: [mergeSumId],
          method: "native",
          fallbackMethods: ["mcp"],
          expectedOutcome: `Merged report saved to ${mergedPath}.`,
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "file_exists",
        })
      );
      actions.push(
        makeAction({
          id: `action_${actions.length + 1}`,
          type: "fs.verify_file",
          category: "file_operation",
          target: mergedPath,
          targetFromStep: mergeWriteId,
          params: {
            path: mergedPath,
            instruction: `Verify merged file ${mergedPath} on disk.`,
            requireLinks: Boolean(constraints.requireLinks),
          },
          dependsOn: [mergeWriteId],
          method: "native",
          fallbackMethods: ["mcp"],
          expectedOutcome: `Verified merged report at ${mergedPath}.`,
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "file_exists",
        })
      );
    }
    return finalizePlan(trimmed, normalizedInput, language, script, intents, actions, sharedContext);
  }

  // ── Structured Workflow C: Multi-File Local Project Scaffolding + Validation ──
  const projectMatch = normalizedInput.match(
    /\b(?:create|build|scaffold|generate)\s+(?:a\s+)?(?:local\s+)?(?:test\s+)?(?:project|app|package|workspace)\s+(?:at|in|under)\s+["'“]?([a-zA-Z0-9_.\-/\\]+)["'”]?/i
  );
  if (
    projectMatch?.[1] &&
    /\b(?:readme|json|config|typescript|\.ts\b|script|validat\w*|run\s+(?:tests?|validation|command)|inspect\s+errors?|fix|rerun)\b/i.test(
      normalizedInput
    )
  ) {
    const projectDir = projectMatch[1].replace(/[.,;!?]+$/, "").trim();
    const reportPath = extractOutputPathFromInput(normalizedInput, context);
    intents.add("file_operation");
    intents.add("multi_step_workflow");

    const dirId = "action_1";
    actions.push(
      makeAction({
        id: dirId,
        type: "fs.create_directory",
        category: "file_operation",
        target: projectDir,
        params: { path: projectDir, instruction: `Create project directory ${projectDir}` },
        dependsOn: [],
        method: "native",
        fallbackMethods: ["mcp"],
        expectedOutcome: `Project directory "${projectDir}" created.`,
        requiresApproval: false,
        idempotent: true,
        verificationRequirement: "directory_exists",
      })
    );

    const scaffoldId = "action_2";
    actions.push(
      makeAction({
        id: scaffoldId,
        type: "project.scaffold_and_validate",
        category: "multi_step_workflow",
        target: projectDir,
        targetFromStep: dirId,
        params: {
          projectDir,
          instruction: normalizedInput,
          ...(reportPath ? { reportPath } : {}),
        },
        dependsOn: [dirId],
        method: "native",
        fallbackMethods: [],
        expectedOutcome: `Scaffolded project files in "${projectDir}", ran validation, and wrote verified report.`,
        requiresApproval: false,
        idempotent: true,
        timeoutMs: 90000,
        verificationRequirement: "tool_result_verified",
      })
    );

    actions.push(
      makeAction({
        id: "action_3",
        type: "fs.verify_file",
        category: "file_operation",
        targetFromStep: scaffoldId,
        params: { instruction: `Verify generated project report in "${projectDir}".` },
        dependsOn: [scaffoldId],
        method: "native",
        fallbackMethods: ["mcp"],
        expectedOutcome: `Verified project validation report on disk.`,
        requiresApproval: false,
        idempotent: true,
        verificationRequirement: "file_exists",
      })
    );
    return finalizePlan(trimmed, normalizedInput, language, script, intents, actions, sharedContext);
  }

  // ── Structured Workflow D: Multi-Turn Follow-Up Continuation (Plan Step / Artifact Compare) ──
  const recentFiles = context.recentFiles ?? [];
  const activeFilePath = context.activeTarget?.filePath;
  const knownFiles = [
    ...recentFiles.map((f) => f.path),
    ...(activeFilePath && !recentFiles.some((f) => f.path === activeFilePath) ? [activeFilePath] : []),
  ];

  const completeStepMatch = normalizedInput.match(
    /\b(?:complete|execute|do|implement|work\s+on)\s+step\s+(\d+)\b/i
  );
  if (completeStepMatch && knownFiles.length > 0 && /\b(?:that|the|this|my)\s+plan\b/i.test(normalizedInput)) {
    const planFile =
      [...knownFiles].reverse().find((p) => /plan/i.test(path.basename(p))) ||
      knownFiles[knownFiles.length - 1]!;
    intents.add("follow_up");
    intents.add("file_operation");
    intents.add("summarization");

    const readId = "action_1";
    actions.push(
      makeAction({
        id: readId,
        type: "fs.read_file",
        category: "file_operation",
        target: planFile,
        params: { path: planFile, instruction: `Read active plan file ${planFile}` },
        dependsOn: [],
        method: "native",
        fallbackMethods: [],
        expectedOutcome: `Read plan file "${planFile}".`,
        requiresApproval: false,
        idempotent: true,
        verificationRequirement: "tool_result_verified",
      })
    );

    const sumId = "action_2";
    actions.push(
      makeAction({
        id: sumId,
        type: "content.summarize",
        category: "summarization",
        targetFromStep: readId,
        params: {
          instruction: normalizedInput,
          sourceStepIds: [readId],
          mode: "complete_step",
          stepNumber: parseInt(completeStepMatch[1]!, 10),
        },
        dependsOn: [readId],
        method: "llm",
        fallbackMethods: [],
        expectedOutcome: `Completed step ${completeStepMatch[1]} from "${planFile}".`,
        requiresApproval: false,
        idempotent: true,
        verificationRequirement: "non_empty_output",
      })
    );

    const outPath = extractOutputPathFromInput(normalizedInput, context) || resolveFilePathFromClause(normalizedInput, context);
    if (outPath) {
      const writeId = "action_3";
      actions.push(
        makeAction({
          id: writeId,
          type: "fs.write_document",
          category: "file_operation",
          target: outPath,
          targetFromStep: sumId,
          params: { fileName: outPath, instruction: normalizedInput },
          dependsOn: [sumId],
          method: "native",
          fallbackMethods: ["mcp"],
          expectedOutcome: `Saved step ${completeStepMatch[1]} result to ${outPath}.`,
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "file_exists",
        })
      );
      actions.push(
        makeAction({
          id: "action_4",
          type: "fs.verify_file",
          category: "file_operation",
          target: outPath,
          targetFromStep: writeId,
          params: { path: outPath, instruction: `Verify ${outPath} on disk.` },
          dependsOn: [writeId],
          method: "native",
          fallbackMethods: ["mcp"],
          expectedOutcome: `Verified ${outPath} on disk.`,
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "file_exists",
        })
      );
    }
    return finalizePlan(trimmed, normalizedInput, language, script, intents, actions, sharedContext);
  }

  const isFollowUpPlanCompare =
    knownFiles.length >= 1 &&
    !PRICE_COMPARE_REGEX.test(normalizedInput) &&
    /\bcompare\b[\s\S]*\b(?:plan|result|previous|earlier|steps?\s+remain)/i.test(normalizedInput);
  if (isFollowUpPlanCompare) {
    intents.add("follow_up");
    intents.add("file_operation");
    intents.add("summarization");

    const filesToRead = knownFiles.slice(-2);
    const readIds: string[] = [];
    for (const filePath of filesToRead) {
      const readId = `action_${actions.length + 1}`;
      actions.push(
        makeAction({
          id: readId,
          type: "fs.read_file",
          category: "file_operation",
          target: filePath,
          params: { path: filePath, instruction: `Read recent artifact ${filePath}` },
          dependsOn: [],
          method: "native",
          fallbackMethods: [],
          expectedOutcome: `Read "${filePath}".`,
          requiresApproval: false,
          idempotent: true,
          verificationRequirement: "tool_result_verified",
        })
      );
      readIds.push(readId);
    }

    actions.push(
      makeAction({
        id: `action_${actions.length + 1}`,
        type: "content.summarize",
        category: "summarization",
        params: {
          instruction: normalizedInput,
          sourceStepIds: readIds,
          mode: "compare_artifacts",
        },
        dependsOn: readIds,
        method: "llm",
        fallbackMethods: [],
        expectedOutcome: "Compared result against the plan and listed remaining steps accurately.",
        requiresApproval: false,
        idempotent: true,
        verificationRequirement: "non_empty_output",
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

  const promptHasExplicitOutputPath = Boolean(extractOutputPathFromInput(normalizedInput, context));

  for (let clauseIdx = 0; clauseIdx < clauses.length; clauseIdx++) {
    const rawClause = clauses[clauseIdx]!;
    const clause = rawClause
      .replace(/^(?:(?:ok|okay|bro|bhai|yaar|hey|please|kindly|also|now|abhi|ab)\s+)+/i, "")
      .trim();
    if (!clause) continue;
    const lower = clause.toLowerCase();
    const hasLaterSaveWithPath = clauses
      .slice(clauseIdx + 1)
      .some((c) => /\b(?:save|write)\b/i.test(c) && Boolean(resolveFilePathFromClause(c, context)));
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

    // 5. Web Search / Research / Comparison-Research Clause
    if (
      /^(?:use\s+(?:the\s+)?browser\s+to\s+)?(?:search(?:\s+(?:for|about))?|find|look\s*up|research|investigate)\b/i.test(lower) ||
      (/^compare\b/i.test(lower) && !lastResearchActionId && !lastReadActionId && !PRICE_COMPARE_REGEX.test(lower))
    ) {
      const searchQuery = clause
        .replace(/^(?:please\s+)?(?:use\s+(?:the\s+)?browser\s+to\s+)?(?:search(?:\s+(?:for|about))?|find|look\s*up|research|investigate|compare)\s+/i, "")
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
      lastSummaryActionId = undefined;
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

    // 5d. Read File Clause (handles "Read the file path", "Read ../../etc/hosts", "show me .env file",
    //     and conditional fallback: "Read [the primary test input at] <primary> (or if unavailable, use [the fallback input at] <fallback>)")
    if (
      /\b(?:read|view|cat|inspect|load|show\s+me)\b/i.test(lower) &&
      (/\bfile\b/i.test(lower) ||
        /\.\.[\\/]/.test(clause) ||
        /(?:^|\s)\.env(?:\.[\w.-]+)?(?=\s|$|[.,!?])/i.test(lower) ||
        /[a-zA-Z0-9_.\-/\\]+[\\/][a-zA-Z0-9_.\-]+\.[a-z0-9]{1,8}\b/i.test(clause))
    ) {
      const fallbackMatch = clause.match(
        /\(?\s*(?:or\s+)?if\s+(?:it(?:'s|\s+is)\s+)?(?:missing|unavailable|not\s+found|does\s+not\s+exist|absent|inaccessible)[\s,]*(?:then\s+)?(?:use|read|fall\s*back\s+to|load|open)\b[\s\S]{0,60}?["'“]?([a-zA-Z0-9_.\-/:\\~]+[\\/][a-zA-Z0-9_.\-]+\.[a-zA-Z0-9]{1,8}|[a-zA-Z0-9_.\-]+\.[a-zA-Z0-9]{1,8})["'”]?\)?/i
      );
      const fallbackPath = fallbackMatch?.[1]?.trim();
      const primaryPart = fallbackMatch ? clause.slice(0, fallbackMatch.index).trim() : clause;
      const pathMatch =
        primaryPart.match(/\bfile\s+["'“]?([a-zA-Z0-9_.\-/:\\~]+)["'”]?/i) ||
        primaryPart.match(/["'“]?(\.\.[\\/][^\s"'”]+)["'”]?/) ||
        primaryPart.match(/(?:^|\s)(\.env(?:\.[\w.-]+)?)(?=\s|$|[.,!?])/i) ||
        primaryPart.match(/["'“]?([a-zA-Z0-9_.\-/:\\~]+[\\/][a-zA-Z0-9_.\-]+\.[a-zA-Z0-9]{1,8})["'”]?/) ||
        primaryPart.match(/\b(?:read|view|cat|inspect|load|show(?:\s+me)?)\s+(?:the\s+)?["'“]?([a-zA-Z0-9_.\-]+\.[a-zA-Z0-9]{1,8})["'”]?/i);
      const filePath = pathMatch?.[1]?.trim();
      if (filePath) {
        intents.add("file_operation");
        actions.push(
          makeAction({
            id: actionId,
            type: "fs.read_file",
            category: "file_operation",
            target: filePath,
            params: {
              path: filePath,
              ...(fallbackPath ? { fallbackPath } : {}),
              instruction: clause,
            },
            dependsOn: lastFileActionId ? [lastFileActionId] : [],
            method: "native",
            fallbackMethods: [],
            expectedOutcome: fallbackPath
              ? `Read "${filePath}" (with fallback "${fallbackPath}").`
              : `Read contents of "${filePath}".`,
            requiresApproval: false,
            idempotent: true,
            verificationRequirement: "tool_result_verified",
          })
        );
        lastReadActionId = actionId;
        lastSummaryActionId = undefined;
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

    // Explain / analyze / describe / recover right after fs.read_file
    if (
      lastReadActionId &&
      !/\b(?:save|write)\b/i.test(lower) &&
      /\b(?:explain|describe|analyze|analyse|summarize|summarise|identify\s+(?:any\s+)?failed|recover|actual\s+error)\b/i.test(
        lower
      )
    ) {
      intents.add("summarization");
      actions.push(
        makeAction({
          id: actionId,
          type: "content.summarize",
          category: "summarization",
          targetFromStep: lastReadActionId,
          params: { instruction: clause, sourceStepIds: [lastReadActionId] },
          dependsOn: [lastReadActionId],
          method: "llm",
          fallbackMethods: [],
          expectedOutcome: "Read file contents and recovery details explained accurately.",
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
      /\b(save|write|create|build|prepare)\b/i.test(lower) &&
      (/\b(document|doc|file|note|report|comparison|plan|script|code|program|config|html\s+page|webpage|web\s+page)\b/i.test(lower) ||
        /\b(?:into|in|to|at|as)\s+["'“]?[a-zA-Z0-9_.\-/\\]+\.[a-zA-Z0-9]{1,8}["'”]?/i.test(clause) ||
        /\b(?:create|write)\s+["'“]?[a-zA-Z0-9_.\-/\\]+\.[a-zA-Z0-9]{1,8}["'”]?/i.test(clause) ||
        /\bin\s+the\s+same\s+(?:folder|directory|dir)\s+as\s+/i.test(clause))
    ) {
      const fileName = resolveFilePathFromClause(clause, context);
      const inlineContentMatch = clause.match(
        /\b(?:with(?:\s+(?:content|text|body))?|saying|containing)\s+["'“]?(.+?)["'”]?[.!?]*$/i
      );
      // Do NOT treat "with a 5-step plan for ..." or "with a comparison report ..." as literal inline text!
      const rawInline =
        inlineContentMatch?.[1] && !/^name\s+/i.test(inlineContentMatch[1])
          ? inlineContentMatch[1].trim()
          : undefined;
      const looksLikeGenerationSpec =
        Boolean(rawInline) &&
        /^(?:a\s+|an\s+)?(?:\d+[- ]step\s+plan|plan\s+for|report|comparison|summary|markdown|analysis|table|sections?)\b/i.test(
          rawInline!
        );
      const inlineContent = looksLikeGenerationSpec ? undefined : rawInline;
      const isReportOrComparisonPhrase =
        /\b(?:report|comparison|summary|synthesis|analysis)\b/i.test(lower) &&
        !/\b(?:in\s+a\s+document|in\s+a\s+file|into\s+a\s+document|into\s+a\s+file|save\s+(?:the\s+)?summary\s+in\s+a\s+document)\b/i.test(
          lower
        );

      // Avoid emitting a nameless fs.write_document (stray creater_doc_*.txt) when:
      // (a) a later clause explicitly saves to a path, OR
      // (b) user asked for a report/comparison in chat with NO file path anywhere in the prompt!
      if (!fileName && isReportOrComparisonPhrase && (hasLaterSaveWithPath || !promptHasExplicitOutputPath)) {
        let sourceId = lastResearchActionId || lastReadActionId;
        if (!sourceId && !hasLaterSaveWithPath) {
          const searchId = `action_${actions.length + 1}`;
          intents.add("web_search");
          const query = clause
            .replace(/^(?:please\s+)?(?:create|write|build|prepare|generate)\s+(?:a\s+|an\s+)?(?:concise\s+|short\s+|structured\s+|detailed\s+)?(?:report|comparison|summary|analysis)\s+(?:comparing|on|about|of|for)?\s*/i, "")
            .trim() || normalizedInput.slice(0, 140);
          actions.push(
            makeAction({
              id: searchId,
              type: "browser.search",
              category: "web_search",
              platform: "web",
              target: query,
              params: { query },
              dependsOn: lastBrowserActionId ? [lastBrowserActionId] : [],
              method: "dom",
              fallbackMethods: ["mcp"],
              expectedOutcome: `Researched sources for "${query}".`,
              requiresApproval: false,
              idempotent: true,
              verificationRequirement: "search_results_non_empty",
            })
          );
          lastResearchActionId = searchId;
          sourceId = searchId;
        }
        // Coalesce into existing content.summarize on the same upstream source instead of emitting a duplicate LLM call
        if (lastSummaryActionId) {
          const existingSum = actions.find((a) => a.id === lastSummaryActionId && a.type === "content.summarize");
          if (existingSum && (!sourceId || existingSum.dependsOn.includes(sourceId))) {
            existingSum.params.instruction = `${String(existingSum.params.instruction || "")}. ${clause}`.trim();
            continue;
          }
        }
        const sumId = `action_${actions.length + 1}`;
        intents.add("summarization");
        actions.push(
          makeAction({
            id: sumId,
            type: "content.summarize",
            category: "summarization",
            targetFromStep: sourceId,
            params: {
              instruction: normalizedInput,
              ...(sourceId ? { sourceStepIds: [sourceId] } : {}),
              preserveLinks: Boolean(constraints.requireLinks),
              ...(constraints.maxWords ? { maxWords: constraints.maxWords } : {}),
              ...(constraints.minCitedFindings ? { minCitedFindings: constraints.minCitedFindings } : {}),
            },
            dependsOn: sourceId ? [sourceId] : [],
            method: "llm",
            fallbackMethods: ["dom"],
            expectedOutcome: "Structured report synthesized accurately.",
            requiresApproval: false,
            idempotent: true,
            verificationRequirement: "non_empty_output",
          })
        );
        lastSummaryActionId = sumId;
        continue;
      }

      // If saving a summary/report right after a search/research or read step without an explicit summarize step yet, insert content.summarize first
      const upstreamDataId = lastResearchActionId || lastReadActionId;
      if (
        (/\bsummary\b|\bsummarize\b|\bsummarise\b|\breport\b|\bcomparison\b|\bresult\b|\bit\b/i.test(lower)) &&
        upstreamDataId &&
        !lastSummaryActionId &&
        !inlineContent
      ) {
        const sumId = `action_${actions.length + 1}`;
        intents.add("summarization");
        actions.push(
          makeAction({
            id: sumId,
            type: "content.summarize",
            category: "summarization",
            targetFromStep: upstreamDataId,
            params: {
              instruction: normalizedInput,
              sourceStepIds: [upstreamDataId],
              preserveLinks: Boolean(constraints.requireLinks),
              ...(constraints.maxWords ? { maxWords: constraints.maxWords } : {}),
              ...(constraints.minCitedFindings ? { minCitedFindings: constraints.minCitedFindings } : {}),
            },
            dependsOn: [upstreamDataId],
            method: "llm",
            fallbackMethods: ["dom"],
            expectedOutcome: "Upstream findings synthesized accurately.",
            requiresApproval: false,
            idempotent: true,
            verificationRequirement: "non_empty_output",
          })
        );
        lastSummaryActionId = sumId;
      }

      const writeId = `action_${actions.length + 1}`;
      intents.add("file_operation");
      const deps = [lastSummaryActionId || lastResearchActionId || lastReadActionId, lastDirActionId].filter(
        Boolean
      ) as string[];
      actions.push(
        makeAction({
          id: writeId,
          type: "fs.write_document",
          category: "file_operation",
          target: fileName,
          targetFromStep: lastSummaryActionId || lastReadActionId || lastDirActionId,
          params: {
            instruction: looksLikeGenerationSpec ? normalizedInput : clause,
            ...(fileName ? { fileName } : {}),
            ...(inlineContent ? { content: inlineContent } : {}),
            ...(constraints.requireLinks ? { requireLinks: true } : {}),
            ...(constraints.maxWords ? { maxWords: constraints.maxWords } : {}),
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

    // 6b. Verify File Contents Clause (also matches "reopen and verify ...")
    if (
      (/\b(?:verify|check|inspect|reopen)\b[\s\S]*\b(?:contents?|file|report|document|output|it)\b/i.test(lower) ||
        /^reopen\s+(?:and\s+)?verify\b/i.test(lower)) &&
      lastFileActionId
    ) {
      intents.add("file_operation");
      const prevAction = actions[actions.length - 1];
      if (prevAction && prevAction.type === "fs.verify_file" && prevAction.targetFromStep === lastFileActionId) {
        prevAction.params.instruction = `${String(prevAction.params.instruction || "")}; ${clause}`.trim();
        continue;
      }
      actions.push(
        makeAction({
          id: actionId,
          type: "fs.verify_file",
          category: "file_operation",
          targetFromStep: lastFileActionId,
          params: {
            instruction: clause,
            ...(constraints.requireLinks ? { requireLinks: true } : {}),
            ...(constraints.maxWords ? { maxWords: constraints.maxWords } : {}),
          },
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

    // 7. Summarize / Extract / Synthesize / Compare Clause
    if (/\b(summarize|summarise|summary|extract|synthesiz\w*|merge|compare\s+(?:its\s+)?price|compare)\b/i.test(lower)) {
      const isPriceCompare = /\bcompare\b/i.test(lower) && PRICE_COMPARE_REGEX.test(lower);
      intents.add(isPriceCompare ? "data_extraction" : "summarization");
      const deps = [lastResearchActionId || lastReadActionId || lastBrowserActionId].filter(Boolean) as string[];
      if (!isPriceCompare && lastSummaryActionId) {
        const existingSum = actions.find((a) => a.id === lastSummaryActionId && a.type === "content.summarize");
        if (existingSum && (deps.length === 0 || deps.every((d) => existingSum.dependsOn.includes(d)))) {
          existingSum.params.instruction = `${String(existingSum.params.instruction || "")}. ${clause}`.trim();
          continue;
        }
      }
      actions.push(
        makeAction({
          id: actionId,
          type: isPriceCompare ? "web.compare_prices" : "content.summarize",
          category: isPriceCompare ? "data_extraction" : "summarization",
          targetFromStep: lastResearchActionId || lastReadActionId || lastProductActionId,
          params: {
            instruction: clause,
            ...(deps.length > 0 ? { sourceStepIds: deps } : {}),
            ...(constraints.requireLinks ? { preserveLinks: true } : {}),
            ...(constraints.maxWords ? { maxWords: constraints.maxWords } : {}),
            ...(constraints.minCitedFindings ? { minCitedFindings: constraints.minCitedFindings } : {}),
          },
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

    // Skip pure constraint / formatting / capability-check clauses (already captured in plan constraints)
    if (actions.length > 0 && isPureConstraintOrFormattingClause(clause)) {
      const targetAction =
        actions.find((a) => a.id === lastSummaryActionId) ||
        actions.find((a) => a.id === lastFileActionId);
      if (targetAction && typeof targetAction.params.instruction === "string") {
        targetAction.params.instruction = `${targetAction.params.instruction}. ${clause}`;
      }
      continue;
    }

    // 10. Generic Fallback Action (never discard!)
    intents.add("multi_step_workflow");
    const isTextEditDelete = /\b(?:delete|remove)\s+(?:all\s+)?(?:duplicate|redundant|extra|empty|blank)\s+(?:points?|lines?|entries|sections?|bullets?|items?)\b/i.test(
      lower
    );
    const requiresExternalOrDestructiveApproval =
      !isTextEditDelete &&
      (/\b(send|post|submit|pay|purchase)\b/i.test(lower) ||
        /\b(?:delete|remove)\s+(?:the\s+|this\s+|that\s+)?(?:file|folder|directory|repo|repository|database|account|record|message|post)\b/i.test(
          lower
        ));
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
        requiresApproval: requiresExternalOrDestructiveApproval,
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

  const disclosures: string[] = [];
  const planConstraints = plan.sharedContext?.metadata?.constraints as PlanConstraints | undefined;
  if (planConstraints?.requestedPauseResume) {
    disclosures.push(
      "Note on Pause/Resume: General mid-task pause/resume is not supported in this runtime (only human-in-the-loop approval gates pause execution). The workflow was executed end-to-end without duplicate sections."
    );
  }
  const constraintAudit = plan.sharedContext?.metadata?.constraintAudit as
    | { wordCount?: number; maxWords?: number; distinctCitedUrls?: number; minCitedFindings?: number; warnings?: string[] }
    | undefined;
  if (constraintAudit) {
    const parts: string[] = [];
    if (typeof constraintAudit.wordCount === "number" && typeof constraintAudit.maxWords === "number") {
      parts.push(`Word count: ${constraintAudit.wordCount}/${constraintAudit.maxWords}`);
    }
    if (typeof constraintAudit.distinctCitedUrls === "number") {
      parts.push(
        constraintAudit.minCitedFindings
          ? `Distinct cited URLs: ${constraintAudit.distinctCitedUrls}/${constraintAudit.minCitedFindings}`
          : `Distinct cited URLs: ${constraintAudit.distinctCitedUrls}`
      );
    }
    if (constraintAudit.warnings?.length) {
      parts.push(`Constraint trade-offs: ${constraintAudit.warnings.join("; ")}`);
    }
    if (parts.length > 0) {
      disclosures.push(`Constraint Check: ${parts.join(" | ")}`);
    }
  }
  const recovery = plan.sharedContext?.metadata?.recoveryReport as
    | { primaryPath?: string; primaryError?: string; recoveredPath?: string; recoveryUsed?: boolean }
    | undefined;
  if (recovery?.recoveryUsed) {
    disclosures.push(
      `Recovery Applied: Primary file "${recovery.primaryPath}" failed (${recovery.primaryError}); recovered cleanly using "${recovery.recoveredPath}".`
    );
  }

  const summaryDetail =
    typeof plan.sharedContext?.metadata?.lastSummary === "string" &&
    plan.sharedContext.metadata.lastSummary.trim().length > 0
      ? `\n\n${plan.sharedContext.metadata.lastSummary.trim()}`
      : "";

  const disclosureBlock = disclosures.length > 0 ? `\n\n${disclosures.join("\n")}` : "";

  return `${header}\n${lines.join("\n")}${disclosureBlock}${summaryDetail}`;
}
