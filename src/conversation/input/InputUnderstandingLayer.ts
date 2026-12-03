// packages/convo/src/input/InputUnderstandingLayer.ts

import type {
  ConversationalLanguageMode,
  ConversationalScript,
  InputAnalysis,
} from "../types.js";

const DEVANAGARI_REGEX = /[\u0900-\u097F]/g;

// Core Roman-script Hindi/Hinglish lexical markers (excluding casual English words)
const HINGLISH_MARKERS = new Set([
  "acha",
  "achha",
  "accha",
  "aaj",
  "abhi",
  "abb",
  "aur",
  "arre",
  "arey",
  "apna",
  "apne",
  "apni",
  "baat",
  "bata",
  "batao",
  "bhai",
  "bohot",
  "bahut",
  "bura",
  "chal",
  "chalo",
  "dard",
  "dekh",
  "dekho",
  "dimag",
  "galat",
  "gaya",
  "gayi",
  "gaye",
  "ha",
  "haan",
  "hai",
  "hain",
  "ham",
  "ho",
  "hoga",
  "hogaya",
  "hogayi",
  "hua",
  "hui",
  "hugaya",
  "hugayi",
  "hum",
  "iske",
  "isko",
  "kab",
  "kaha",
  "kahan",
  "kaise",
  "kase",
  "kal",
  "kar",
  "kara",
  "kare",
  "karo",
  "karta",
  "karte",
  "karu",
  "kon",
  "kaun",
  "kuch",
  "kya",
  "kyu",
  "kyun",
  "lag",
  "laga",
  "likh",
  "likha",
  "likho",
  "liye",
  "main",
  "maine",
  "mare",
  "mera",
  "mere",
  "meri",
  "mujhe",
  "mujhko",
  "na",
  "nahi",
  "nhi",
  "pagal",
  "pata",
  "raha",
  "rahi",
  "rahe",
  "sahi",
  "sakta",
  "sakte",
  "sakti",
  "samajh",
  "tabiyat",
  "tera",
  "tere",
  "teri",
  "tha",
  "thi",
  "theek",
  "thik",
  "thoda",
  "tu",
  "tum",
  "tumhara",
  "tujhe",
  "usse",
  "vo",
  "woh",
  "yaar",
  "ye",
  "yeh",
]);

const COMPLAINT_PATTERNS: RegExp[] = [
  /\bwhat\s+are\s+you\s+(?:writing|saying|talking\s+about)\b/i,
  /\bwhat\s+(?:the\s+(?:heck|hell|fuck)|on\s+earth)\s+are\s+you\s+doing\b/i,
  /\b(?:this|that|it)\s+is\s+(?:nonsense|gibberish|rubbish|garbage|wrong|incorrect|stupid|crazy|insane)\b/i,
  /\bmakes?\s+no\s+sense\b/i,
  /\b(?:nonsense|gibberish|bakwas|bakwaas)\b/i,
  /\bye\s+kya\s+(?:likh|bol|kar)\s+raha\b/i,
  /\bkya\s+(?:likh|bol)\s+raha\s+(?:ha|hai)\b/i,
  /\bpagal\s+(?:ha|hai|ho)\s+(?:tu\s+)?kya\b/i,
  /\b(?:galat|wrong)\s+(?:answer|reply|response|bol|likh)\b/i,
  /\bwhy\s+did\s+you\s+(?:write|say)\s+that\b/i,
  /\bare\s+you\s+(?:drunk|crazy|mad|insane|high)\b/i,
];

const FOLLOWUP_PATTERNS: RegExp[] = [
  /\bwhat\s+can\s+you\s+do(?:\s+for\s+me|\s+to\s+help)?\b/i,
  /\bwhat\s+things\s+(?:can\s+you|you\s+can)\s+do\b/i,
  /\bhow\s+can\s+you\s+(?:help|assist)(?:\s+me)?\b/i,
  /\bwhat\s+should\s+i\s+do(?:\s+now|\s+about\s+it)?\b/i,
  /\b(?:mare|mere)\s+liye\s+kya(?:\s+kya)?\s+kar\s+sakt[aei]\b/i,
  /\b(?:mujhe|meri)\s+(?:kya\s+)?(?:help|madad)\s+kar\s+sakt[aei]\b/i,
  /\bab\s+(?:main\s+)?kya\s+(?:karu|karun|kare)\b/i,
  /\bcan\s+you\s+help\s+me(?:\s+with\s+(?:this|it|that))?\b/i,
  /\bany\s+(?:advice|tips|suggestions)\b/i,
];

const TOPIC_RESUMPTION_PATTERNS: RegExp[] = [
  /\bback\s+to\s+(?:my|the|our)\b/i,
  /\banyway[,\s]+(?:about|regarding)\s+my\b/i,
  /\bwhat\s+about\s+my\s+(?:injury|pain|shoulder|health|problem|issue|question)\b/i,
  /\bas\s+i\s+was\s+saying\b/i,
  /\bwapas\s+us\s+baat\s+pe\b/i,
];

function detectExplicitLanguageSwitch(text: string): ConversationalLanguageMode | undefined {
  const lower = text.toLowerCase();
  if (
    /\b(?:speak|reply|talk|write|respond|answer)\s+in\s+english\b/i.test(lower) ||
    /\benglish\s+(?:me|mein|only)\s+(?:baat|bol|likh|reply)\b/i.test(lower)
  ) {
    return "english_latin";
  }
  if (
    /\b(?:speak|reply|talk|write|respond|answer)\s+in\s+hinglish\b/i.test(lower) ||
    /\bhinglish\s+(?:me|mein)\s+(?:baat|bol|likh|reply)\b/i.test(lower)
  ) {
    return "hinglish_latin";
  }
  if (
    /\b(?:speak|reply|talk|write|respond|answer)\s+in\s+(?:pure\s+)?(?:devanagari|hindi\s+script)\b/i.test(lower) ||
    /हिंदी\s+में\s+(?:बात|जवाब|लिखो)/u.test(text)
  ) {
    return "hindi_devanagari";
  }
  return undefined;
}

/**
 * Extracts user health/personal condition cues generically without hardcoding a single phrase.
 */
function extractUserCondition(text: string): string | undefined {
  const clean = text.trim().replace(/['"`]+$/g, "").trim();
  const lower = clean.toLowerCase();

  // Specific injury / pain / symptom expressions: "<body-part/type> injury/pain/ache/sprain/fracture/fever"
  const injuryMatch = clean.match(
    /\b([a-zA-Z]+\s+(?:injury|pain|ache|sprain|strain|fracture|infection|problem|issue|hurt|hurts|sore))\b/i
  );
  if (injuryMatch && injuryMatch[1]) {
    const candidate = injuryMatch[1].trim().toLowerCase();
    // Filter out non-condition filler lead words like "my", "mare", "mere", "like"
    const normalizedCandidate = candidate.replace(/^(?:like|mare|mere|meri|my|a|an|the)\s+/i, "").trim();
    if (normalizedCandidate.length >= 3) {
      return normalizedCandidate;
    }
  }

  if (/\b(?:injury|injured|hurt|fracture|sprain|fever|headache|migraine|sick|ill|unwell|dard|tabiyat\s+kharab|chot)\b/i.test(lower)) {
    return clean.slice(0, 80);
  }

  if (/\b(?:i\s+am\s+not\s+(?:good|well|okay|ok|feeling\s+well|doing\s+well)|feeling\s+(?:low|down|sick|unwell|tired|exhausted))\b/i.test(lower)) {
    return clean.slice(0, 80);
  }

  return undefined;
}

function inferTopicFromText(text: string, extractedCondition?: string, isComplaint?: boolean): string | undefined {
  const lower = text.toLowerCase();
  if (isComplaint) return undefined; // Complaint keeps the prior topic active
  if (extractedCondition) {
    if (/\b(injury|injured|pain|ache|sprain|fracture|fever|headache|sick|ill|dard|tabiyat|chot|hurt)\b/i.test(lower)) {
      return "health_and_recovery";
    }
    return "personal_wellbeing";
  }
  if (/\b(code|typescript|javascript|python|bug|error|compiler|function|api|database|sql|react|git)\b/i.test(lower)) {
    return "software_engineering";
  }
  if (/\b(weather|temperature|forecast|rain)\b/i.test(lower)) {
    return "weather";
  }
  if (/\b(schedule|deadline|task|todo|plan|milestone|calendar|reminder)\b/i.test(lower)) {
    return "planning_and_tasks";
  }
  if (/\b(career|job|interview|resume|internship|salary)\b/i.test(lower)) {
    return "career";
  }
  return undefined;
}

export class InputUnderstandingLayer {
  /**
   * Process raw input and return a normalised string (backward compatible).
   */
  process(raw: string): string {
    return raw.trim().replace(/\s+/g, " ");
  }

  /**
   * Performs rich deterministic analysis of language, script, conversation preference,
   * user conditions, follow-up continuity, and complaint cues.
   */
  analyze(
    raw: string,
    previousPreferredLanguage?: ConversationalLanguageMode
  ): InputAnalysis {
    const normalizedText = this.process(raw);
    const devanagariMatches = normalizedText.match(DEVANAGARI_REGEX) ?? [];
    const latinWords = normalizedText
      .toLowerCase()
      .replace(/[^a-z\s]/g, " ")
      .split(/\s+/)
      .filter(Boolean);

    const script: ConversationalScript =
      devanagariMatches.length >= 2 && devanagariMatches.length >= latinWords.length
        ? "devanagari"
        : "latin";

    const explicitSwitch = detectExplicitLanguageSwitch(normalizedText);

    let hinglishHits = 0;
    for (const w of latinWords) {
      if (HINGLISH_MARKERS.has(w)) {
        hinglishHits++;
      }
    }

    let detectedLanguage: ConversationalLanguageMode = "english_latin";
    let languageConfidence = 0.85;

    if (explicitSwitch) {
      detectedLanguage = explicitSwitch;
      languageConfidence = 0.99;
    } else if (script === "devanagari") {
      detectedLanguage = "hindi_devanagari";
      languageConfidence = 0.98;
    } else if (hinglishHits >= 2 || (latinWords.length <= 4 && hinglishHits >= 1)) {
      detectedLanguage = "hinglish_latin";
      languageConfidence = Math.min(0.98, 0.75 + hinglishHits * 0.06);
    } else {
      detectedLanguage = "english_latin";
      languageConfidence = latinWords.length >= 4 ? 0.9 : 0.65;
    }

    // Conversation-level preference preservation with smooth adaptation:
    // - Explicit switch always wins.
    // - Never switch to Devanagari unless the user actually wrote in Devanagari or explicitly asked for it.
    // - If the user has an established Hinglish preference and writes a very short neutral utterance (<= 3 words),
    //   preserve Hinglish; if they write a full clear sentence in English (>= 5 words, 0 Hinglish markers), adapt to English.
    let effectiveLanguage: ConversationalLanguageMode = detectedLanguage;
    if (!explicitSwitch && previousPreferredLanguage) {
      if (script === "latin" && previousPreferredLanguage === "hinglish_latin") {
        if (hinglishHits >= 1 || latinWords.length <= 3) {
          effectiveLanguage = "hinglish_latin";
        } else {
          effectiveLanguage = "english_latin";
        }
      } else if (script === "latin" && previousPreferredLanguage === "english_latin") {
        effectiveLanguage = hinglishHits >= 2 ? "hinglish_latin" : "english_latin";
      }
    }

    const isComplaint = COMPLAINT_PATTERNS.some((pattern) => pattern.test(normalizedText));
    const isFollowUpQuestion = FOLLOWUP_PATTERNS.some((pattern) => pattern.test(normalizedText));
    const isTopicResumption = TOPIC_RESUMPTION_PATTERNS.some((pattern) => pattern.test(normalizedText));
    const extractedCondition = isTopicResumption ? undefined : extractUserCondition(normalizedText);
    const extractedTopic = inferTopicFromText(normalizedText, extractedCondition, isComplaint);

    return {
      rawText: raw,
      normalizedText,
      detectedLanguage,
      effectiveLanguage,
      script: effectiveLanguage === "hindi_devanagari" ? "devanagari" : "latin",
      languageConfidence,
      explicitLanguageSwitch: explicitSwitch,
      isComplaint,
      isFollowUpQuestion,
      isTopicResumption,
      extractedCondition,
      extractedTopic,
    };
  }
}

export const inputUnderstandingLayer = new InputUnderstandingLayer();

