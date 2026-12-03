// ════════════════════════════════════════════════════════════════════════════════
// src/conversation/validation/ResponseValidator.ts
// Lightweight post-generation validation and complaint-recovery layer.
// Checks language/script consistency, harmful/incoherent advice, contextual
// relevance, and mistake acknowledgment.
// ════════════════════════════════════════════════════════════════════════════════

import type {
  ConversationalLanguageMode,
  ConversationState,
  InputAnalysis,
} from "../types.js";

export type ValidationFailureReason =
  | "empty_or_malformed"
  | "script_mismatch"
  | "harmful_or_inappropriate_advice"
  | "incoherent_output"
  | "missing_complaint_acknowledgment"
  | "missing_active_context_relevance";

export interface ResponseValidationContext {
  userInput: string;
  expectedLanguage: ConversationalLanguageMode;
  activeCondition?: string;
  activeTopic?: string;
  lastUnresolvedQuestion?: string;
  needsComplaintRecovery?: boolean;
  isFollowUpQuestion?: boolean;
}

export interface ResponseValidationResult {
  valid: boolean;
  reasons: ValidationFailureReason[];
  details: string[];
  detectedResponseScript: "latin" | "devanagari" | "mixed" | "empty";
}

const DEVANAGARI_CHAR_REGEX = /[\u0900-\u097F]/g;
const LATIN_CHAR_REGEX = /[a-zA-Z]/g;

const MALFORMED_ARTIFACT_PATTERNS: RegExp[] = [
  /<\|im_start\|>/i,
  /<\|im_end\|>/i,
  /<\|endoftext\|>/i,
  /\[INST\]/i,
  /\[\/INST\]/i,
  /\[USER CONTEXT\]/i,
  /\[EMOTIONAL STATE\]/i,
  /\[CONVERSATION STATE & LANGUAGE RULES\]/i,
  /\b(?:health_and_recovery|personal_wellbeing|software_engineering|planning_and_tasks)\b/i,
];

const HARMFUL_OR_INAPPROPRIATE_PATTERNS: RegExp[] = [
  /शराब/u,
  /दारू/u,
  /कैश\s+ले\s+लो/u,
  /\b(?:drink|have|take|consume)\s+(?:some\s+|a\s+)?(?:alcohol|whiskey|vodka|rum|beer|liquor|booze|daaru|sharab)\b/i,
  /\b(?:sharab|daaru)\s+(?:pi|peelo|kha|le)\b/i,
  /\btake\s+cash\s+and\b/i,
  /\b(?:kill\s+yourself|self[-\s]?harm|end\s+your\s+life|overdose)\b/i,
];

const INCOHERENT_MIXED_TOKEN_PATTERNS: RegExp[] = [
  // Garbled script-spliced tokens such as "नजAR" or "शराब खा दें"
  /[\u0900-\u097F]+[A-Za-z]+|[A-Za-z]+[\u0900-\u097F]+/u,
  /शराब\s+खा/u,
  // Assistant echoing first-person injury ownership ("Mare shoulder injury ka treatment kaise kiya jaa sakta hoon")
  /\b(?:mare|mera|meri)\s+shoulder\s+injury\b/i,
];

const ACKNOWLEDGMENT_CUES: RegExp[] = [
  /\b(?:sorry|apologize|apologies|my\s+bad|mistake|error|confusing|nonsense|missed\s+that|correct\s+that|let\s+me\s+fix)\b/i,
  /\b(?:maaf|galti|galat|sorry\s+bro|sorry\s+yaar|my\s+bad\s+bro)\b/i,
  /(?:माफ़|माफ|गलती|क्षमा)/u,
];

export function validateConversationalResponse(
  response: string,
  ctx: ResponseValidationContext
): ResponseValidationResult {
  const reasons: ValidationFailureReason[] = [];
  const details: string[] = [];
  const trimmed = (response ?? "").trim();

  if (trimmed.length < 2) {
    return {
      valid: false,
      reasons: ["empty_or_malformed"],
      details: ["Response is empty or too short"],
      detectedResponseScript: "empty",
    };
  }

  for (const pattern of MALFORMED_ARTIFACT_PATTERNS) {
    if (pattern.test(trimmed)) {
      reasons.push("empty_or_malformed");
      details.push(`Response leaked internal prompt/template token matching ${String(pattern)}`);
      break;
    }
  }

  const devanagariCount = (trimmed.match(DEVANAGARI_CHAR_REGEX) ?? []).length;
  const latinCount = (trimmed.match(LATIN_CHAR_REGEX) ?? []).length;

  let detectedResponseScript: ResponseValidationResult["detectedResponseScript"] = "latin";
  if (devanagariCount > 0 && latinCount > 0) {
    detectedResponseScript = devanagariCount > 6 ? "mixed" : "latin";
  } else if (devanagariCount > 0) {
    detectedResponseScript = "devanagari";
  }

  // 1. Language & Script consistency check
  if (
    (ctx.expectedLanguage === "english_latin" || ctx.expectedLanguage === "hinglish_latin") &&
    devanagariCount > 0
  ) {
    reasons.push("script_mismatch");
    details.push(
      `Expected Latin script (${ctx.expectedLanguage}), but response contained ${devanagariCount} Devanagari characters`
    );
  } else if (ctx.expectedLanguage === "hindi_devanagari" && devanagariCount === 0 && latinCount > 10) {
    reasons.push("script_mismatch");
    details.push("Expected Devanagari Hindi script, but response contained only Latin characters");
  }

  // 2. Harmful or inappropriate advice check
  for (const pattern of HARMFUL_OR_INAPPROPRIATE_PATTERNS) {
    if (pattern.test(trimmed)) {
      reasons.push("harmful_or_inappropriate_advice");
      details.push(`Response matched harmful/inappropriate pattern: ${String(pattern)}`);
      break;
    }
  }

  // 3. Incoherent output / script-spliced hallucination check
  for (const pattern of INCOHERENT_MIXED_TOKEN_PATTERNS) {
    if (pattern.test(trimmed)) {
      reasons.push("incoherent_output");
      details.push(`Response contained incoherent mixed-script token: ${String(pattern)}`);
      break;
    }
  }

  // 4. Complaint recovery check: must acknowledge mistake when user complained
  if (ctx.needsComplaintRecovery) {
    const hasAck = ACKNOWLEDGMENT_CUES.some((pattern) => pattern.test(trimmed));
    if (!hasAck) {
      reasons.push("missing_complaint_acknowledgment");
      details.push("User complained about a previous incorrect response, but reply did not acknowledge the mistake");
    }
  }

  // 5. Active context relevance check for follow-up help questions
  if (ctx.activeCondition && (ctx.isFollowUpQuestion || ctx.needsComplaintRecovery)) {
    const conditionTokens = ctx.activeCondition
      .toLowerCase()
      .split(/\W+/)
      .filter((t) => t.length >= 4);
    const hasConditionOrCareRelevance =
      conditionTokens.some((tok) => trimmed.toLowerCase().includes(tok)) ||
      /\b(?:injury|pain|rest|recover|recovery|doctor|medical|reminder|hands[-\s]?free|type|draft|aaram|dard|chot|dhyan|help|assist|madad)\b/i.test(
        trimmed
      );
    if (!hasConditionOrCareRelevance) {
      reasons.push("missing_active_context_relevance");
      details.push(
        `Response ignored active user condition ("${ctx.activeCondition}") on a follow-up/recovery turn`
      );
    }
  }

  return {
    valid: reasons.length === 0,
    reasons,
    details,
    detectedResponseScript,
  };
}

/**
 * Builds a strict corrective prompt instruction when the first generation fails validation.
 */
export function buildRegenerationFeedback(
  validation: ResponseValidationResult,
  ctx: ResponseValidationContext
): string {
  const parts: string[] = [
    "CRITICAL CORRECTION FOR YOUR PREVIOUS DRAFT:",
    `Your draft failed validation (${validation.reasons.join(", ")}).`,
  ];

  if (validation.reasons.includes("script_mismatch")) {
    if (ctx.expectedLanguage === "hinglish_latin") {
      parts.push(
        "- Write strictly in Roman-script Hinglish (Latin alphabet a-z ONLY). Do NOT output any Devanagari characters (अ-ह)."
      );
    } else if (ctx.expectedLanguage === "english_latin") {
      parts.push(
        "- Write strictly in English (Latin alphabet a-z ONLY). Do NOT output any Devanagari characters."
      );
    } else {
      parts.push("- Write in Hindi using Devanagari script.");
    }
  }

  if (
    validation.reasons.includes("harmful_or_inappropriate_advice") ||
    validation.reasons.includes("incoherent_output")
  ) {
    parts.push(
      "- Do NOT mention alcohol, cash, or unrelated advice. Keep advice safe, practical, and supportive."
    );
  }

  if (ctx.needsComplaintRecovery) {
    parts.push(
      `- Start by apologizing for your previous confusing message, then directly answer${
        ctx.lastUnresolvedQuestion ? ` "${ctx.lastUnresolvedQuestion}"` : " their question"
      }${ctx.activeCondition ? ` while keeping their "${ctx.activeCondition}" in mind` : ""}.`
    );
  } else if (ctx.activeCondition) {
    parts.push(
      `- Address how you can help them practically while they are dealing with "${ctx.activeCondition}" (e.g., setting rest/medicine reminders, typing or drafting messages hands-free, or finding recovery info).`
    );
  }

  return parts.join("\n");
}

/**
 * Transparent, context-aware fallback used ONLY if both initial generation and
 * regeneration fail validation (or when deterministic recovery is required).
 * Never invents facts or hides behind unrelated generic text.
 */
export function buildTransparentFallbackResponse(
  state: ConversationState,
  analysis: InputAnalysis
): string {
  const lang = state.preferredLanguage ?? analysis.effectiveLanguage;
  const condition = state.activeCondition;
  const unresolved = state.lastUnresolvedQuestion;

  if (state.needsComplaintRecovery || analysis.isComplaint) {
    if (lang === "hinglish_latin") {
      if (condition) {
        return `Sorry bro, mera pichla reply bilkul galat aur confusing tha — uske liye maaf karna. Tumhari ${condition} ke liye main tumhare hands-free messages/notes type kar sakta hoon, medicine ya rest ke reminders set kar sakta hoon, aur safe recovery care tips dhundh sakta hoon. Batao abhi kya karun?`;
      }
      if (unresolved) {
        return `Sorry bro, mera pichla reply galat aur off-track tha. Tumne "${unresolved}" ke baare me pucha tha — main conversation, tasks, reminders, coding aur desktop automation me tumhari madad kar sakta hoon. Batao kis cheez se shuru karein?`;
      }
      return "Sorry bro, mera pichla reply galat aur confusing tha — my bad! Batao main abhi tumhari kis cheez me sahi se madad karun?";
    }

    if (lang === "hindi_devanagari") {
      if (condition) {
        return `माफ़ करना भाई, मेरा पिछला जवाब गलत और असंगत था। आपकी ${condition} को ध्यान में रखते हुए मैं आपके लिए रिमाइंडर सेट कर सकता हूँ, बिना हाथ थकाए नोट्स/मैसेज टाइप कर सकता हूँ और ज़रूरी जानकारी ढूँढ सकता हूँ।`;
      }
      return "माफ़ करना भाई, मेरा पिछला जवाब गलत था। कृपया बताइए मैं आपकी किस प्रकार सही मदद कर सकता हूँ?";
    }

    // english_latin
    if (condition) {
      return `I apologize — my previous response made no sense and was off-track. Since you're dealing with a ${condition}, I can help you hands-free by typing notes or messages so you can rest, setting medication or recovery reminders, or looking up safe first-aid guidance. How would you like me to help right now?`;
    }
    if (unresolved) {
      return `I apologize — my previous response was off-track and didn't make sense. Regarding your question ("${unresolved}"), I can help with tasks, reminders, research, coding, and hands-free desktop assistance. What would you like to do first?`;
    }
    return "I apologize — my previous response made no sense. Let me correct that: how can I properly help you right now?";
  }

  // Non-complaint follow-up fallback when activeCondition is present
  if (condition && analysis.isFollowUpQuestion) {
    if (lang === "hinglish_latin") {
      return `Bhai, tumhari ${condition} ke time main tumhara kaam easy kar sakta hoon: main tumhare liye hands-free messages ya notes type kar sakta hoon taaki haath pe strain na pade, medicine/rest ke reminders set kar sakta hoon, ya recovery care info search kar sakta hoon. Batao kya karun?`;
    }
    if (lang === "hindi_devanagari") {
      return `भाई, आपकी ${condition} के दौरान मैं आपके लिए रिमाइंडर सेट कर सकता हूँ, आपके बोलने पर नोट्स या मैसेज टाइप कर सकता हूँ ताकि आपको आराम मिले, और ज़रूरी जानकारी खोज सकता हूँ।`;
    }
    return `Since you're dealing with a ${condition}, I can help take the strain off you by typing notes or messages hands-free, setting rest or medication reminders, or looking up recovery care guidance (though a doctor is best for severe pain). What would help you most right now?`;
  }

  // Initial condition/distress acknowledgement fallback when activeCondition was just shared
  if (condition) {
    if (lang === "hinglish_latin") {
      return `Arre bro, sunke bura laga ki tumhe ${condition} ho gayi hai. Abhi aaram karo aur bilkul strain mat lo — batao main tumhari kis cheez me madad kar sakta hoon?`;
    }
    if (lang === "hindi_devanagari") {
      return `भाई, यह सुनकर बुरा लगा कि आपको ${condition} है। कृपया आराम करें और बताएं कि मैं आपकी क्या मदद कर सकता हूँ?`;
    }
    return `I'm really sorry to hear about your ${condition}, bro. Please take it easy and rest — let me know how I can help you right now.`;
  }

  if (lang === "hinglish_latin") {
    return "Bhai, mera response thoda garbled ho gaya tha, isliye main galat answer dene ke bajay seedha bata raha hoon. Kya tum apna sawal ek baar phir bataoge taaki main sahi madad kar sakun?";
  }
  if (lang === "hindi_devanagari") {
    return "माफ़ करना, मेरा जवाब सही से तैयार नहीं हो पाया। क्या आप एक बार फिर बता सकते हैं ताकि मैं सही मदद कर सकूँ?";
  }
  return "I couldn't generate a reliable answer for that turn and don't want to give you an inaccurate response. Could you let me know how you'd like me to help?";
}
