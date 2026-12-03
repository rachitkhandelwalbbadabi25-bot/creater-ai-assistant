import { IntentEnum } from "./semantic/semanticTypes.js";
import { Models } from "@config/models.js";
import { normalizeCommandInput, routeFastCommand } from "@graph/commandRouter.js";
import { createLogger } from "@utils/logger.js";
import { IS_RUNTIME_DEBUG, logPerf, nowMs } from "@utils/perf.js";
import { extractQuery } from "./semantic/queryExtractor.js";
import { determineExecutionMode } from "./semantic/semanticExecutionPolicy.js";
import { containsFactualAttribute } from "./semantic/intentDetector.js";

export interface RuntimeModeClassification {
  mode: RuntimeMode;
  normalizedInput: string;
  confidence: number;
  reason: string;
  detectedModes: RuntimeMode[];
  executionMode?: "deterministic" | "validation" | "conversation";
  intent?: IntentEnum;
  selectedModel?: string;
  executionSource?: "alias" | "semantic-search" | "direct-launch" | "system-command";
  targetAgent?: string;
}


const log = createLogger("runtime/RuntimeModeClassifier");

export type RuntimeMode =
  | "conversational"
  | "execution"
  | "reasoning"
  | "retrieval"
  | "orchestration"
  | "hybrid";

// Duplicate RuntimeModeClassification removed; using earlier definition with IntentEnum.BROWSER_SEARCH

const PRECOMPILED_REGEX = {
  deterministicSearch: [
    /^open\s+.+\s+and\s+search\s+.+$/i,
    /^search\s+.+\s+on\s+google$/i,
    /^search\s+.+\s+on\s+youtube$/i,
  ],
  executionKeywords: [
    /^(open|open up|launch|start|run|go to|take me to|show me|display|bring up|locate)\s+/i,
    /^(search|google|search google|find on google|look up)\s+/i,
    /^(shutdown|restart|reboot|sleep|lock|sign out|log out)\b/i,
    /\b(screenshots?|screenshort|screen\s*shot|capture\s+(?:the\s+)?screen|take\s+(?:a\s+)?ss|take\s+(?:a\s+)?screenshot)\b/i,
    /\b(what(?:'s|\s+is)\s+(?:currently\s+)?(?:open\s+on|open\s+in|on)\s+(?:my\s+)?screen|what\s+is\s+open|inspect\s+(?:the\s+|my\s+)?(?:active\s+)?window|inspect\s+(?:the\s+|my\s+)?screen|check\s+(?:my\s+)?screen|active\s+window|screen\s*pe\s*kya\s*(?:hai|chal\s*raha\s*hai))\b/i,
    /\b(click\s+(?:at|on)?\s*\d+|move\s+mouse\s+(?:to)?\s*\d+|type\s+.+)\b/i,
    /\b(?:write|type|paste|put|save|add|insert|draft|compose|create|generate|explain|tell|describe|summarize|likh|likho|daal|dal)\b.*\b(?:in|into|on|to|bin|me|pe|par)\s+(?:the\s+)?(?:notepad\+\+|npp|notepad|word\s*pad|wordpad|ms\s*word|microsoft\s*word|winword|word|vscode|vs\s*code|visual\s*studio\s*code|sticky\s*notes?|obsidian|notion|sublime(?:\s*text)?)\b/i,
    /\b(list|show)\s+(?:all\s+)?mcp\s+servers?\b/i,
    /\b(?:check|show|get|display|tell\s+me)\s+(?:my\s+)?(?:(?:laptop|pc|computer|device)(?:'s)?\s+)?(?:system\s+info|system\s+status|system\s+metrics|cpu|ram|memory\s+usage|battery)\b/i,
    /\b(?:create|make|write|save)\s+(?:a\s+)?(?:folder|directory|file|document)\b/i,
    /\b(?:read|show|view|cat|inspect|check|list)\s+(?:the\s+)?(?:file|files|folder|directory|dir|contents?\s+of)\b/i,
    /\b(?:check|list|show)\s+(?:what\s+)?files\s+(?:exist|are)\s+in\b/i,
    /\b(?:read|write|create|save|show|open|edit|delete)\b.*(?:\.\.[\\/]|(?:^|\s)[\w.-]+[\\/][\w.-]+\.[a-z0-9]{1,6}\b|(?:^|\s)\.env\b)/i,
    /\b(?:write|create|generate|save)\s+(?:a\s+)?(?:clean\s+)?(?:html|css|js|ts|py|json|md|markdown|txt|text|code)\s+(?:page|file|script|code|document)?\s*(?:in|into|to|at)\s+[\w./\\-]+/i,
    /\b(?:research|search)\b[\s\S]*\b(?:and\s+(?:save|write|summarize|summarise|give\s+me\s+(?:a\s+)?(?:short\s+)?(?:\d+[-\s]*)?(?:bullet\s+)?summary)|into\s+[\w./\\-]+)\b/i,
    /\b(message|send\s+(?:a\s+)?message|dm|text)\s+(?:to\s+)?[a-z0-9_]+\b/i,
    /\b(?:whatsapp|instagram|instragram|insta|linkedin|telegram|twitter)\s+(?:pe|par|me|mein|on)\b[\s\S]*\b(?:message|msg|dm|text|bhej|bhejo|kar|karo|send)\b/i,
    /\b(?:message|msg|dm|text)\s+(?:bhej|bhejo|bhej\s*de|bhej\s*do|send|kar\s*de|kar\s*do|karo)\b/i,
    /^(?:volume\b|awaz\b|awaaz\b|mute\b|unmute\b|toggle\s*mute|increase\s*(?:the\s*)?volume|decrease\s*(?:the\s*)?volume|lower\s*(?:the\s*)?volume|raise\s*(?:the\s*)?volume|turn\s*(?:up|down)\s*(?:the\s*)?volume)/i,
    /\bopen settings\b/i,
    /\bplay music on youtube\b/i,
  ],
  retrievalKeywords: [
    /\bwhat did i say earlier\b/i,
    /\bsummarize memory\b/i,
    /\bfind my notes\b/i,
    /\brecall previous tasks\b/i,
    /\bremember\b.*\b(earlier|before|previous)\b/i,
    /\bsearch memory\b/i,
  ],
  reasoningKeywords: [
    /^(explain|analyze|analyse|compare|teach me|walk me through)\b/i,
    /\bwhy\b.+\?/i,
    /\bpros and cons\b/i,
  ],
  orchestrationKeywords: [
    /\bautomate\b/i,
    /\bschedule\b/i,
    /\bworkflow\b/i,
    /\bset up\b.+\b(reminder|monitor|automation)\b/i,
    /\bkeep an eye on\b/i,
  ],
  conversationalKeywords: [
    /^(hi|hello|hey|yo)\b/i,
    /\bhow are you\b/i,
    /\bi feel\b/i,
    /\bcan we talk\b/i,
    /\bwhat do you think\b/i,
  ],
  screenshot: /screenshot|screenshort|screen\s+shot|capture\s+screen|take\s+screenshot|take\s+a\s+screenshot|ss/i,
  webNavigationIntent: /\b(youtube|browser|google(?!\s+chrome\b)|search|website|url|music)\b/i,
  appLaunchIntent: /\b(notepad\+\+|notepad|wordpad|word|calculator|calc|google\s+chrome|chrome|edge|firefox|vscode|vs\s*code|obsidian|notion|sublime|settings)\b/i,
  semanticSearchIndicators: /\b(google(?!\s+chrome\b)|search|find information|look up|lookup)\b/i,
  openVerbPrefix: /^(open|open up|launch|start|run|go to|take me to|show me|display|bring up|locate|find)\s+/i,
};

export function isExecutionRuntimeMode(mode: RuntimeMode): boolean {
  return mode === "execution" || mode === "hybrid";
}

export function isConversationalRuntimeMode(mode: RuntimeMode): boolean {
  return mode === "conversational" || mode === "reasoning" || mode === "retrieval";
}

function detectDeterministicSearchIntent(normalizedInput: string): RuntimeModeClassification | null {
  if (!PRECOMPILED_REGEX.deterministicSearch.some((pattern) => pattern.test(normalizedInput))) {
    return null;
  }

  if (IS_RUNTIME_DEBUG) {
    log.info("DETERMINISTIC SEARCH WORKFLOW DETECTED", { input: normalizedInput });
  }

  const classification: RuntimeModeClassification = {
    mode: "execution",
    normalizedInput,
    confidence: 0.99,
    reason: "deterministic-web-search",
    detectedModes: ["execution"],
    targetAgent: "laptopAgent",
    intent: IntentEnum.BROWSER_SEARCH,
    selectedModel: Models.FAST,
    executionSource: "semantic-search",
  };

  if (IS_RUNTIME_DEBUG) {
    log.info("EXECUTION SOURCE DETECTED", { source: classification.executionSource });
  }

  return classification;
}



const LIVE_DATA_CATEGORIES = [
  "news",
  "weather",
  "temperature",
  "forecast",
  "price",
  "stock",
  "market",
  "crypto",
  "bitcoin",
  "btc",
  "eth",
  "rate",
  "gold",
  "score",
  "match",
  "game",
  "captain",
  "standings",
  "tournament",
  "election",
  "ceo",
  "net worth",
  "president",
  "prime minister",
  "announcement",
  "announcements",
  "update",
  "updates",
  "event",
  "events",
  "release",
];

const CONVERSATIONAL_SELF_PATTERNS = [
  /\bwhat are you doing\b/i,
  /\bwhat should i\b/i,
  /\bhelp me\b/i,
  /\btell me what you\b/i,
  /\btell me (?:about )?(?:your|yourself)\b/i,
  /\bwhat (?:are|is) your\b/i,
  /\bshow (?:me )?your\b/i,
  /\blist your\b/i,
  /\bwhat have you learned\b/i,
  /\bhow (?:do|does) (?:you|your)\b/i,
  /\bwhy is this happening\b/i,
  /\bcan you explain\b/i,
  /\bwhat do you think\b/i,
  /\bare you free\b/i,
  /\btalk to me\b/i,
];

function isAssistantSelfQuestion(input: string): boolean {
  const lower = input.toLowerCase().trim();
  if (CONVERSATIONAL_SELF_PATTERNS.some((pattern) => pattern.test(lower))) {
    return true;
  }
  return /\b(?:your|yourself|about\s+you|creater(?:'s)?|apne|apni|tumhare|tumhari|tere|teri)\s+(?:self[\s-]?evolution|skills?|learned\s+(?:skills?|lessons?)|playbook|capabilities|features|proactive|memory|thinking)\b/i.test(
    lower
  );
}

function isExternalTemporalInfoRequest(normalizedInput: string, rawInput: string = normalizedInput): boolean {
  const inputLower = normalizedInput.toLowerCase();

  // 1. Direct conversational self/assistant patterns are NEVER temporal external info requests
  if (isAssistantSelfQuestion(rawInput) || isAssistantSelfQuestion(normalizedInput)) {
    return false;
  }

  // 2. Explicit search indicators + temporal word
  const hasSearchIndicators = PRECOMPILED_REGEX.semanticSearchIndicators.test(inputLower);
  if (hasSearchIndicators) {
    return true;
  }

  // 3. Known live-data category (e.g. news, weather, stock, price, ceo, score, update)
  const hasLiveDataCategory = LIVE_DATA_CATEGORIES.some((cat) => inputLower.includes(cat));

  // 4. World current event / info question patterns
  const hasWorldEventPattern =
    /\bwhat(?:'s|\s+is|\s+has)\s+(?:happening|happened|new|going on)\s+in\b/i.test(inputLower) ||
    /\b(?:latest|recent|current)\s+.*\b(?:news|update|updates|announcement|announcements|release|info|information)\b/i.test(inputLower) ||
    /\bwho\s+is\s+the\s+current\b/i.test(inputLower);

  // 5. Query extraction check for external entities — only count strong temporal markers
  //    ("latest", "today", "live", "current", "recent"), NOT bare conversational filler "now"
  const hasStrongTemporalWord = /\b(current|latest|today|recent|live|current captain|current score)\b/i.test(rawInput);
  const extraction = extractQuery(normalizedInput);
  const query = extraction?.query ? extraction.query.toLowerCase() : "";
  const hasExternalEntity =
    /\b(nvidia|openai|microsoft|google|apple|tesla|bitcoin|crypto|ai|mcp|market|stocks?)\b/i.test(inputLower) ||
    (hasStrongTemporalWord &&
      query.length > 2 &&
      !/\b(you|your|yourself|me|my|i|bro|yaar|assistant|creater|we|us|this|that|it)\b/i.test(query));

  if (hasLiveDataCategory || hasWorldEventPattern || (hasExternalEntity && query.length > 2)) {
    return true;
  }

  return false;
}

function detectSemanticFactualIntent(normalizedInput: string, rawInput: string = normalizedInput): RuntimeModeClassification | null {
  // Never hijack assistant self-questions (e.g. "tell me your self evolution skills now") as Google web searches
  if (
    isAssistantSelfQuestion(rawInput) &&
    !PRECOMPILED_REGEX.semanticSearchIndicators.test(normalizedInput)
  ) {
    return null;
  }
  // Never hijack local device/system diagnostics or workspace file commands as Google web searches
  if (
    /\b(?:cpu|ram|memory\s+usage|battery|system\s+info|system\s+status|laptop\s+cpu)\b/i.test(rawInput) ||
    /\b(?:read|write|create|save|list)\s+(?:the\s+)?(?:file|files|folder|directory)\b/i.test(rawInput) ||
    /\b(?:and\s+(?:save|write|summarize|summarise|create)|into\s+[\w./\\-]+|then\s+(?:check|list|read))\b/i.test(rawInput)
  ) {
    return null;
  }
  const isTimeSensitive = /\b(current|latest|today|now|recent|live|current captain|current score)\b/i.test(rawInput);
  const extraction = extractQuery(normalizedInput);

  if (isTimeSensitive) {
    if (isExternalTemporalInfoRequest(normalizedInput, rawInput)) {
      return {
        mode: "execution",
        normalizedInput,
        confidence: 0.95,
        reason: "time-sensitive-query",
        detectedModes: ["execution"],
        targetAgent: "laptopAgent",
        intent: IntentEnum.BROWSER_SEARCH,
        selectedModel: Models.FAST,
        executionSource: "semantic-search",
      };
    }
  }

  if (!extraction) {
    return null;
  }

  const hasSearchIndicators = PRECOMPILED_REGEX.semanticSearchIndicators.test(normalizedInput);
  const hasFactualAttribute = containsFactualAttribute(extraction.query);
  if ((!hasSearchIndicators && !hasFactualAttribute) || PRECOMPILED_REGEX.openVerbPrefix.test(normalizedInput)) {
    return null;
  }
  const classification: RuntimeModeClassification = {
    mode: "execution",
    normalizedInput,
    confidence: 0.90,
    reason: "semantic-factual-query",
    detectedModes: ["execution"],
    targetAgent: "laptopAgent",
    intent: IntentEnum.BROWSER_SEARCH,
    selectedModel: Models.FAST,
    executionSource: "semantic-search",
  };
  if (IS_RUNTIME_DEBUG) {
    log.info("SEMANTIC FACTUAL INTENT DETECTED", { query: extraction.query, classification });
  }
  return classification;
}

function detectExecutionIntent(normalizedInput: string, rawInput: string = normalizedInput): RuntimeModeClassification | null {
  const fastCommand = routeFastCommand(rawInput);
  if (fastCommand) {
    const intent =
      fastCommand.kind === "open_url" ||
      fastCommand.kind === "open_urls" ||
      fastCommand.kind === "browser_home" ||
      fastCommand.kind === "youtube"
        ? IntentEnum.BROWSER_SEARCH
        : fastCommand.kind === "open_app"
          ? IntentEnum.APP_LAUNCH
          : IntentEnum.SYSTEM_ACTION;

    let executionSource: "alias" | "semantic-search" | "direct-launch" | "system-command" = "system-command";
    if (fastCommand.kind === "open_app" || fastCommand.kind === "youtube" || fastCommand.kind === "close_app") {
      executionSource = "alias";
    } else if (
      fastCommand.kind === "open_url" ||
      fastCommand.kind === "open_urls" ||
      fastCommand.kind === "browser_home" ||
      fastCommand.kind === "open_path" ||
      fastCommand.kind === "open_downloads"
    ) {
      executionSource = "direct-launch";
    } else if (
      fastCommand.kind === "volume" ||
      fastCommand.kind === "reminder" ||
      fastCommand.kind === "social_message" ||
      fastCommand.kind === "browser_act" ||
      fastCommand.kind === "app_compose" ||
      fastCommand.kind === "app_save"
    ) {
      executionSource = "system-command";
    }

    const classification: RuntimeModeClassification = {
      mode: "execution",
      normalizedInput,
      confidence: 0.99,
      reason: `fast-command:${fastCommand.kind}`,
      detectedModes: ["execution"],
      targetAgent: "laptopAgent",
      intent,
      selectedModel: Models.FAST,
      executionSource,
    };

    if (IS_RUNTIME_DEBUG) {
      log.info("EXECUTION SOURCE DETECTED", { source: classification.executionSource });
    }

    return classification;
  }

  if (
    isAssistantSelfQuestion(rawInput) &&
    !PRECOMPILED_REGEX.semanticSearchIndicators.test(normalizedInput)
  ) {
    return null;
  }

  if (!PRECOMPILED_REGEX.executionKeywords.some((pattern) => pattern.test(normalizedInput) || pattern.test(rawInput))) {
    return null;
  }

  if (PRECOMPILED_REGEX.screenshot.test(normalizedInput)) {
    if (IS_RUNTIME_DEBUG) {
      log.info("SCREENSHOT EXECUTION INTENT DETECTED", { input: normalizedInput });
    }
  }

  const isCompoundExecution =
    /\b(?:and\s+(?:save|write|summarize|summarise|create|store|list|check|message|send|dm)|into\s+[\w./\\-]+|to\s+[\w./\\-]+\.[a-z0-9]{1,6}|then\s+(?:check|list|read|save|write|message|send|dm)|summary\b|bullet\b|research\b)\b/i.test(
      rawInput
    ) ||
    /\b(?:read|write|create|save|show|list|check)\b.*(?:\.\.[\\/]|(?:^|\s)[\w.-]+[\\/][\w.-]+\.[a-z0-9]{1,6}\b|(?:^|\s)\.env\b)/i.test(
      rawInput
    ) ||
    /\b(?:cpu|ram|memory\s+usage|system\s+info|system\s+status|system\s+metrics|battery)\b/i.test(rawInput) ||
    /\b(?:message|dm|send\s+(?:a\s+)?message)\b.*\b(?:on|to|pe|par)\b/i.test(rawInput);

  const intent = isCompoundExecution
    ? IntentEnum.SYSTEM_ACTION
    : (PRECOMPILED_REGEX.webNavigationIntent.test(normalizedInput) || /^(search|google|look up|find information)\b/i.test(normalizedInput))
      ? IntentEnum.BROWSER_SEARCH
      : PRECOMPILED_REGEX.appLaunchIntent.test(normalizedInput)
        ? IntentEnum.APP_LAUNCH
        : IntentEnum.SYSTEM_ACTION;

  let executionSource: "alias" | "semantic-search" | "direct-launch" | "system-command" = "system-command";
  if (PRECOMPILED_REGEX.screenshot.test(normalizedInput)) {
    executionSource = "system-command";
  } else if (/search|google|find on google|look up/i.test(normalizedInput) && !/^(open|launch|start|run)\s+(google|youtube)\b/i.test(normalizedInput)) {
    executionSource = "semantic-search";
  } else if (/notepad|calculator|calc|chrome|edge|firefox|vscode|settings/i.test(normalizedInput)) {
    executionSource = "alias";
  } else if (/shutdown|restart|reboot|sleep|lock|sign out|log out/i.test(normalizedInput)) {
    executionSource = "system-command";
  } else if (/^(open|launch|start|run)\s+/i.test(normalizedInput)) {
    executionSource = "direct-launch";
  }

  const executionMode = determineExecutionMode(0.97);
  const classification: RuntimeModeClassification = {
    mode: "execution",
    normalizedInput,
    confidence: 0.97,
    reason: "execution-pattern",
    detectedModes: ["execution"],
    targetAgent: "laptopAgent",
    intent,
    selectedModel: Models.FAST,
    executionSource,
    executionMode,
  };

  if (IS_RUNTIME_DEBUG) {
    log.info("EXECUTION SOURCE DETECTED", { source: classification.executionSource });
  }

  return classification;
}

export function classifyRuntimeMode(input: string): RuntimeModeClassification {
  const startedAt = nowMs();
  const normalizedInput = normalizeCommandInput(input);
  if (IS_RUNTIME_DEBUG) {
    log.info("Classifying runtime mode", { input, normalizedInput });
  }

  // Fast command check on raw input FIRST
  const hasExecution = detectExecutionIntent(normalizedInput, input);
  if (hasExecution) {
    logPerf(log, "classifyRuntimeMode completed", startedAt, { mode: hasExecution.mode });
    return hasExecution;
  }

  const deterministicSearch = detectDeterministicSearchIntent(normalizedInput);
  if (deterministicSearch) {
    logPerf(log, "classifyRuntimeMode completed", startedAt, { mode: deterministicSearch.mode });
    return deterministicSearch;
  }

  // Check for semantic factual queries (e.g., "tell me virat kohli age") or current info
  const semanticFactual = detectSemanticFactualIntent(normalizedInput, input);
  if (semanticFactual) {
    logPerf(log, "classifyRuntimeMode completed", startedAt, { mode: semanticFactual.mode });
    return semanticFactual;
  }

  const hasRetrieval = PRECOMPILED_REGEX.retrievalKeywords.some((pattern) => pattern.test(normalizedInput));
  const hasReasoning = PRECOMPILED_REGEX.reasoningKeywords.some((pattern) => pattern.test(normalizedInput));
  const hasOrchestration = PRECOMPILED_REGEX.orchestrationKeywords.some((pattern) => pattern.test(normalizedInput));
  const hasConversational = PRECOMPILED_REGEX.conversationalKeywords.some((pattern) => pattern.test(normalizedInput));

  if (hasRetrieval) {
    const result: RuntimeModeClassification = {
      mode: "retrieval",
      normalizedInput,
      confidence: 0.94,
      reason: "retrieval-pattern",
      detectedModes: ["retrieval"],
    };
    logPerf(log, "classifyRuntimeMode completed", startedAt, { mode: result.mode });
    return result;
  }

  if (hasReasoning) {
    const result: RuntimeModeClassification = {
      mode: "reasoning",
      normalizedInput,
      confidence: 0.93,
      reason: "reasoning-pattern",
      detectedModes: ["reasoning"],
    };
    logPerf(log, "classifyRuntimeMode completed", startedAt, { mode: result.mode });
    return result;
  }

  if (hasOrchestration) {
    const result: RuntimeModeClassification = {
      mode: "orchestration",
      normalizedInput,
      confidence: 0.92,
      reason: "orchestration-pattern",
      detectedModes: ["orchestration"],
    };
    logPerf(log, "classifyRuntimeMode completed", startedAt, { mode: result.mode });
    return result;
  }

  if (hasConversational) {
    const result: RuntimeModeClassification = {
      mode: "conversational",
      normalizedInput,
      confidence: 0.91,
      reason: "conversational-pattern",
      detectedModes: ["conversational"],
      intent: IntentEnum.CONVERSATION,
    };
    logPerf(log, "classifyRuntimeMode completed", startedAt, { mode: result.mode });
    return result;
  }

  const fallback: RuntimeModeClassification = {
    mode: "conversational",
    normalizedInput,
    confidence: 0.55,
    reason: "default-conversational",
    detectedModes: ["conversational"],
    intent: IntentEnum.CONVERSATION,
  };
  logPerf(log, "classifyRuntimeMode completed", startedAt, { mode: fallback.mode });
  return fallback;
}

