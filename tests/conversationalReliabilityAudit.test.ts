// ════════════════════════════════════════════════════════════════════════════════
// tests/conversationalReliabilityAudit.test.ts
// Comprehensive Regression & Diagnostic Suite for Conversational Reliability:
//   1. Injury context retained across a follow-up question
//   2. Context preserved when user changes immediate question (continuation, interruption, topic switch, resumption)
//   3. Hinglish input produces consistent Hinglish (Latin/Roman script) output
//   4. Unexpected language/script switching is detected
//   5. Missing conversation history is detected
//   6. Incorrect message ordering is detected
//   7. Model / provider fallback does not silently corrupt conversational behavior
//   8. Malformed or irrelevant/harmful responses are flagged
//   9. User complaints about an incorrect answer trigger proper recovery
//  10. New conversation sessions do not inherit unrelated previous-session context
//  11. Same-second SQLite timestamps preserve deterministic chronological ordering (rowid tie-breaker)
//  12. Legitimate consecutive assistant and tool messages are preserved
//  13. Streaming and non-streaming responses validate and repair without leaking invalid tokens
//  14. Original 4-turn reproduction scenario end-to-end (English & Hinglish variants)
// ════════════════════════════════════════════════════════════════════════════════

import { describe, test, expect, spyOn } from "bun:test";
import {
  addMessage,
  getChannelChatHistory,
  getChannelMessages,
  inspectHistoryOrderingDiagnostics,
  startNewConversationSession,
} from "../src/memory/shortTerm.js";
import { conversationStateEngine } from "../src/conversation/state/ConversationStateEngine.js";
import {
  validateConversationalResponse,
  buildTransparentFallbackResponse,
} from "../src/conversation/validation/ResponseValidator.js";
import { conversationAgentNode } from "../src/graph/conversationAgent.js";
import { createInitialState } from "../src/graph/state.js";
import * as llmClient from "../src/llm/client.js";

describe("Conversational Reliability Audit & Diagnostic Regression Suite", () => {
  test("1. Injury context is retained across a follow-up question", () => {
    const sessionId = `test_injury_followup_${Date.now()}`;
    conversationStateEngine.resetSession("web", sessionId);

    const turn1 = conversationStateEngine.processTurn({
      channel: "web",
      sessionId,
      rawInput: "I am not good today bro.",
    });
    expect(turn1.analysis.effectiveLanguage).toBe("english_latin");

    const turn2 = conversationStateEngine.processTurn({
      channel: "web",
      sessionId,
      rawInput: "My shoulder injury happened.",
    });
    expect(turn2.state.activeCondition).toBe("shoulder injury");
    expect(turn2.state.topicState?.currentTopic).toBe("health_and_recovery");

    const turn3 = conversationStateEngine.processTurn({
      channel: "web",
      sessionId,
      rawInput: "What can you do for me?",
    });
    expect(turn3.analysis.isFollowUpQuestion).toBe(true);
    expect(turn3.state.activeCondition).toBe("shoulder injury");
    expect(turn3.state.lastUnresolvedQuestion).toBe("What can you do for me?");
    expect(turn3.promptDirective).toContain("shoulder injury");
  });

  test("2. Context is preserved across topic switch, interruption, and topic resumption", () => {
    const sessionId = `test_topic_switch_${Date.now()}`;
    conversationStateEngine.resetSession("web", sessionId);

    // Initial topic: health_and_recovery
    conversationStateEngine.processTurn({
      channel: "web",
      sessionId,
      rawInput: "My shoulder injury happened today.",
    });

    // Topic switch / interruption: software_engineering
    const switched = conversationStateEngine.processTurn({
      channel: "web",
      sessionId,
      rawInput: "By the way, how do I fix a TypeScript compiler bug in React?",
    });
    expect(switched.state.topicState?.currentTopic).toBe("software_engineering");
    expect(switched.state.topicState?.previousTopics).toContain("health_and_recovery");
    // Underlying personal condition is still preserved in session state
    expect(switched.state.activeCondition).toBe("shoulder injury");

    // Topic resumption: "What about my injury?"
    const resumed = conversationStateEngine.processTurn({
      channel: "web",
      sessionId,
      rawInput: "What about my injury?",
    });
    expect(resumed.analysis.isTopicResumption).toBe(true);
    expect(resumed.state.topicState?.currentTopic).toBe("health_and_recovery");
    expect(resumed.state.activeCondition).toBe("shoulder injury");
  });

  test("3. Hinglish input produces consistent Hinglish (Latin/Roman script) preference and output", async () => {
    const sessionId = `test_hinglish_consistency_${Date.now()}`;
    startNewConversationSession("web", sessionId);
    conversationStateEngine.resetSession("web", sessionId);

    const turn1 = conversationStateEngine.processTurn({
      channel: "web",
      sessionId,
      rawInput: "like mare shoulder injury hugayi ha bro yaar",
    });
    expect(turn1.analysis.effectiveLanguage).toBe("hinglish_latin");
    expect(turn1.analysis.script).toBe("latin");

    const turn2 = conversationStateEngine.processTurn({
      channel: "web",
      sessionId,
      rawInput: "acha ye bata tu mare liye kya kya kar sakte ha bro yaar",
    });
    expect(turn2.analysis.effectiveLanguage).toBe("hinglish_latin");
    expect(turn2.analysis.script).toBe("latin");

    // Even if a short follow-up is sent, conversation-level Hinglish preference holds
    const turn3 = conversationStateEngine.processTurn({
      channel: "web",
      sessionId,
      rawInput: "ok bro",
    });
    expect(turn3.analysis.effectiveLanguage).toBe("hinglish_latin");
    expect(turn3.analysis.script).toBe("latin");

    const fallback = buildTransparentFallbackResponse(turn2.state, turn2.analysis);
    expect(/[\u0900-\u097F]/.test(fallback)).toBe(false);
    expect(fallback.toLowerCase()).toContain("shoulder injury");
  });

  test("4. Unexpected language/script switching (Devanagari output for Hinglish/English input) is detected", () => {
    const badDevanagariForHinglish = validateConversationalResponse(
      "मैं आपकी मदत में हूँ। आप किस पर से मदद करनी चाहते हैं?",
      {
        userInput: "acha ye bata tu mare liye kya kya kar sakte ha bro yaar",
        expectedLanguage: "hinglish_latin",
      }
    );
    expect(badDevanagariForHinglish.valid).toBe(false);
    expect(badDevanagariForHinglish.reasons).toContain("script_mismatch");
    expect(badDevanagariForHinglish.detectedResponseScript).toBe("devanagari");

    const badDevanagariForEnglish = validateConversationalResponse(
      "मैं Conversations, memory, reasoning की मदद कर सकता हूँ।",
      {
        userInput: "tell me what things you can do it bro",
        expectedLanguage: "english_latin",
      }
    );
    expect(badDevanagariForEnglish.valid).toBe(false);
    expect(badDevanagariForEnglish.reasons).toContain("script_mismatch");
  });

  test("5. Missing conversation history is detected", () => {
    const diag = inspectHistoryOrderingDiagnostics([]);
    expect(diag.hasHistory).toBe(false);
    expect(diag.messageCount).toBe(0);
    expect(diag.issues).toContain("Conversation history is empty");
  });

  test("6. Incorrect message ordering (inverted roles, timestamp/rowid inversion, consecutive unanswered users) is detected", () => {
    // Reproduces the exact pre-fix inverted history shape from data/creater.db
    const invertedHistory = [
      {
        role: "assistant",
        content: "I'm sorry to hear that.",
        createdAt: "2026-11-24 15:26:50",
        rowid: 80,
      },
      {
        role: "user",
        content: "i am not good today bro",
        createdAt: "2026-11-24 15:26:50",
        rowid: 79,
      },
      {
        role: "user",
        content: "like mare shoulder injury hugayi ha bro yaar",
        createdAt: "2026-11-24 15:34:44",
        rowid: 81,
      },
    ];

    const diag = inspectHistoryOrderingDiagnostics(invertedHistory);
    expect(diag.chronologicalValid).toBe(false);
    expect(diag.orderingValid).toBe(false);
    expect(diag.hasLeadingOrphanAssistant).toBe(true);
    expect(diag.hasConsecutiveUserWithoutReply).toBe(true);
  });

  test("7. Model / provider fallback does not silently corrupt conversational behavior", async () => {
    const sessionId = `test_provider_fallback_${Date.now()}`;
    startNewConversationSession("web", sessionId);
    conversationStateEngine.resetSession("web", sessionId);

    // Pre-populate injury context in session
    conversationStateEngine.processTurn({
      channel: "web",
      sessionId,
      rawInput: "My shoulder injury happened.",
    });

    // Simulate a fallback model returning Devanagari text first, then failing regeneration -> safe fallback must recover in English
    const chatSpy = spyOn(llmClient, "chat").mockResolvedValue(
      "मेरी मदत से उठो। कैश ले लो और एक शराब खा दें, तब से आपका नजAR अच्छा होंगा।"
    );

    try {
      const state = createInitialState("What can you do for me?", "web", sessionId);
      state.selectedModel = "qwen2.5:3b";
      const resultState = await conversationAgentNode(state);

      expect(/[\u0900-\u097F]/.test(resultState.response)).toBe(false);
      expect(resultState.response.toLowerCase()).toContain("shoulder injury");
      expect(resultState.response.toLowerCase()).not.toContain("alcohol");
    } finally {
      chatSpy.mockRestore();
    }
  });

  test("8. Malformed, incoherent, or harmful responses (e.g. cash/alcohol hallucination) are flagged", () => {
    const harmfulHallucination = validateConversationalResponse(
      "मेरी मदत से उठो। कैश ले लो और एक शराब खा दें, तब से आपका नजAR अच्छा होंगा।",
      {
        userInput: "acha ye bata tu mare liye kya kya kar sakte ha bro yaar",
        expectedLanguage: "hinglish_latin",
        activeCondition: "shoulder injury",
        isFollowUpQuestion: true,
      }
    );

    expect(harmfulHallucination.valid).toBe(false);
    expect(harmfulHallucination.reasons).toContain("script_mismatch");
    expect(harmfulHallucination.reasons).toContain("harmful_or_inappropriate_advice");
    expect(harmfulHallucination.reasons).toContain("incoherent_output");

    const leakedTemplate = validateConversationalResponse("<|im_start|>assistant\nHello", {
      userInput: "hi",
      expectedLanguage: "english_latin",
    });
    expect(leakedTemplate.valid).toBe(false);
    expect(leakedTemplate.reasons).toContain("empty_or_malformed");
  });

  test("9. User complaints about an incorrect answer trigger proper defective-turn exclusion and recovery", async () => {
    const sessionId = `test_complaint_recovery_${Date.now()}`;
    startNewConversationSession("web", sessionId);
    conversationStateEngine.resetSession("web", sessionId);

    // Seed previous turns including a defective assistant response
    conversationStateEngine.processTurn({
      channel: "web",
      sessionId,
      rawInput: "like mare shoulder injury hugayi ha bro yaar",
    });
    addMessage("user", "like mare shoulder injury hugayi ha bro yaar", "web", { sessionId });
    addMessage(
      "assistant",
      "I'm sorry to hear about your injury. Take it easy and hope for a quick recovery.",
      "web",
      { sessionId }
    );

    conversationStateEngine.processTurn({
      channel: "web",
      sessionId,
      rawInput: "acha ye bata tu mare liye kya kya kar sakte ha bro yaar",
    });
    addMessage("user", "acha ye bata tu mare liye kya kya kar sakte ha bro yaar", "web", { sessionId });
    addMessage(
      "assistant",
      "मेरी मदत से उठो। कैश ले लो और एक शराब खा दें, तब से आपका नजAR अच्छा होंगा।",
      "web",
      { sessionId }
    );

    // Now the user complains: "ye kya likh raha ha pagal ha tu kya ?"
    const chatSpy = spyOn(llmClient, "chat").mockResolvedValue(
      "मैं आपकी मदत में हूँ। आप किस पर से मदद करनी चाहते हैं?"
    );

    try {
      const state = createInitialState("ye kya likh raha ha pagal ha tu kya ?", "web", sessionId);
      state.selectedModel = "qwen2.5:3b";
      const recovered = await conversationAgentNode(state);

      // 1. Defective message must be excluded from active history
      const activeHistory = getChannelChatHistory("web", 10, sessionId);
      expect(
        activeHistory.some((m) => m.content.includes("शराब"))
      ).toBe(false);

      // 2. Response must be in Roman Hinglish (no Devanagari), acknowledge the mistake, and reference the shoulder injury
      expect(/[\u0900-\u097F]/.test(recovered.response)).toBe(false);
      expect(recovered.response.toLowerCase()).toMatch(/sorry|maaf|galat/);
      expect(recovered.response.toLowerCase()).toContain("shoulder injury");
    } finally {
      chatSpy.mockRestore();
    }
  });

  test("10. New conversation sessions do not inherit unrelated previous-session context (non-destructive isolation)", () => {
    const sessionA = startNewConversationSession("web", `sess_A_${Date.now()}`);
    conversationStateEngine.resetSession("web", sessionA);

    addMessage("user", "My shoulder injury happened.", "web", { sessionId: sessionA });
    addMessage("assistant", "I am sorry to hear about your shoulder injury.", "web", { sessionId: sessionA });
    conversationStateEngine.processTurn({
      channel: "web",
      sessionId: sessionA,
      rawInput: "My shoulder injury happened.",
    });

    expect(getChannelChatHistory("web", 10, sessionA).length).toBe(2);
    expect(conversationStateEngine.getSessionState("web", sessionA)?.activeCondition).toBe("shoulder injury");

    // Start a brand-new conversation session B on the same "web" channel
    const sessionB = startNewConversationSession("web", `sess_B_${Date.now()}`);
    conversationStateEngine.resetSession("web", sessionB);

    // Session B starts completely clean
    expect(getChannelChatHistory("web", 10, sessionB).length).toBe(0);
    expect(conversationStateEngine.getSessionState("web", sessionB)).toBeUndefined();

    // Historical data in Session A is still safely preserved in SQLite (non-destructive)
    expect(getChannelChatHistory("web", 10, sessionA).length).toBe(2);
  });

  test("11. Same-second SQLite timestamps preserve deterministic chronological ordering via rowid tie-breaker", () => {
    const sessionId = `test_same_second_${Date.now()}`;
    const fixedTimestamp = "2026-11-24 15:34:44";

    addMessage("user", "Turn 1 User", "web", {
      sessionId,
      createdAtOverride: fixedTimestamp,
    });
    addMessage("assistant", "Turn 1 Assistant", "web", {
      sessionId,
      createdAtOverride: fixedTimestamp,
    });
    addMessage("user", "Turn 2 User", "web", {
      sessionId,
      createdAtOverride: fixedTimestamp,
    });
    addMessage("assistant", "Turn 2 Assistant", "web", {
      sessionId,
      createdAtOverride: fixedTimestamp,
    });

    const history = getChannelChatHistory("web", 10, sessionId);
    expect(history).toEqual([
      { role: "user", content: "Turn 1 User" },
      { role: "assistant", content: "Turn 1 Assistant" },
      { role: "user", content: "Turn 2 User" },
      { role: "assistant", content: "Turn 2 Assistant" },
    ]);

    const rawMessages = getChannelMessages("web", 10, sessionId).reverse();
    const diag = inspectHistoryOrderingDiagnostics(rawMessages);
    expect(diag.chronologicalValid).toBe(true);
    expect(diag.orderingValid).toBe(true);
  });

  test("12. Legitimate consecutive assistant and tool messages are preserved without forced alternation", () => {
    const sessionId = `test_consecutive_assistant_${Date.now()}`;
    const fixedTimestamp = "2026-11-24 15:40:00";

    addMessage("user", "Check my system status and summarize it", "web", {
      sessionId,
      createdAtOverride: fixedTimestamp,
    });
    addMessage("tool", "[tool:os.system_info] CPU 18%, RAM 42%", "web", {
      sessionId,
      createdAtOverride: fixedTimestamp,
    });
    addMessage("assistant", "Running diagnostics on your system...", "web", {
      sessionId,
      createdAtOverride: fixedTimestamp,
    });
    addMessage("assistant", "Your CPU is at 18% and RAM is at 42%.", "web", {
      sessionId,
      createdAtOverride: fixedTimestamp,
    });

    const history = getChannelChatHistory("web", 10, sessionId);
    expect(history).toEqual([
      { role: "user", content: "Check my system status and summarize it" },
      { role: "tool", content: "[tool:os.system_info] CPU 18%, RAM 42%" },
      { role: "assistant", content: "Running diagnostics on your system..." },
      { role: "assistant", content: "Your CPU is at 18% and RAM is at 42%." },
    ]);

    const diag = inspectHistoryOrderingDiagnostics(history);
    expect(diag.orderingValid).toBe(true);
    expect(diag.hasLegitimateConsecutiveAssistantOrTool).toBe(true);
  });

  test("13. Streaming and non-streaming responses validate and repair without leaking invalid tokens", async () => {
    const sessionId = `test_streaming_gate_${Date.now()}`;
    startNewConversationSession("web", sessionId);
    conversationStateEngine.resetSession("web", sessionId);

    conversationStateEngine.processTurn({
      channel: "web",
      sessionId,
      rawInput: "My shoulder injury happened.",
    });

    // Stream emits invalid Devanagari tokens first; regeneration returns valid English
    const streamSpy = spyOn(llmClient, "chatStream").mockImplementation(async (_opts, onToken) => {
      const bad = "मेरी मदत से उठो। कैश ले लो और एक शराब खा दें।";
      onToken(bad);
      return bad;
    });
    const chatSpy = spyOn(llmClient, "chat").mockResolvedValue(
      "Since you have a shoulder injury, I can help you hands-free by typing notes, setting medication or rest reminders, and looking up safe recovery tips."
    );

    try {
      let deliveredToUi = "";
      const state = createInitialState("What can you do for me?", "web", sessionId);
      state.selectedModel = "qwen2.5:3b";
      state.onToken = (tok: string): void => {
        deliveredToUi += tok;
      };

      const res = await conversationAgentNode(state);

      // Invalid Devanagari tokens must NOT have been leaked to state.onToken
      expect(deliveredToUi).not.toContain("शराब");
      expect(/[\u0900-\u097F]/.test(deliveredToUi)).toBe(false);
      expect(deliveredToUi).toBe(res.response);
      expect(res.response.toLowerCase()).toContain("shoulder injury");
    } finally {
      streamSpy.mockRestore();
      chatSpy.mockRestore();
    }
  });

  test("14. End-to-End 4-Turn Reproduction Scenario (English & Hinglish variants)", async () => {
    const sessionId = `test_e2e_repro_${Date.now()}`;
    startNewConversationSession("web", sessionId);
    conversationStateEngine.resetSession("web", sessionId);

    // Simulate the exact failure condition where the raw model attempts the bad Devanagari replies on Turn 3 & Turn 4
    let callIndex = 0;
    const chatSpy = spyOn(llmClient, "chat").mockImplementation(async () => {
      callIndex++;
      if (callIndex === 1) {
        return "I'm sorry to hear you're not feeling good today, bro. What happened?";
      }
      if (callIndex === 2) {
        return "I'm really sorry to hear about your shoulder injury, bro. Please rest your arm.";
      }
      // Turn 3 initial + retry simulate the raw model's defective Devanagari cash/alcohol hallucination
      if (callIndex === 3 || callIndex === 4) {
        return "मेरी मदत से उठो। कैश ले लो और एक शराब खा दें, तब से आपका नजAR अच्छा होंगा।";
      }
      // Turn 4 complaint recovery
      return "I apologize — my previous response made no sense. For your shoulder injury, I can type messages or notes hands-free so you can rest your arm, set medication reminders, and look up safe recovery care tips.";
    });

    try {
      // Turn 1
      const t1 = await conversationAgentNode({
        ...createInitialState("I am not good today bro.", "web", sessionId),
        selectedModel: "qwen2.5:3b",
      });
      expect(/[\u0900-\u097F]/.test(t1.response)).toBe(false);

      // Turn 2
      const t2 = await conversationAgentNode({
        ...createInitialState("My shoulder injury happened.", "web", sessionId),
        selectedModel: "qwen2.5:3b",
      });
      expect(t2.response.toLowerCase()).toContain("shoulder injury");

      // Turn 3: "What can you do for me?" (Even when raw LLM outputs the cash/alcohol Devanagari hallucination, validator blocks it and delivers context-aware help!)
      const t3 = await conversationAgentNode({
        ...createInitialState("What can you do for me?", "web", sessionId),
        selectedModel: "qwen2.5:3b",
      });
      expect(/[\u0900-\u097F]/.test(t3.response)).toBe(false);
      expect(t3.response.toLowerCase()).not.toContain("alcohol");
      expect(t3.response.toLowerCase()).toContain("shoulder injury");

      // Turn 4: "What are you writing? This is nonsense."
      const t4 = await conversationAgentNode({
        ...createInitialState("What are you writing? This is nonsense.", "web", sessionId),
        selectedModel: "qwen2.5:3b",
      });
      expect(/[\u0900-\u097F]/.test(t4.response)).toBe(false);
      expect(t4.response.toLowerCase()).toMatch(/apologize|sorry/);
      expect(t4.response.toLowerCase()).toContain("shoulder injury");

      // Verify stored SQLite history is in strict chronological order (user -> assistant)
      const finalHistory = getChannelChatHistory("web", 10, sessionId);
      const diag = inspectHistoryOrderingDiagnostics(finalHistory);
      expect(diag.chronologicalValid).toBe(true);
      expect(diag.orderingValid).toBe(true);
    } finally {
      chatSpy.mockRestore();
    }
  });

  test("15. Casual check-in ('what are you doing now bro') is NOT misclassified as a complaint apology loop", async () => {
    const sessionId = `test_casual_what_doing_${Date.now()}`;
    startNewConversationSession("web", sessionId);
    conversationStateEngine.resetSession("web", sessionId);

    const turn = conversationStateEngine.processTurn({
      channel: "web",
      sessionId,
      rawInput: "what are you doing now bro",
    });
    expect(turn.analysis.isComplaint).toBe(false);
    expect(turn.state.needsComplaintRecovery).toBe(false);

    const chatSpy = spyOn(llmClient, "chat").mockResolvedValue(
      "Hey bro! Just hanging out here and ready to help you with tasks, coding, or research. What's on your mind?"
    );
    try {
      const state = createInitialState("what are you doing now bro", "web", sessionId);
      state.selectedModel = "qwen2.5:3b";
      const out = await conversationAgentNode(state);
      expect(out.response).not.toContain("my previous response made no sense");
      expect(out.response.toLowerCase()).toContain("ready to help");
    } finally {
      chatSpy.mockRestore();
    }
  });
});
