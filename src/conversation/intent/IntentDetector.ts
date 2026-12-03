// packages/convo/src/intent/IntentDetector.ts

import type { Intent, InputAnalysis } from "../types.js";
import { inputUnderstandingLayer } from "../input/InputUnderstandingLayer.js";

/**
 * Deterministic conversational intent detector.
 * Identifies greetings, health/emotional distress, follow-up help questions,
 * complaint/repair turns, topic switches, and standard conversational queries.
 */
export class IntentDetector {
  detect(text: string, precomputedAnalysis?: InputAnalysis): Intent {
    const analysis = precomputedAnalysis ?? inputUnderstandingLayer.analyze(text);
    const lowered = analysis.normalizedText.toLowerCase();

    if (analysis.isComplaint) {
      return {
        name: "complaint_recovery",
        confidence: 0.96,
        entities: {
          language: analysis.effectiveLanguage,
          script: analysis.script,
          isComplaint: true,
        },
      };
    }

    if (analysis.isTopicResumption) {
      return {
        name: "topic_resumption",
        confidence: 0.92,
        entities: {
          language: analysis.effectiveLanguage,
          script: analysis.script,
          isTopicResumption: true,
        },
      };
    }

    if (analysis.extractedCondition) {
      return {
        name: "health_or_distress",
        confidence: 0.94,
        entities: {
          condition: analysis.extractedCondition,
          topic: analysis.extractedTopic ?? "health_and_recovery",
          language: analysis.effectiveLanguage,
          script: analysis.script,
        },
      };
    }

    if (analysis.isFollowUpQuestion) {
      return {
        name: "capability_followup",
        confidence: 0.93,
        entities: {
          isFollowUp: true,
          language: analysis.effectiveLanguage,
          script: analysis.script,
        },
      };
    }

    if (/^(hi|hello|hey|namaste|yo)\b/i.test(lowered)) {
      return {
        name: "greeting",
        confidence: 0.99,
        entities: { language: analysis.effectiveLanguage, script: analysis.script },
      };
    }

    if (/\b(search|find)\b/.test(lowered)) {
      return {
        name: "search",
        confidence: 0.95,
        entities: { language: analysis.effectiveLanguage, script: analysis.script },
      };
    }

    if (/\bweather\b/.test(lowered)) {
      return {
        name: "weather",
        confidence: 0.9,
        entities: { language: analysis.effectiveLanguage, script: analysis.script },
      };
    }

    if (analysis.extractedTopic === "software_engineering") {
      return {
        name: "technical",
        confidence: 0.88,
        entities: {
          topic: "software_engineering",
          language: analysis.effectiveLanguage,
          script: analysis.script,
        },
      };
    }

    if (analysis.extractedTopic === "planning_and_tasks") {
      return {
        name: "planning",
        confidence: 0.88,
        entities: {
          topic: "planning_and_tasks",
          language: analysis.effectiveLanguage,
          script: analysis.script,
        },
      };
    }

    return {
      name: "fallback",
      confidence: 0.7,
      entities: {
        topic: analysis.extractedTopic,
        language: analysis.effectiveLanguage,
        script: analysis.script,
      },
    };
  }
}

export const conversationalIntentDetector = new IntentDetector();

