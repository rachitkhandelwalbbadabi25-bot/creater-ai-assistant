// ════════════════════════════════════════════════════════════════════════════════
// src/graph/emotionAgent.ts — Handles emotional support, chitchat, mood-aware responses
// ════════════════════════════════════════════════════════════════════════════════

import type { GraphState } from "./state.js";
import { chat, chatStream, type ChatMessage } from "@llm/client.js";
import { OPTIMIZED_SYSTEM_PROMPT } from "@llm/prompts.js";
import { GenerationPresets } from "@config/models.js";
import { DEFAULT_NUM_CTX } from "@llm/constants.js";
import { getNumPredict } from "@llm/tokenBudget.js";
import {
  addMessage,
  getActiveSessionId,
  getChannelChatHistory,
  markLastAssistantMessageDefective,
} from "@memory/shortTerm.js";
import { buildEmotionProfile } from "@emotion/personalMap.js";
import { conversationStateEngine } from "../conversation/state/ConversationStateEngine.js";
import {
  validateConversationalResponse,
  buildRegenerationFeedback,
  buildTransparentFallbackResponse,
  type ResponseValidationContext,
} from "../conversation/validation/ResponseValidator.js";
import { createLogger } from "@utils/logger.js";

const log = createLogger("graph/emotionAgent");

const EMOTION_SYSTEM_ADDENDUM =
  "Emotional support mode: validate the user's feeling warmly first, then give 2-3 clear, practical, easy-to-follow suggestions. Keep all main sentences in clear, grammatical English (for Hinglish messages you may start with 'Bro,' or 'Yaar,' for warmth, but do NOT attempt full Roman-Hindi sentences and NEVER output Devanagari script). Keep replies concise, complete, and supportive.";

function trimHistoryContent(content: string): string {
  return content.length > 300 ? `${content.slice(0, 300)}...` : content;
}

function getHistoryLimit(tier: GraphState["emotionContextTier"]): number {
  if (tier === "analysis") return 8;
  if (tier === "deep") return 6;
  return 6;
}

function buildMinimalEmotionContext(state: GraphState): string {
  const parts = [`Current mood: ${state.mood}`];
  if (state.energy) parts.push(`energy: ${state.energy}`);
  if (state.emotionConfidence > 0) parts.push(`confidence: ${(state.emotionConfidence * 100).toFixed(0)}%`);
  return parts.join(" | ");
}

export function buildEmotionMessages(state: GraphState, promptDirective = ""): ChatMessage[] {
  const sessionId = state.sessionId || getActiveSessionId(state.channel);
  const tier = state.emotionContextTier ?? "simple";
  const emotionProfile = tier === "analysis" ? buildEmotionProfile() : "";
  const history = getChannelChatHistory(state.channel, getHistoryLimit(tier), sessionId);
  const contextParts = [
    OPTIMIZED_SYSTEM_PROMPT,
    EMOTION_SYSTEM_ADDENDUM,
    promptDirective,
    buildMinimalEmotionContext(state),
    tier !== "simple" ? state.contextBlock : "",
    emotionProfile,
  ].filter(Boolean);

  return [
    {
      role: "system",
      content: contextParts.join("\n\n"),
    },
    ...history.map((m) => ({
      role: (m.role === "user" || m.role === "system" ? m.role : "assistant") as ChatMessage["role"],
      content: trimHistoryContent(m.content),
    })),
    { role: "user", content: state.currentInput },
  ];
}

export async function emotionAgentNode(state: GraphState): Promise<GraphState> {
  const sessionId = state.sessionId || getActiveSessionId(state.channel);
  log.info(`EmotionAgent: mood=${state.mood}, energy=${state.energy}`, {
    channel: state.channel,
    sessionId,
  });

  const turnInfo = conversationStateEngine.processTurn({
    channel: state.channel,
    sessionId,
    rawInput: state.currentInput,
  });

  if (turnInfo.analysis.isComplaint) {
    const defective = markLastAssistantMessageDefective(state.channel, sessionId);
    if (defective) {
      conversationStateEngine.recordDefectiveResponse({
        channel: state.channel,
        sessionId,
        defectiveText: defective.content,
      });
    }
  }

  const messages = buildEmotionMessages(state, turnInfo.promptDirective);
  const ctxOptions = {
    ...GenerationPresets.conversational,
    temperature: 0.35,
    top_p: 0.85,
    num_ctx: DEFAULT_NUM_CTX,
    num_predict: getNumPredict(state.intent),
  };

  let candidateResponse = "";
  if (state.onToken) {
    candidateResponse = await chatStream(
      {
        model: state.selectedModel,
        messages,
        options: ctxOptions,
      },
      () => {
        /* buffered for validation gate */
      }
    );
  } else {
    candidateResponse = await chat({
      model: state.selectedModel,
      messages,
      options: ctxOptions,
    });
  }

  const validationCtx: ResponseValidationContext = {
    userInput: state.currentInput,
    expectedLanguage: turnInfo.analysis.effectiveLanguage,
    activeCondition: turnInfo.state.activeCondition,
    activeTopic: turnInfo.state.topicState?.currentTopic,
    lastUnresolvedQuestion: turnInfo.state.lastUnresolvedQuestion,
    needsComplaintRecovery: turnInfo.state.needsComplaintRecovery,
    isFollowUpQuestion: turnInfo.analysis.isFollowUpQuestion,
  };

  let finalResponse = candidateResponse;
  const validation = validateConversationalResponse(candidateResponse, validationCtx);

  if (!validation.valid) {
    const feedback = buildRegenerationFeedback(validation, validationCtx);
    const retryMessages: ChatMessage[] = [
      { role: "system", content: `${messages[0]!.content}\n\n${feedback}` },
      ...messages.slice(1),
    ];
    try {
      const regenerated = await chat({
        model: state.selectedModel,
        messages: retryMessages,
        options: { ...ctxOptions, temperature: 0.2, top_p: 0.75 },
      });
      const retryCheck = validateConversationalResponse(regenerated, validationCtx);
      finalResponse = retryCheck.valid
        ? regenerated
        : buildTransparentFallbackResponse(turnInfo.state, turnInfo.analysis);
    } catch {
      finalResponse = buildTransparentFallbackResponse(turnInfo.state, turnInfo.analysis);
    }
  }

  state.onToken?.(finalResponse);

  conversationStateEngine.recordAssistantResponse({
    channel: state.channel,
    sessionId,
    response: finalResponse,
    wasRepair: Boolean(turnInfo.state.needsComplaintRecovery),
  });

  addMessage("user", state.currentInput, state.channel, {
    emotion: state.mood,
    intent: state.intent,
    sessionId,
  });
  addMessage("assistant", finalResponse, state.channel, {
    intent: state.intent,
    sessionId,
  });

  return { ...state, response: finalResponse, currentStep: "done" };
}

