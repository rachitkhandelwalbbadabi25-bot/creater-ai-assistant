// packages/convo/src/state/ConversationStateEngine.ts

import {
  UserMessage,
  Intent,
  ConversationState,
  TopicState,
  GoalState,
  ThreadState,
  InteractionMode,
  ReasoningDepth,
  InputAnalysis,
  ConversationalLanguageMode,
} from "../types.js";
import { inputUnderstandingLayer } from "../input/InputUnderstandingLayer.js";
import { conversationalIntentDetector } from "../intent/IntentDetector.js";

/** Simple deterministic UUID v4 replacement – sufficient for Phase 1 */
function genId(): string {
  return Math.random().toString(36).substring(2, 15) + Date.now().toString(36);
}

export interface TurnProcessingResult {
  state: ConversationState;
  analysis: InputAnalysis;
  intent: Intent;
  promptDirective: string;
}

/**
 * ConversationStateEngine – Live Runtime & Session-Isolated State Engine.
 *
 * Provides a deterministic in‑memory store plus rich helpers for:
 *   • Session-isolated state (keyed by channel + sessionId)
 *   • Topic tracking, transitions, interruption & resumption
 *   • Active user condition / context retention across follow-ups
 *   • Unresolved question tracking & complaint recovery state
 *   • Conversation-level language & script preference tracking
 *   • Interaction‑mode inference & reasoning‑depth adaptation
 */
export class ConversationStateEngine {
  /** In‑memory map userId/sessionKey → ConversationState */
  private readonly store = new Map<string, ConversationState>();

  /** Build a deterministic session key isolating channels and conversation sessions */
  public getSessionKey(channel = "tui", sessionId = "default"): string {
    return `${channel}::${sessionId}`;
  }

  /** Initialise a brand‑new state for a user / session */
  initState(userId: string, msg: UserMessage, sessionId = "default"): ConversationState {
    const baseState: ConversationState = {
      turnId: genId(),
      userId,
      sessionId,
      lastMessage: msg,
      preferredLanguage: undefined,
      preferredScript: undefined,
      activeCondition: undefined,
      userContextNotes: [],
      lastUnresolvedQuestion: undefined,
      lastAssistantResponse: undefined,
      lastDefectiveResponse: undefined,
      needsComplaintRecovery: false,
      // default tracking structures
      topicState: {
        currentTopic: "",
        previousTopics: [],
        transitions: {},
      },
      interactionMode: "casual",
      reasoningDepth: "lightweight",
      goalState: {
        unresolvedGoals: [],
        completedGoals: [],
      },
      threadState: {
        id: genId(),
        topic: "",
        isActive: true,
        messages: [],
      },
      recentIntents: [],
      recentEntities: [],
    };
    this.store.set(userId, baseState);
    return baseState;
  }

  /** Retrieve existing state */
  getState(userId: string): ConversationState | undefined {
    return this.store.get(userId);
  }

  /** Retrieve state by channel and sessionId */
  getSessionState(channel = "tui", sessionId = "default"): ConversationState | undefined {
    return this.store.get(this.getSessionKey(channel, sessionId));
  }

  /** Clear/reset a specific session state without touching other sessions */
  resetSession(channel = "tui", sessionId = "default"): void {
    this.store.delete(this.getSessionKey(channel, sessionId));
  }

  /** Update the stored state with a new intent and derive higher‑level signals */
  updateIntent(state: ConversationState, intent: Intent): ConversationState {
    // ----- Update intent & turn -----
    const updated: ConversationState = {
      ...state,
      intent,
      turnId: genId(),
    };

    // ----- Recent intents sliding window (max 5) -----
    const recent = (updated.recentIntents ?? []).slice(-4);
    recent.push(intent);
    updated.recentIntents = recent;

    // ----- Recent entities sliding window (max 8) -----
    const entityValues = Object.values(intent.entities ?? {})
      .filter((v): v is string => typeof v === "string" && v.length > 0);
    if (entityValues.length > 0) {
      const mergedEntities = [...(updated.recentEntities ?? []), ...entityValues];
      updated.recentEntities = [...new Set(mergedEntities)].slice(-8);
    }

    // ----- Interaction mode inference -----
    updated.interactionMode = this.inferMode(intent);

    // ----- Reasoning depth adaptation -----
    updated.reasoningDepth = this.adaptReasoningDepth(updated);

    // ----- Store back -----
    this.store.set(state.userId, updated);
    return updated;
  }

  /** Infer an InteractionMode from a detected intent */
  private inferMode(intent: Intent): InteractionMode {
    const name = intent.name.toLowerCase();
    if (name.includes("greet") || name.includes("smalltalk")) return "casual";
    if (name.includes("tech") || name.includes("code") || name.includes("api")) return "technical";
    if (name.includes("brainstorm")) return "brainstorming";
    if (name.includes("feel") || name.includes("emotion") || name.includes("health") || name.includes("distress")) {
      return "emotional";
    }
    if (name.includes("plan")) return "planning";
    if (name.includes("execute") || name.includes("run")) return "execution";
    return "casual"; // fallback
  }

  /** Adjust reasoning depth based on context cues */
  private adaptReasoningDepth(state: ConversationState): ReasoningDepth {
    const msgLength = state.lastMessage?.text?.length ?? 0;
    const confidence = state.intent?.confidence ?? 1;

    if (state.needsComplaintRecovery) return "analytical";
    if (msgLength > 200 || confidence < 0.6) return "deep";
    if (msgLength > 100) return "analytical";
    if (msgLength > 50) return "normal";
    return "lightweight";
  }

  /** Track topic transitions */
  setTopic(state: ConversationState, newTopic: string): ConversationState {
    if (!newTopic) return state;
    const topic: TopicState = state.topicState
      ? {
          currentTopic: state.topicState.currentTopic,
          previousTopics: [...(state.topicState.previousTopics ?? [])],
          transitions: { ...(state.topicState.transitions ?? {}) },
        }
      : {
          currentTopic: "",
          previousTopics: [],
          transitions: {},
        };

    // Record transition
    if (topic.currentTopic && topic.currentTopic !== newTopic) {
      topic.previousTopics.push(topic.currentTopic);
      if (!topic.transitions) {
        topic.transitions = {};
      }
      if (!topic.transitions[topic.currentTopic]) {
        topic.transitions[topic.currentTopic] = [];
      }
      if (!topic.transitions[topic.currentTopic]!.includes(newTopic)) {
        topic.transitions[topic.currentTopic]!.push(newTopic);
      }
    }
    topic.currentTopic = newTopic;
    const updated: ConversationState = { ...state, topicState: topic, turnId: genId() };
    this.store.set(state.userId, updated);
    return updated;
  }

  /** Resumes the most recent paused/previous topic after an interruption */
  resumePreviousTopic(state: ConversationState): ConversationState {
    const prevTopics = state.topicState?.previousTopics ?? [];
    if (prevTopics.length === 0) return state;
    const targetTopic = prevTopics[prevTopics.length - 1]!;
    return this.setTopic(state, targetTopic);
  }

  /** Goal handling – add, complete, clear */
  addGoal(state: ConversationState, goal: string): ConversationState {
    const goalState: GoalState = state.goalState
      ? {
          currentGoal: goal,
          unresolvedGoals: [...state.goalState.unresolvedGoals],
          completedGoals: [...state.goalState.completedGoals],
        }
      : { currentGoal: goal, unresolvedGoals: [], completedGoals: [] };
    if (!goalState.unresolvedGoals.includes(goal) && !goalState.completedGoals.includes(goal)) {
      goalState.unresolvedGoals.push(goal);
    }
    const updated: ConversationState = { ...state, goalState, turnId: genId() };
    this.store.set(state.userId, updated);
    return updated;
  }

  completeGoal(state: ConversationState, goal: string): ConversationState {
    const goalState: GoalState = state.goalState
      ? {
          currentGoal: state.goalState.currentGoal,
          unresolvedGoals: state.goalState.unresolvedGoals.filter((g) => g !== goal),
          completedGoals: [...state.goalState.completedGoals],
        }
      : { unresolvedGoals: [], completedGoals: [] };
    if (!goalState.completedGoals.includes(goal)) {
      goalState.completedGoals.push(goal);
    }
    const updated: ConversationState = { ...state, goalState, turnId: genId() };
    this.store.set(state.userId, updated);
    return updated;
  }

  /** Thread management – switch, resume, interrupt */
  startThread(state: ConversationState, topic: string): ConversationState {
    const thread: ThreadState = {
      id: genId(),
      topic,
      isActive: true,
      messages: [],
    };
    const updated: ConversationState = { ...state, threadState: thread, turnId: genId() };
    this.store.set(state.userId, updated);
    return updated;
  }

  /** Append a message to the active thread */
  appendToThread(state: ConversationState, messageId: string): ConversationState {
    const thread = state.threadState;
    if (thread && thread.isActive) {
      if (!thread.messages) {
        thread.messages = [];
      }
      thread.messages.push(messageId);
    }
    const updated: ConversationState = { ...state, threadState: thread, turnId: genId() };
    this.store.set(state.userId, updated);
    return updated;
  }

  /** Interrupt current thread – mark inactive */
  interruptThread(state: ConversationState): ConversationState {
    if (state.threadState) {
      state.threadState.isActive = false;
    }
    const updated: ConversationState = { ...state, turnId: genId() };
    this.store.set(state.userId, updated);
    return updated;
  }

  /**
   * Processes a live user turn, updating language/script preferences, active conditions,
   * topic transitions, unresolved questions, and complaint recovery flags.
   */
  processTurn(params: {
    channel: string;
    sessionId?: string;
    rawInput: string;
  }): TurnProcessingResult {
    const sessionId = params.sessionId?.trim() || "default";
    const sessionKey = this.getSessionKey(params.channel, sessionId);
    const userMsg: UserMessage = {
      id: genId(),
      timestamp: Date.now(),
      text: params.rawInput,
    };

    let state = this.store.get(sessionKey);
    if (!state) {
      state = this.initState(sessionKey, userMsg, sessionId);
    } else {
      state = {
        ...state,
        lastMessage: userMsg,
      };
    }

    const analysis = inputUnderstandingLayer.analyze(params.rawInput, state.preferredLanguage);
    const intent = conversationalIntentDetector.detect(params.rawInput, analysis);

    // 1. Update conversation-level language & script preference
    state.preferredLanguage = analysis.effectiveLanguage;
    state.preferredScript = analysis.script;

    // 2. Update active condition & user context notes (preserve more specific existing condition on generic references)
    if (analysis.extractedCondition) {
      const existing = state.activeCondition?.toLowerCase() ?? "";
      const incoming = analysis.extractedCondition.toLowerCase();
      if (!existing || !existing.includes(incoming) || incoming.length >= existing.length) {
        state.activeCondition = analysis.extractedCondition;
      }
      const notes = [...(state.userContextNotes ?? [])];
      if (!notes.includes(state.activeCondition!)) {
        notes.push(state.activeCondition!);
      }
      state.userContextNotes = notes.slice(-5);
    }

    // 3. Handle topic continuation, switching, interruption, and resumption
    if (analysis.isTopicResumption) {
      state = this.resumePreviousTopic(state);
    } else if (analysis.extractedTopic) {
      state = this.setTopic(state, analysis.extractedTopic);
    } else if (!state.topicState?.currentTopic && state.activeCondition) {
      state = this.setTopic(state, "health_and_recovery");
    }

    // 4. Track unresolved questions vs. complaint recovery
    if (analysis.isComplaint) {
      state.needsComplaintRecovery = true;
    } else {
      state.needsComplaintRecovery = false;
      if (
        analysis.isFollowUpQuestion ||
        params.rawInput.includes("?") ||
        /\b(what|how|why|can you|kya|kaise|bata|tell me)\b/i.test(params.rawInput)
      ) {
        state.lastUnresolvedQuestion = analysis.normalizedText;
        state = this.addGoal(state, analysis.normalizedText);
      }
    }

    state = this.updateIntent(state, intent);
    state = this.appendToThread(state, userMsg.id);

    const promptDirective = this.buildPromptDirective(state, analysis);
    return {
      state,
      analysis,
      intent,
      promptDirective,
    };
  }

  /** Records a validated assistant response on the active session state */
  recordAssistantResponse(params: {
    channel: string;
    sessionId?: string;
    response: string;
    wasRepair?: boolean;
  }): ConversationState | undefined {
    const sessionId = params.sessionId?.trim() || "default";
    const sessionKey = this.getSessionKey(params.channel, sessionId);
    const state = this.store.get(sessionKey);
    if (!state) return undefined;

    let updated: ConversationState = {
      ...state,
      lastAssistantResponse: params.response,
      needsComplaintRecovery: false,
    };

    if (params.wasRepair && updated.lastUnresolvedQuestion) {
      updated = this.completeGoal(updated, updated.lastUnresolvedQuestion);
    }

    this.store.set(sessionKey, updated);
    return updated;
  }

  /** Records a defective assistant response so complaint recovery can exclude & repair it */
  recordDefectiveResponse(params: {
    channel: string;
    sessionId?: string;
    defectiveText: string;
  }): ConversationState | undefined {
    const sessionId = params.sessionId?.trim() || "default";
    const sessionKey = this.getSessionKey(params.channel, sessionId);
    const state = this.store.get(sessionKey);
    if (!state) return undefined;

    const updated: ConversationState = {
      ...state,
      lastDefectiveResponse: params.defectiveText,
      needsComplaintRecovery: true,
    };
    this.store.set(sessionKey, updated);
    return updated;
  }

  /** Builds a compact, deterministic state & language directive for the LLM prompt */
  buildPromptDirective(state: ConversationState, analysis: InputAnalysis): string {
    const lines: string[] = ["[CONVERSATION STATE & LANGUAGE RULES]"];

    const langMode: ConversationalLanguageMode =
      state.preferredLanguage ?? analysis.effectiveLanguage;

    if (langMode === "english_latin") {
      lines.push(
        "- REQUIRED LANGUAGE & SCRIPT: Respond in ENGLISH using Latin/Roman alphabet ONLY. Do NOT use Devanagari script."
      );
    } else if (langMode === "hinglish_latin") {
      lines.push(
        "- REQUIRED LANGUAGE & SCRIPT: Write your reply in CLEAR, NATURAL ENGLISH using Latin/Roman alphabet ONLY (a-z). You may use a warm casual opener like 'Bro,' or 'Hey yaar,' to match the user's friendly Hinglish vibe, but keep the main sentences in clear, grammatical English so your advice is 100% coherent and accurate. NEVER output Devanagari script (अ-ह) and NEVER write awkward or broken Roman-Hindi sentences."
      );
    } else {
      lines.push(
        "- REQUIRED LANGUAGE & SCRIPT: Respond in Hindi using Devanagari script."
      );
    }

    if (state.topicState?.currentTopic) {
      lines.push(`- Active Topic: ${state.topicState.currentTopic.replace(/_/g, " ")}`);
    }

    if (state.activeCondition) {
      lines.push(
        `- Active User Context / Condition: The user earlier shared "${state.activeCondition}". Use this context naturally when answering follow-up questions without robotically repeating their words.`
      );
    }

    if (state.needsComplaintRecovery) {
      lines.push(
        `- COMPLAINT RECOVERY REQUIRED: The user is pointing out that your previous reply made no sense. Briefly acknowledge and apologize for the confusing response, and directly answer their actual question${
          state.lastUnresolvedQuestion ? ` ("${state.lastUnresolvedQuestion}")` : ""
        }${
          state.activeCondition ? ` in light of their situation ("${state.activeCondition}")` : ""
        }.`
      );
    }

    return lines.join("\n");
  }

  /** Helper to retrieve the short‑term memory snapshot */
  snapshot(state: ConversationState): Record<string, unknown> {
    return {
      recentIntents: state.recentIntents,
      recentEntities: state.recentEntities,
      topicState: state.topicState,
      interactionMode: state.interactionMode,
      reasoningDepth: state.reasoningDepth,
      goalState: state.goalState,
      threadState: state.threadState,
      preferredLanguage: state.preferredLanguage,
      preferredScript: state.preferredScript,
      activeCondition: state.activeCondition,
      lastUnresolvedQuestion: state.lastUnresolvedQuestion,
      needsComplaintRecovery: state.needsComplaintRecovery,
    };
  }
}

export const conversationStateEngine = new ConversationStateEngine();

