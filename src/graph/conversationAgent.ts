// ════════════════════════════════════════════════════════════════════════════════
// src/graph/conversationAgent.ts — Dedicated conversational agent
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
  inspectHistoryOrderingDiagnostics,
  markLastAssistantMessageDefective,
} from "@memory/shortTerm.js";
import { conversationStateEngine } from "../conversation/state/ConversationStateEngine.js";
import { getTaskContext } from "../conversation/taskContextStore.js";
import {
  validateConversationalResponse,
  buildRegenerationFeedback,
  buildTransparentFallbackResponse,
  type ResponseValidationContext,
} from "../conversation/validation/ResponseValidator.js";
import { createLogger } from "@utils/logger.js";
import { buildEvolutionRulesPromptBlock } from "../orchestration/agentTelemetry.js";
import { compressConversationContext } from "@llm/cascadeAndFactGuard.js";

const log = createLogger("graph/conversationAgent");

function trimHistoryContent(content: string): string {
  return content.length > 500 ? `${content.slice(0, 500)}...` : content;
}

/**
 * Sanitizes history for prompt construction:
 * - Preserves legitimate consecutive assistant or tool messages.
 * - Filters out any legacy unvalidated assistant response that violates script/harmful checks
 *   so old corrupted DB entries cannot poison the model's few-shot context.
 */
function sanitizeHistoryForPrompt(
  rawHistory: Array<{ role: string; content: string }>,
  expectedLanguage: ResponseValidationContext["expectedLanguage"]
): ChatMessage[] {
  const sanitized: ChatMessage[] = [];
  for (const item of rawHistory) {
    const normalizedRole: ChatMessage["role"] =
      item.role === "user" || item.role === "system" ? item.role : "assistant";
    if (normalizedRole === "assistant") {
      const check = validateConversationalResponse(item.content, {
        userInput: "",
        expectedLanguage,
      });
      if (
        check.reasons.includes("script_mismatch") ||
        check.reasons.includes("harmful_or_inappropriate_advice") ||
        check.reasons.includes("incoherent_output")
      ) {
        continue;
      }
    }
    if (normalizedRole === "assistant" && /^Completed all \d+ action\(s\)/i.test(item.content.trim())) {
      // Remove the paired user command right before this completed automated tool turn
      // so small conversational models do not replay already-executed file/tool tasks.
      if (sanitized.length > 0 && sanitized[sanitized.length - 1]?.role === "user") {
        sanitized.pop();
      }
      continue;
    }
    sanitized.push({
      role: normalizedRole,
      content: trimHistoryContent(item.content),
    });
  }
  return sanitized;
}

export async function conversationAgentNode(state: GraphState): Promise<GraphState> {
  const sessionId = state.sessionId || getActiveSessionId(state.channel);
  log.info("[CONVERSATION_AGENT_START]", { channel: state.channel, sessionId });

  // 1. Update session-isolated ConversationStateEngine & analyze input
  const turnInfo = conversationStateEngine.processTurn({
    channel: state.channel,
    sessionId,
    rawInput: state.currentInput,
  });

  // 2. If user is complaining about the previous answer, mark the last assistant message defective
  // BEFORE retrieving chat history so it is excluded from the prompt context.
  let hadPriorAssistantTurn = false;
  if (turnInfo.analysis.isComplaint) {
    const defectiveMsg = markLastAssistantMessageDefective(state.channel, sessionId);
    if (defectiveMsg) {
      hadPriorAssistantTurn = true;
      conversationStateEngine.recordDefectiveResponse({
        channel: state.channel,
        sessionId,
        defectiveText: defectiveMsg.content,
      });
    }
  }

  // 3. Retrieve chronological session-scoped history (up to 8 messages = 4 turns)
  const rawHistory = getChannelChatHistory(state.channel, 8, sessionId);
  if (!hadPriorAssistantTurn) {
    hadPriorAssistantTurn = rawHistory.some((m) => m.role === "assistant");
  }
  const effectiveNeedsComplaintRecovery = Boolean(
    turnInfo.state.needsComplaintRecovery && hadPriorAssistantTurn
  );
  if (turnInfo.state.needsComplaintRecovery && !hadPriorAssistantTurn) {
    turnInfo.state.needsComplaintRecovery = false;
  }
  const orderingDiag = inspectHistoryOrderingDiagnostics(rawHistory);

  // Privacy-conscious structured diagnostics (no raw personal health text logged)
  log.info("[CONVERSATION_DIAGNOSTICS]", {
    channel: state.channel,
    sessionId,
    historyCount: rawHistory.length,
    chronologicalValid: orderingDiag.chronologicalValid,
    orderingValid: orderingDiag.orderingValid,
    detectedLanguage: turnInfo.analysis.detectedLanguage,
    effectiveLanguage: turnInfo.analysis.effectiveLanguage,
    script: turnInfo.analysis.script,
    intent: turnInfo.intent.name,
    activeTopic: turnInfo.state.topicState?.currentTopic || "none",
    hasActiveCondition: Boolean(turnInfo.state.activeCondition),
    isFollowUp: turnInfo.analysis.isFollowUpQuestion,
    isComplaint: turnInfo.analysis.isComplaint,
  });

  const historyMessages = sanitizeHistoryForPrompt(
    rawHistory,
    turnInfo.analysis.effectiveLanguage
  );

  const conversationalPrompt =
    OPTIMIZED_SYSTEM_PROMPT +
    "\n\nYou are having a friendly, natural conversation with the user. Always respond directly to the user's LATEST message concisely (under 90 words unless asked for more). If the user sends a casual remark, check-in, 'just testing', 'nothing', or '???', reply briefly and naturally — NEVER repeat or replay completed file/tool instructions from earlier turns. Maintain your true identity as Creater AI created by Rachit Khandelwal.";

  const voiceDirective =
    state.channel === "voice"
      ? "VOICE MODE ACTIVE: Reply naturally like a real person talking out loud (1-3 short, crisp sentences; NO markdown, NO bullet lists, NO emojis, NO code blocks unless explicitly asked)."
      : "";

  const evolutionRulesBlock = buildEvolutionRulesPromptBlock(12);

  const taskCtx = getTaskContext(state.channel, sessionId) ?? getTaskContext(state.channel);
  let activeSessionContextBlock = "";
  if (taskCtx?.recentOptions && taskCtx.recentOptions.length > 0) {
    const optsList = taskCtx.recentOptions
      .map((o) => `${o.index}. ${o.title} (${o.url})${o.snippet ? ` — ${o.snippet.slice(0, 90)}` : ""}`)
      .join("\n");
    activeSessionContextBlock =
      `ACTIVE SESSION CONTEXT (from previous search "${taskCtx.lastSearchQuery ?? ""}"):\n${optsList}\n` +
      `GROUNDING RULE: If the user refers to an option, link, or follow-up from the list above, answer strictly using these exact items. NEVER pretend you don't know the options and NEVER invent or hallucinate details not present in the context.`;
  } else if (taskCtx?.activeTarget?.title || taskCtx?.activeTarget?.url) {
    activeSessionContextBlock =
      `ACTIVE SESSION TARGET: ${taskCtx.activeTarget.title ?? ""} ${taskCtx.activeTarget.url ?? taskCtx.activeTarget.filePath ?? ""}\n` +
      `GROUNDING RULE: Keep follow-ups grounded in this active target and conversation history. Never hallucinate facts.`;
  }

  const systemContent = [
    conversationalPrompt,
    voiceDirective,
    activeSessionContextBlock,
    evolutionRulesBlock,
    turnInfo.promptDirective,
    state.contextBlock,
  ]
    .filter(Boolean)
    .join("\n\n");

  const rawMessages: ChatMessage[] = [
    { role: "system", content: systemContent },
    ...historyMessages,
    { role: "user", content: state.currentInput },
  ];
  const { messages } = compressConversationContext(rawMessages, { maxTotalChars: 4500, keepRecent: 6 });

  const numPredict = getNumPredict("conversation");
  const ctxOptions = {
    ...GenerationPresets.conversational,
    num_predict: numPredict,
    num_ctx: DEFAULT_NUM_CTX,
  };

  const validationCtx: ResponseValidationContext = {
    userInput: state.currentInput,
    expectedLanguage: turnInfo.analysis.effectiveLanguage,
    activeCondition: turnInfo.state.activeCondition,
    activeTopic: turnInfo.state.topicState?.currentTopic,
    lastUnresolvedQuestion: turnInfo.state.lastUnresolvedQuestion,
    needsComplaintRecovery: effectiveNeedsComplaintRecovery,
    isFollowUpQuestion: turnInfo.analysis.isFollowUpQuestion,
  };

  let candidateResponse = "";
  try {
    if (state.onToken) {
      // Buffer streamed tokens until validation passes so invalid/script-mismatched tokens are never leaked to the UI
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
  } catch (error: unknown) {
    log.error("[CONVERSATION_AGENT_ERROR]", error);
    throw error;
  }

  // 4. Validate response for language/script consistency, safety, relevance, and complaint recovery
  let validation = validateConversationalResponse(candidateResponse, validationCtx);
  let finalResponse = candidateResponse;

  if (!validation.valid) {
    log.warn("[CONVERSATION_VALIDATION_FAILED] Attempting corrective regeneration", {
      channel: state.channel,
      sessionId,
      reasons: validation.reasons,
      detectedScript: validation.detectedResponseScript,
      expectedLanguage: validationCtx.expectedLanguage,
    });

    const feedback = buildRegenerationFeedback(validation, validationCtx);
    const retryMessages: ChatMessage[] = [
      { role: "system", content: `${systemContent}\n\n${feedback}` },
      ...historyMessages,
      { role: "user", content: state.currentInput },
    ];

    try {
      const regenerated = await chat({
        model: state.selectedModel,
        messages: retryMessages,
        options: {
          ...ctxOptions,
          temperature: 0.2,
          top_p: 0.75,
        },
      });
      const retryValidation = validateConversationalResponse(regenerated, validationCtx);
      if (retryValidation.valid) {
        finalResponse = regenerated;
        validation = retryValidation;
      } else {
        log.warn("[CONVERSATION_REGENERATION_INVALID] Using transparent context-aware fallback", {
          channel: state.channel,
          sessionId,
          retryReasons: retryValidation.reasons,
        });
        finalResponse = buildTransparentFallbackResponse(turnInfo.state, turnInfo.analysis);
      }
    } catch (regenErr) {
      log.warn("[CONVERSATION_REGENERATION_ERROR] Using transparent context-aware fallback", {
        channel: state.channel,
        sessionId,
        error: regenErr instanceof Error ? regenErr.message : String(regenErr),
      });
      finalResponse = buildTransparentFallbackResponse(turnInfo.state, turnInfo.analysis);
    }
  }

  // 5. Deliver validated response to stream callback
  state.onToken?.(finalResponse);

  // 6. Record validated response in ConversationStateEngine & short-term memory
  conversationStateEngine.recordAssistantResponse({
    channel: state.channel,
    sessionId,
    response: finalResponse,
    wasRepair: Boolean(turnInfo.state.needsComplaintRecovery),
  });

  addMessage("user", state.currentInput, state.channel, {
    emotion: state.mood,
    intent: turnInfo.intent.name || "conversation",
    sessionId,
  });
  addMessage("assistant", finalResponse, state.channel, {
    intent: turnInfo.intent.name || "conversation",
    sessionId,
  });

  // Normal conversation completes cleanly — NEVER hand off to executionAgent
  state.targetAgent = "";
  log.info("[CONVERSATION_AGENT_RETURN]", {
    channel: state.channel,
    sessionId,
    validated: validation.valid,
  });
  return { ...state, response: finalResponse, currentStep: "done" };
}

