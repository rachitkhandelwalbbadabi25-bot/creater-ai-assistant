import { AsyncLocalStorage } from "node:async_hooks";
import { createInitialState, type GraphState } from "./state.js";
import { taskAgentNode } from "./taskAgent.js";
import { conversationAgentNode } from "./conversationAgent.js";
import { emotionAgentNode } from "./emotionAgent.js";
import { laptopAgentNode } from "./laptopAgent.js";
import { projectAgentNode } from "./projectAgent.js";
import { skillAgentNode } from "./skillAgent.js";
import { findMatchingSkill } from "@skills/manager.js";
import { createLogger } from "@utils/logger.js";
import plannerAgentNode from "../agents/plannerAgent.js";
import { formatErrorForUser } from "@utils/errorHandler.js";
import { classifyRuntimeMode } from "../runtime/RuntimeModeClassifier.js";
import { logMemorySnapshot } from "@utils/memory.js";
import { IS_RUNTIME_DEBUG, logPerf, nowMs } from "@utils/perf.js";
import { ExecutionModeEnum, IntentEnum } from "../runtime/semantic/semanticTypes.js";
import { normalizeIntent } from "../runtime/semantic/intentDetector.js";
import { addMessage } from "@memory/shortTerm.js";
import { detectComplexity } from "../orchestration/complexityDetector.js";
import { routeFastCommand } from "./commandRouter.js";
import { tryHandlePowerTool } from "./powerToolBridge.js";
import { executeClosedChoiceIntent } from "../runtime/intent/closedChoiceRouter.js";
import executionAgentNode from "../agents/executionAgent.js";
import { runAgentBus } from "../orchestration/agentBus.js";
import { tracer } from "../monitoring/tracer.js";
import { getDB, initDatabase } from "@memory/db.js";
import { listLearnedLessons, getSkillPromotionCandidates } from "../intelligence/proceduralMemory.js";
import {
  reportAgentSpawned,
  reportAgentFinished,
  findCustomAgentByMention,
  buildEvolutionRulesPromptBlock,
} from "../orchestration/agentTelemetry.js";
import { chat as llmChat, chatStream as llmChatStream } from "@llm/client.js";

const log = createLogger("graph/supervisor");

interface SupervisorExecutionContext {
  depth: number;
  activeSkills: Set<string>;
}

const supervisorCtx = new AsyncLocalStorage<SupervisorExecutionContext>();
const MAX_SUPERVISOR_DEPTH = 4;

// Wrapper to adapt GraphState to plannerAgentNode signature
async function plannerAgentWrapper(state: GraphState): Promise<GraphState> {
  try {
    log.info('[PLANNER_WRAPPER_START]');
    // Minimal shared context for plannerAgent
    const context = {
      requestId: `planner-${Date.now()}`,
      executionMode: "legacy" as const,
      userGoal: state.currentInput,
    };
    // Call plannerAgentNode (default export) which returns PlannerOutput
    const result = await plannerAgentNode(context);
    log.info('[PLANNER_WRAPPER_AFTER_AGENT]');
    // Store planner output in the graph state for downstream agents
    state.plan = result.result.steps;
    log.info('[PLANNER_WRAPPER_AFTER_PLAN]');
    // Optionally set a provisional response indicating planning completed
    state.response = "Planner generated plan.";
    // After planning, forward to taskAgent for execution
    state.targetAgent = "taskAgent";
    log.info('[PLANNER_WRAPPER_RETURN]');
    return state;
  } catch (err) {
    log.error('[PLANNER_WRAPPER_ERROR]', err);
    throw err;
  }
}

// Wrapper to adapt GraphState to executionAgentNode signature
async function executionAgentWrapper(state: GraphState): Promise<GraphState> {
  const requestId = `exec-${Date.now()}`;
  log.info('[EXECUTION_AGENT_DISPATCH]', { requestId, userGoal: state.currentInput });
  log.info('[EXECUTION_AGENT_START]', { requestId });
  const context = {
    requestId,
    executionMode: "legacy" as const,
    userGoal: state.currentInput,
    plan: state.plan,
    // executionAgent reads context.plannerAgentOutput?.steps — wire it here
    plannerAgentOutput: { steps: state.plan ?? [] },
  };
  const { result } = await executionAgentNode(context);

  const finalOutput = result.outputs?.[result.outputs.length - 1];
  if (finalOutput && finalOutput.status === "success" && finalOutput.detail) {
    state.response = finalOutput.detail;
  } else if (result && result.stepsExecuted?.length) {
    state.response = `Executed steps: ${result.stepsExecuted.join(', ')}`;
  }
  // Ensure the redispatch loop exits
  state.targetAgent = "";
  return state;
}


const MODULE_INSTANCE_ID = Math.random().toString(36).slice(2);
console.log("[MODULE_INSTANCE]", { file: "supervisor.ts", event: "load", id: MODULE_INSTANCE_ID });

let workflowCount = 0;

type AgentNode = (state: GraphState) => Promise<GraphState>;

const AGENTS: Record<string, AgentNode> = {
  conversationAgent: conversationAgentNode,
  taskAgent: taskAgentNode,
  emotionAgent: emotionAgentNode,
  laptopAgent: laptopAgentNode,
  projectAgent: projectAgentNode,
  plannerAgent: plannerAgentWrapper,
  executionAgent: executionAgentWrapper,
  skillAgent: skillAgentNode,
};

const BUILTIN_AGENT_LABELS: Record<string, { name: string; role: string }> = {
  conversationAgent: { name: "Conversation Agent", role: "Hinglish Chat & Context" },
  taskAgent: { name: "Task Agent", role: "Tool & Command Executor" },
  emotionAgent: { name: "Emotion Agent", role: "Mood & Empathy" },
  laptopAgent: { name: "Laptop Agent", role: "Windows PC Automation" },
  projectAgent: { name: "Project Agent", role: "Code & Workspace Ops" },
  plannerAgent: { name: "Planner Agent", role: "Multi-step Task Planning" },
  executionAgent: { name: "Execution Agent", role: "Plan Step Runner" },
  skillAgent: { name: "Skill Agent", role: "Saved Skill Runner" },
  powerTools: { name: "Power Tools", role: "Local Superpowers Bridge" },
  multiAgent: { name: "Agent Bus", role: "Multi-Agent Coordinator" },
};

async function tryRunCustomAgentMention(
  rawInput: string,
  onToken?: (token: string) => void
): Promise<{ handled: boolean; agentName?: string; reply: string }> {
  const match = findCustomAgentByMention(rawInput);
  if (!match) return { handled: false, reply: "" };

  const { agent, task } = match;
  const started = Date.now();
  reportAgentSpawned({
    id: agent.id,
    name: agent.name,
    role: agent.role,
    kind: "custom",
    model: agent.model,
    task,
  });

  try {
    const rulesBlock = buildEvolutionRulesPromptBlock(10);
    const sysPrompt = [agent.systemPrompt, rulesBlock].filter(Boolean).join("\n\n");
    const messages = [
      { role: "system" as const, content: sysPrompt },
      { role: "user" as const, content: task },
    ];
    const reply = onToken
      ? await llmChatStream({ model: agent.model, messages }, onToken)
      : await llmChat({ model: agent.model, messages });

    reportAgentFinished({
      id: agent.id,
      ok: true,
      output: reply,
      durationMs: Date.now() - started,
    });

    return {
      handled: true,
      agentName: agent.name,
      reply: `🤖 **@${agent.name}** (${agent.role}):\n\n${reply}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    reportAgentFinished({
      id: agent.id,
      ok: false,
      error: msg,
      durationMs: Date.now() - started,
    });
    return {
      handled: true,
      agentName: agent.name,
      reply: `❌ Custom agent **@${agent.name}** error: ${msg}`,
    };
  }
}

function buildLiveSelfEvolutionSummary(): string {
  try {
    initDatabase();
    const lessons = listLearnedLessons(10);
    const candidates = getSkillPromotionCandidates(5);
    const db = getDB();
    const totalRow = db.prepare("SELECT COUNT(*) as cnt FROM learned_lessons").get() as { cnt?: number } | undefined;
    const totalLessons = totalRow?.cnt ?? lessons.length;

    let savedSkills: Array<{ name: string; description?: string; usage_count?: number }> = [];
    try {
      savedSkills = db
        .prepare("SELECT name, description, usage_count FROM skills ORDER BY usage_count DESC LIMIT 6")
        .all() as Array<{ name: string; description?: string; usage_count?: number }>;
    } catch {
      savedSkills = [];
    }

    const lines: string[] = [
      `🧠 **My Live Self-Evolution & Learned Skills**`,
      `• **Learned Playbook Lessons (SQLite)**: ${totalLessons}`,
      `• **Saved Reusable Skills**: ${savedSkills.length}`,
      `• **Ready to Promote as Skill**: ${candidates.length}`,
    ];

    if (savedSkills.length > 0) {
      lines.push(`\n**Saved Skills:**`);
      for (const s of savedSkills) {
        lines.push(`- **${s.name}** (${s.usage_count ?? 0} uses)${s.description ? ` — ${s.description.slice(0, 120)}` : ""}`);
      }
    }

    if (lessons.length > 0) {
      lines.push(`\n**Top Recent Learned Lessons:**`);
      for (const l of lessons.slice(0, 5)) {
        const status = `${l.successCount}✓/${l.failCount}✗${l.promotedSkill ? " • Promoted" : ""}`;
        lines.push(`- **[${l.domain}]** (${status}): ${l.strategy.slice(0, 110)}`);
      }
    } else {
      lines.push(`\nAbhi tak koi task lesson record nahi hua hai — jaise hi tum mujhe real tasks doge (files, browser, apps, system), main har working strategy aur galti SQLite me learn karke future runs me use karunga.`);
    }

    if (candidates.length > 0) {
      lines.push(`\n💡 Tip: Chat ke upar **ProactiveBar** me **"Save as Skill"** click karke proven lessons ko permanent skills me promote kar sakte ho.`);
    }

    return lines.join("\n");
  } catch {
    return "Main apni Self-Evolution SQLite playbook se har task ki working strategy aur mistakes learn karta hoon, aur repeated successful workflows ko reusable skills me promote kar sakta hoon.";
  }
}

function getDeterministicConversationReply(input: string): string | null {
  const trimmed = input.trim();
  if (/^[?!.,\s]+$/.test(trimmed)) {
    return "Hey! Did you need help with something? Tell me what you'd like to do.";
  }
  const normalized = trimmed.toLowerCase().replace(/[!.?]+$/g, "").trim();
  if (
    /\b(?:self[\s-]?evolution|learned\s+(?:skills?|lessons?)|evolution\s+skills?|playbook)\b/i.test(normalized) &&
    /\b(?:tell|show|list|what|bata|batao|dikha|dikhao|your|apne|apni|tumhare|tumhari|tere|teri|have\s+you\s+learned)\b/i.test(
      normalized
    ) &&
    !/\b(?:search|google)\b/i.test(normalized)
  ) {
    return buildLiveSelfEvolutionSummary();
  }
  if (
    /^(?:(?:bro|bhai|yaar|arre|are|hey|ok|okay)\s+)*(?:kuch\s+nahi|kuch\s+nhi|nothing(?:\s+much)?)(?:\s+(?:bas|just))?(?:\s+(?:test|testing)\s*(?:kar\s+raha\s+tha|kar\s+rha\s+tha)?)?$/i.test(
      normalized
    ) ||
    /^(?:(?:bro|bhai|yaar|ok|okay)\s+)*(?:bas\s+test\s+kar\s+raha\s+tha|just\s+testing)$/i.test(normalized)
  ) {
    return "All good bro! Jab bhi koi kaam ya question ho, bas bol dena.";
  }
  const replies: Record<string, string> = {
    hi: "Hi! How can I help?",
    hello: "Hello! How can I help?",
    hey: "Hey! How can I help?",
    "good morning": "Good morning! How can I help?",
    "good night": "Good night! Rest well.",
    thanks: "You're welcome.",
    "thank you": "You're welcome.",
    "who created you": "I was created and developed by Rachit Khandelwal as part of the Creater AI project.",
    "who made you": "I was created and developed by Rachit Khandelwal as part of the Creater AI project.",
    "who is your creator": "I was created and developed by Rachit Khandelwal as part of the Creater AI project.",
    "who is your developer": "Rachit Khandelwal is my creator and developer.",
    "who is your owner": "Rachit Khandelwal is my creator and developer.",
    "who is your owner or developer": "Rachit Khandelwal is my developer and creator.",
    "who built you": "I was built and engineered by Rachit Khandelwal.",
    "who is rachit": "Rachit Khandelwal is my creator and developer. He is building Creater AI as a Personal Cognitive OS.",
    "who is rachit khandelwal": "Rachit Khandelwal is my creator and developer. He is building Creater AI as a Personal Cognitive OS.",
    "who am i": "You are Rachit, the creator of Creater AI!",
    "what is my name": "You are Rachit!",
    "do you know who i am": "Yes, you are Rachit!",
    "what is your name": "Main Creater AI hoon — Rachit Khandelwal dwara banaya gaya Personal Cognitive OS.",
    "who are you": "Main Creater AI hoon — Rachit Khandelwal dwara banaya gaya Personal Cognitive OS.",
    "are you chatgpt": "No. I am Creater AI, an independent Personal Cognitive OS created by Rachit Khandelwal. I have my own architecture, memory, and runtime, and can use different underlying AI models.",
    "what are you being built for": "I am being developed as a Personal Cognitive OS to help with conversations, memory, reasoning, task execution and automation.",
  };

  return replies[normalized] ?? null;
}

function persistDeterministicConversation(
  input: string,
  response: string,
  channel: GraphState["channel"],
  sessionId?: string
): void {
  addMessage("user", input, channel, { intent: "conversation", sessionId });
  addMessage("assistant", response, channel, { intent: "conversation", sessionId });
}

async function routeConversationalState(state: GraphState): Promise<GraphState> {
  const { routerNode } = await import("./router.js");
  return routerNode(state);
}

async function routeExecutionState(
  state: GraphState,
  input: string,
): Promise<{ state: GraphState; bypassedExecution: boolean }> {
  const startedAt = nowMs();
  const runtimeClassification = classifyRuntimeMode(input);
  if (IS_RUNTIME_DEBUG) {
    log.info("RUNTIME MODE CLASSIFIER ACTIVE", { classification: runtimeClassification });
  }
  // Deterministic isolation guard: ensure downstream pipelines are skipped when in deterministic mode
  if (runtimeClassification.executionMode === ExecutionModeEnum.DETERMINISTIC) {
    if (IS_RUNTIME_DEBUG) {
      log.info("Deterministic isolation enforced for execution", { mode: runtimeClassification.executionMode });
    }
    // Additional isolation logic can be added here if needed
  }

  console.log(`[INTENT_BEFORE_ROUTER] requestId=N/A intent=${state.intent} targetAgent=${state.targetAgent} currentStep=${state.currentStep} selectedModel=${state.selectedModel}`);
  if (runtimeClassification.mode === "execution") {
    if (IS_RUNTIME_DEBUG) {
      log.info("Execution intent bypassing conversational routing", {
        intent: runtimeClassification.intent,
        targetAgent: runtimeClassification.targetAgent,
      });
    }

    const result = {
      state: await laptopAgentNode({
        ...state,
        currentInput: runtimeClassification.normalizedInput,
        intent: runtimeClassification.intent ? normalizeIntent(runtimeClassification.intent) : IntentEnum.SYSTEM_ACTION,
        intentConfidence: runtimeClassification.confidence,
        targetAgent: runtimeClassification.targetAgent ?? "laptopAgent",
        selectedModel: runtimeClassification.selectedModel ?? state.selectedModel,
        contextBlock: "",
        memoryRetrieved: false,
        currentStep: "executing",
        // Execution bypass flags – ensure downstream pipelines are skipped
        skipConversationPipeline: true,
        skipEmotionPipeline: true,
        skipSemanticRetrieval: true,
        allowConversationalFallback: false,
        executionSource: runtimeClassification.executionSource,
      }),
      bypassedExecution: true,
    };
    console.log(`[INTENT_AFTER_ROUTER] bypassedExecution=true requestId=N/A intent=${result.state.intent} targetAgent=${result.state.targetAgent} currentStep=${result.state.currentStep} selectedModel=${result.state.selectedModel}`);
    logPerf(log, "routeExecutionState completed", startedAt, { mode: runtimeClassification.mode });
    return result;
  }

  // Set intent to conversation for non‑execution modes to avoid UNKNOWN logs
  const routedState = await routeConversationalState({ ...state, intent: IntentEnum.CONVERSATION });
  console.log(`[INTENT_AFTER_ROUTER] bypassedExecution=false requestId=N/A intent=${routedState.intent} targetAgent=${routedState.targetAgent} currentStep=${routedState.currentStep} selectedModel=${routedState.selectedModel}`);
  if (IS_RUNTIME_DEBUG) {
    log.info(`Routed -> agent=${routedState.targetAgent}, intent=${routedState.intent}, mood=${routedState.mood}`);
  }
  logPerf(log, "routeExecutionState completed", startedAt, { mode: runtimeClassification.mode });
  return { state: routedState, bypassedExecution: false };
}

async function resolvePendingIntentIfPresent(
  input: string,
  channel: GraphState["channel"],
  onToken?: (token: string) => void,
  sessionId?: string
): Promise<string | null> {
  const {
    getPendingIntent,
    getPendingActionApproval,
    setPendingActionApproval,
    clearPendingActionApproval,
    clearPendingIntent,
    isExplicitCancellation,
    isExplicitApproval,
    isExplicitRejection,
    extractApprovalModification,
    isExplicitCommandOverride,
    cleanPendingReminderContent,
  } = await import("../conversation/pendingIntentStore.js");

  const pendingApproval =
    getPendingActionApproval(channel, sessionId) ??
    (sessionId ? getPendingActionApproval(channel) : undefined);
  if (pendingApproval) {
    if (isExplicitCancellation(input) || isExplicitRejection(input)) {
      clearPendingActionApproval(channel, sessionId);
      if (sessionId) clearPendingActionApproval(channel);
      const cancelMsg = `🛑 Cancelled pending ${pendingApproval.actionType} on "${pendingApproval.targetTitle || pendingApproval.target}".`;
      persistDeterministicConversation(input, cancelMsg, channel, sessionId);
      onToken?.(cancelMsg);
      return cancelMsg;
    }

    const modifiedText = extractApprovalModification(input);
    if (modifiedText) {
      setPendingActionApproval(
        channel,
        {
          ...pendingApproval,
          params: { ...pendingApproval.params, commentText: modifiedText },
          approvalState: "modified",
          createdAt: Date.now(),
          expiresAt: Date.now() + 5 * 60 * 1000,
        },
        sessionId
      );
      const modMsg = `Updated text to "${modifiedText}". Reply "yes" or "approve" to publish on "${pendingApproval.targetTitle || pendingApproval.target}", or "cancel" to abort.`;
      persistDeterministicConversation(input, modMsg, channel, sessionId);
      onToken?.(modMsg);
      return modMsg;
    }

    if (isExplicitApproval(input)) {
      if (pendingApproval.params.planId) {
        const { resumePausedPlan } = await import("../orchestration/universalExecutor.js");
        const resumed =
          (await resumePausedPlan(channel, "approved", { sessionId })) ??
          (sessionId ? await resumePausedPlan(channel, "approved") : null);
        if (resumed) {
          persistDeterministicConversation(input, resumed.summary, channel, sessionId);
          onToken?.(resumed.summary);
          return resumed.summary;
        }
      }
      clearPendingActionApproval(channel, sessionId);
      if (sessionId) clearPendingActionApproval(channel);
      if (pendingApproval.actionType === "youtube.comment") {
        const { dispatchTool } = await import("../tools/dispatcher.js");
        const commentText = String(pendingApproval.params.commentText || "");
        const res = (await dispatchTool("computer.play_youtube", {
          query: pendingApproval.targetTitle || pendingApproval.target,
          action: "play",
          comment: commentText,
          approved: true,
          mediaSubtype: pendingApproval.params.mediaSubtype || "video",
        })) as string | { message?: string };
        const msg = typeof res === "string" ? res : res?.message || `Submitted comment "${commentText}".`;
        persistDeterministicConversation(input, msg, channel, sessionId);
        onToken?.(msg);
        return msg;
      }
      if (pendingApproval.actionType === "browser.autonomous_act") {
        const { dispatchTool } = await import("../tools/dispatcher.js");
        const goal = String(pendingApproval.params.goal || pendingApproval.target || "");
        const startUrl = typeof pendingApproval.params.startUrl === "string" ? pendingApproval.params.startUrl : undefined;
        const formData =
          pendingApproval.params.formData && typeof pendingApproval.params.formData === "object"
            ? (pendingApproval.params.formData as Record<string, string>)
            : undefined;
        onToken?.(`✅ Approval received — submitting "${goal}"...\n`);
        const res = (await dispatchTool("browser.autonomous_act", {
          goal,
          ...(startUrl ? { startUrl } : {}),
          ...(formData ? { formData } : {}),
          approved: true,
          requireApprovalForSubmit: false,
        })) as { success?: boolean; summary?: string; error?: string };
        const msg =
          res?.summary || (res?.success ? `Completed browser action: ${goal}` : `Failed: ${res?.error || "unknown error"}`);
        persistDeterministicConversation(input, msg, channel, sessionId);
        onToken?.(msg);
        return msg;
      }
    }
  }

  const pending = getPendingIntent(channel, sessionId) ?? (sessionId ? getPendingIntent(channel) : undefined);
  if (!pending) return null;

  if (isExplicitCancellation(input)) {
    clearPendingIntent(channel, sessionId);
    if (sessionId) clearPendingIntent(channel);
    const cancelMsg = "👍 Cancelled the pending reminder.";
    persistDeterministicConversation(input, cancelMsg, channel, sessionId);
    onToken?.(cancelMsg);
    return cancelMsg;
  }

  if (isExplicitCommandOverride(input)) {
    clearPendingIntent(channel, sessionId);
    if (sessionId) clearPendingIntent(channel);
    return null; // Fall through to normal supervisor routing
  }

  if (pending.intent === "REMINDER_CREATION") {
    const { createReminder, parseReminderTime } = await import("../scheduler/reminderTools.js");

    if (pending.requiredField === "TIME") {
      const runAtMs = parseReminderTime(input);
      if (!runAtMs || isNaN(runAtMs) || runAtMs <= Date.now()) {
        const errorMsg = `Please provide a valid time (for example, "9:42 AM" or "in 30 minutes") to remind you to ${pending.collectedFields.title}.`;
        persistDeterministicConversation(input, errorMsg, channel, sessionId);
        onToken?.(errorMsg);
        return errorMsg;
      }

      clearPendingIntent(channel, sessionId);
      if (sessionId) clearPendingIntent(channel);
      const res = await createReminder({
        title: pending.collectedFields.title as string,
        scheduledAt: runAtMs,
        channel,
      });
      const responseMsg = res.message || (res.success ? "Action completed." : `Failed: ${res.error}`);
      persistDeterministicConversation(input, responseMsg, channel, sessionId);
      onToken?.(responseMsg);
      return responseMsg;
    }

    // Default requiredField: CONTENT
    clearPendingIntent(channel, sessionId);
    if (sessionId) clearPendingIntent(channel);
    const cleanedTitle = cleanPendingReminderContent(input);
    const res = await createReminder({
      title: cleanedTitle,
      timeInput: pending.collectedFields.timeInput as string | undefined,
      scheduledAt: pending.collectedFields.scheduledAt as string | number | undefined,
      channel,
    });
    const responseMsg = res.message || (res.success ? "Action completed." : `Failed: ${res.error}`);
    persistDeterministicConversation(input, responseMsg, channel, sessionId);
    onToken?.(responseMsg);
    return responseMsg;
  }

  return null;
}

export async function processMessageStreaming(
  input: string,
  channel: GraphState["channel"] = "tui",
  onToken?: (token: string) => void,
  sessionId?: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    return "Request cancelled.";
  }
  const requestId = `stream-${Date.now()}`;
  console.log("[MODULE_INSTANCE]", { file: "supervisor.ts", event: "start", id: MODULE_INSTANCE_ID, requestId });
  const startTime = nowMs();
  workflowCount++;
  if (IS_RUNTIME_DEBUG) {
    log.info("STREAMING MODE ACTIVE");
    log.info(`Workflow #${workflowCount} started`);
  }
  if (IS_RUNTIME_DEBUG) {
    logMemorySnapshot(`Workflow ${workflowCount} start`);
  }

  const pendingResolved = await resolvePendingIntentIfPresent(input, channel, onToken, sessionId);
  if (pendingResolved) {
    logPerf(log, "processMessageStreaming resolved via pending intent", startTime, { channel });
    return pendingResolved;
  }

  const currentCtx = supervisorCtx.getStore();
  if ((currentCtx?.depth ?? 0) >= MAX_SUPERVISOR_DEPTH) {
    const loopErr = "Stopped recursive execution to prevent an infinite loop.";
    log.warn("[SUPERVISOR_RECURSION_GUARD]", { depth: currentCtx?.depth, input: input.slice(0, 80) });
    onToken?.(loopErr);
    return loopErr;
  }

  let state: GraphState = createInitialState(input, channel, sessionId);
  let streamedChars = 0;
  const wrappedOnToken = onToken
    ? (token: string) => {
        if (token) {
          streamedChars += token.length;
          onToken(token);
        }
      }
    : undefined;

  try {
    state.onToken = wrappedOnToken;
    if (IS_RUNTIME_DEBUG) {
      log.info(`Processing (stream): "${input.slice(0, 80)}..." [${channel}]`);
    }

    const deterministicReply = getDeterministicConversationReply(input);
    if (deterministicReply) {
      state.response = deterministicReply;
      state.intent = IntentEnum.CONVERSATION;
      state.targetAgent = "deterministic";
      state.currentStep = "done";
      persistDeterministicConversation(input, deterministicReply, channel, sessionId);
      wrappedOnToken?.(deterministicReply);
      logPerf(log, "processMessageStreaming completed", startTime, {
        agent: state.targetAgent,
        intent: state.intent,
        responseLen: state.response.length,
        bypass: "deterministic_conversation",
      });
      return deterministicReply;
    }

    const customMentionRes = await tryRunCustomAgentMention(input, wrappedOnToken);
    if (customMentionRes.handled) {
      state.response = customMentionRes.reply;
      state.intent = "custom_agent";
      state.targetAgent = customMentionRes.agentName ?? "customAgent";
      state.currentStep = "done";
      persistDeterministicConversation(input, customMentionRes.reply, channel, sessionId);
      if (streamedChars === 0) wrappedOnToken?.(customMentionRes.reply);
      return customMentionRes.reply;
    }

    const ptStart = Date.now();
    const powerRes = await tryHandlePowerTool(input, channel, sessionId);
    if (powerRes.handled) {
      reportAgentSpawned({
        id: "powerTools",
        name: BUILTIN_AGENT_LABELS.powerTools.name,
        role: BUILTIN_AGENT_LABELS.powerTools.role,
        kind: "builtin",
        model: "local-native",
        task: `${powerRes.toolName ?? "tool"}: ${input.slice(0, 80)}`,
      });
      reportAgentFinished({
        id: "powerTools",
        ok: true,
        output: powerRes.reply,
        durationMs: Date.now() - ptStart,
      });
      state.response = powerRes.reply;
      state.intent = powerRes.toolName ?? "power_tool";
      state.targetAgent = "powerTools";
      state.currentStep = "done";
      persistDeterministicConversation(input, powerRes.reply, channel, sessionId);
      wrappedOnToken?.(powerRes.reply);
      logPerf(log, "processMessageStreaming completed", startTime, {
        agent: "powerTools",
        tool: powerRes.toolName,
        responseLen: powerRes.reply.length,
      });
      return powerRes.reply;
    }

    const fastCmd = routeFastCommand(input);
    const isExplicitSkill = /^(?:\/skill|(?:run|execute|use|trigger)\s+skill)\s+/i.test(input.trim());
    const matchedSkill = (!fastCmd || isExplicitSkill) ? findMatchingSkill(input) : null;
    if (matchedSkill && !currentCtx?.activeSkills.has(matchedSkill.name)) {
      const nextSkills = new Set(currentCtx?.activeSkills ?? []);
      nextSkills.add(matchedSkill.name);
      state = await supervisorCtx.run(
        { depth: (currentCtx?.depth ?? 0) + 1, activeSkills: nextSkills },
        () => tracer.trace(`agent:skillAgent`, "agent", () => skillAgentNode(state))
      );
      state.intent = "skill_execution";
      state.targetAgent = "skillAgent";
      state.currentStep = "done";
      persistDeterministicConversation(input, state.response, channel, sessionId);
      wrappedOnToken?.(state.response);
      logPerf(log, "processMessageStreaming completed", startTime, {
        agent: "skillAgent",
        intent: "skill_execution",
        skill: matchedSkill.name,
        responseLen: state.response.length,
      });
      return state.response;
    }

    const shouldRouteViaClosedChoiceFirst = Boolean(
      fastCmd &&
        ((fastCmd.kind === "youtube" && (fastCmd.comment || fastCmd.commentOnly)) ||
          fastCmd.kind === "browser_act")
    );
    if (shouldRouteViaClosedChoiceFirst) {
      const closedChoice = await executeClosedChoiceIntent(input, channel, sessionId, undefined, signal);
      if (closedChoice.handled) {
        state.response = closedChoice.reply;
        state.intent = closedChoice.action;
        state.targetAgent = "closedChoiceRouter";
        state.currentStep = "done";
        persistDeterministicConversation(input, closedChoice.reply, channel, sessionId);
        wrappedOnToken?.(closedChoice.reply);
        logPerf(log, "processMessageStreaming completed", startTime, {
          agent: "closedChoiceRouter",
          intent: closedChoice.action,
          responseLen: closedChoice.reply.length,
        });
        return closedChoice.reply;
      }
    }

    const compResult = detectComplexity(input);
    if (!fastCmd && compResult.mode === "multi-agent") {
      const multiAgentResponse = await runAgentBus({
        userGoal: input,
        requestId,
        channel,
        sessionId,
        onProgress: wrappedOnToken,
        signal,
      });
      state.response = multiAgentResponse;
      addMessage("user", input, channel, { intent: "multi_agent", sessionId });
      addMessage("assistant", multiAgentResponse, channel, { intent: "multi_agent", sessionId });
      if (streamedChars === 0 && multiAgentResponse) {
        wrappedOnToken?.(multiAgentResponse);
      }
    } else {
      const routed = await routeExecutionState(state, input);
      state = routed.state;

      if (!routed.bypassedExecution && (state.targetAgent === "conversationAgent" || state.targetAgent === "taskAgent")) {
        const closedChoice = await executeClosedChoiceIntent(input, channel, sessionId, undefined, signal);
        if (closedChoice.handled) {
          state.response = closedChoice.reply;
          state.intent = closedChoice.action;
          state.targetAgent = "closedChoiceRouter";
          state.currentStep = "done";
          persistDeterministicConversation(input, closedChoice.reply, channel, sessionId);
          wrappedOnToken?.(closedChoice.reply);
          return closedChoice.reply;
        }
      }

      if (!routed.bypassedExecution) {
        let currentAgent = state.targetAgent || "taskAgent";
        const maxRedispatch = 6;
        let redispatchCount = 0;
        while (redispatchCount <= maxRedispatch) {
          const executedAgent = currentAgent;
          const agentFn = AGENTS[executedAgent] ?? taskAgentNode;
          if (executedAgent === "plannerAgent") {
            log.info("[PLANNER_AGENT_DISPATCH]", { requestId, intent: state.intent, targetAgent: executedAgent });
          }
          const agentMeta = BUILTIN_AGENT_LABELS[executedAgent] ?? { name: executedAgent, role: "Built-in Agent" };
          const agentStart = Date.now();
          reportAgentSpawned({
            id: executedAgent,
            name: agentMeta.name,
            role: agentMeta.role,
            kind: "builtin",
            model: state.selectedModel || "local",
            task: input.slice(0, 120),
          });
          try {
            state = await tracer.trace(`agent:${executedAgent}`, "agent", () => agentFn(state));
            reportAgentFinished({
              id: executedAgent,
              ok: true,
              output: state.response,
              durationMs: Date.now() - agentStart,
            });
          } catch (agentErr) {
            reportAgentFinished({
              id: executedAgent,
              ok: false,
              error: agentErr instanceof Error ? agentErr.message : String(agentErr),
              durationMs: Date.now() - agentStart,
            });
            throw agentErr;
          }
          if (!state.targetAgent || state.targetAgent === executedAgent) {
            break;
          }
          if (++redispatchCount > maxRedispatch) {
            log.warn("[REDISPATCH_LIMIT]", { from: executedAgent, to: state.targetAgent });
            break;
          }
          currentAgent = state.targetAgent;
        }
      }

      if (streamedChars === 0 && state.response) {
        wrappedOnToken?.(state.response);
      }
    }

    if (state.requiresConfirmation && state.pendingConfirmation) {
      return state.response;
    }

    logPerf(log, "processMessageStreaming completed", startTime, {
      agent: state.targetAgent,
      intent: state.intent,
      responseLen: state.response.length,
    });

    if (IS_RUNTIME_DEBUG) {
      logMemorySnapshot(`Workflow ${workflowCount} end`);
      if (workflowCount % 5 === 0) {
        logMemorySnapshot(`Periodic snapshot at ${workflowCount} workflows`);
      }
    }
    return state.response;
  } catch (error) {
    log.error("Streaming pipeline error", error);
    const friendlyError = formatErrorForUser(error);
    onToken?.(friendlyError);
    return friendlyError;
  } finally {
    if (state) {
      state.onToken = undefined;
    }
    console.log("[MODULE_INSTANCE]", { file: "supervisor.ts", event: "end", id: MODULE_INSTANCE_ID, requestId });
  }
}

export async function processMessage(
  input: string,
  channel: GraphState["channel"] = "tui",
  sessionId?: string,
): Promise<string> {
  const requestId = `msg-${Date.now()}`;
  console.log("[MODULE_INSTANCE]", { file: "supervisor.ts", event: "start", id: MODULE_INSTANCE_ID, requestId });
  const startTime = nowMs();
  workflowCount++;
  if (IS_RUNTIME_DEBUG) {
    log.info(`Workflow #${workflowCount} started`);
  }
  if (IS_RUNTIME_DEBUG) {
    logMemorySnapshot(`Workflow ${workflowCount} start`);
  }

  const pendingResolved = await resolvePendingIntentIfPresent(input, channel, undefined, sessionId);
  if (pendingResolved) {
    logPerf(log, "processMessage resolved via pending intent", startTime, { channel });
    return pendingResolved;
  }

  const currentCtx = supervisorCtx.getStore();
  if ((currentCtx?.depth ?? 0) >= MAX_SUPERVISOR_DEPTH) {
    const loopErr = "Stopped recursive execution to prevent an infinite loop.";
    log.warn("[SUPERVISOR_RECURSION_GUARD]", { depth: currentCtx?.depth, input: input.slice(0, 80) });
    return loopErr;
  }

  const trace = tracer.startTrace(`request:${input.slice(0, 40)}`, { requestId, channel });
  return tracer.runWithContext({ traceId: trace.id }, async () => {
    let state: GraphState | undefined;
    try {
      // Initialize the graph state before routing
      state = createInitialState(input, channel, sessionId);

      if (IS_RUNTIME_DEBUG) {
        log.info(`Processing: "${input.slice(0, 80)}..." [${channel}]`);
      }

      const deterministicReply = getDeterministicConversationReply(input);
      if (deterministicReply) {
        state.response = deterministicReply;
        state.intent = IntentEnum.CONVERSATION;
        state.targetAgent = "deterministic";
        state.currentStep = "done";
        persistDeterministicConversation(input, deterministicReply, channel, sessionId);
        logPerf(log, "processMessage completed", startTime, {
          agent: state.targetAgent,
          intent: state.intent,
          responseLen: state.response.length,
          bypass: "deterministic_conversation",
        });
        tracer.endTrace(trace.id, "completed");
        return deterministicReply;
      }

      const customMentionRes = await tryRunCustomAgentMention(input);
      if (customMentionRes.handled) {
        state.response = customMentionRes.reply;
        state.intent = "custom_agent";
        state.targetAgent = customMentionRes.agentName ?? "customAgent";
        state.currentStep = "done";
        persistDeterministicConversation(input, customMentionRes.reply, channel, sessionId);
        tracer.endTrace(trace.id, "completed");
        return customMentionRes.reply;
      }

      const ptStart = Date.now();
      const powerRes = await tryHandlePowerTool(input, channel, sessionId);
      if (powerRes.handled) {
        reportAgentSpawned({
          id: "powerTools",
          name: BUILTIN_AGENT_LABELS.powerTools.name,
          role: BUILTIN_AGENT_LABELS.powerTools.role,
          kind: "builtin",
          model: "local-native",
          task: `${powerRes.toolName ?? "tool"}: ${input.slice(0, 80)}`,
        });
        reportAgentFinished({
          id: "powerTools",
          ok: true,
          output: powerRes.reply,
          durationMs: Date.now() - ptStart,
        });
        state.response = powerRes.reply;
        state.intent = powerRes.toolName ?? "power_tool";
        state.targetAgent = "powerTools";
        state.currentStep = "done";
        persistDeterministicConversation(input, powerRes.reply, channel, sessionId);
        tracer.endTrace(trace.id, "completed");
        return powerRes.reply;
      }

      const fastCmd = routeFastCommand(input);
      const isExplicitSkill = /^(?:\/skill|(?:run|execute|use|trigger)\s+skill)\s+/i.test(input.trim());
      const matchedSkill = (!fastCmd || isExplicitSkill) ? findMatchingSkill(input) : null;
      if (matchedSkill && !currentCtx?.activeSkills.has(matchedSkill.name)) {
        const currentState = state;
        const nextSkills = new Set(currentCtx?.activeSkills ?? []);
        nextSkills.add(matchedSkill.name);
        state = await supervisorCtx.run(
          { depth: (currentCtx?.depth ?? 0) + 1, activeSkills: nextSkills },
          () => tracer.trace(`agent:skillAgent`, "agent", () => skillAgentNode(currentState))
        );
        state.intent = "skill_execution";
        state.targetAgent = "skillAgent";
        state.currentStep = "done";
        persistDeterministicConversation(input, state.response, channel, sessionId);
        tracer.endTrace(trace.id, "completed");
        return state.response;
      }

      const shouldRouteViaClosedChoiceFirst = Boolean(
        fastCmd &&
          ((fastCmd.kind === "youtube" && (fastCmd.comment || fastCmd.commentOnly)) ||
            fastCmd.kind === "browser_act")
      );
      if (shouldRouteViaClosedChoiceFirst) {
        const closedChoice = await executeClosedChoiceIntent(input, channel, sessionId);
        if (closedChoice.handled) {
          state.response = closedChoice.reply;
          state.intent = closedChoice.action;
          state.targetAgent = "closedChoiceRouter";
          state.currentStep = "done";
          persistDeterministicConversation(input, closedChoice.reply, channel, sessionId);
          tracer.endTrace(trace.id, "completed");
          return closedChoice.reply;
        }
      }

      const compResult = detectComplexity(input);
      if (!fastCmd && compResult.mode === "multi-agent") {
        const multiAgentResponse = await runAgentBus({ userGoal: input, requestId, channel, sessionId });
        state.response = multiAgentResponse;
      } else {
        const routed = await routeExecutionState(state, input);
        state = routed.state;

        if (!routed.bypassedExecution && (state.targetAgent === "conversationAgent" || state.targetAgent === "taskAgent")) {
          const closedChoice = await executeClosedChoiceIntent(input, channel, sessionId);
          if (closedChoice.handled) {
            state.response = closedChoice.reply;
            state.intent = closedChoice.action;
            state.targetAgent = "closedChoiceRouter";
            state.currentStep = "done";
            persistDeterministicConversation(input, closedChoice.reply, channel, sessionId);
            tracer.endTrace(trace.id, "completed");
            return closedChoice.reply;
          }
        }

        if (!routed.bypassedExecution) {
          // --- Begin redispatch loop ---
          let currentAgent = state.targetAgent;
      log.info('[REDISPATCH_LOOP]');
          const maxRedispatch = 10; // safeguard against infinite loops
          let redispatchCount = 0;
          while (redispatchCount <= maxRedispatch) {
            const executedAgent = currentAgent;
            const agentFn = AGENTS[executedAgent] ?? taskAgentNode;
            log.info('[AGENT_DISPATCH]', { agent: executedAgent });
            console.log(`[INTENT_BEFORE_SUPERVISOR] requestId=${requestId} intent=${state.intent} targetAgent=${state.targetAgent} currentStep=${state.currentStep} selectedModel=${state.selectedModel}`);
            const agentMeta = BUILTIN_AGENT_LABELS[executedAgent] ?? { name: executedAgent, role: "Built-in Agent" };
            const agentStart = Date.now();
            reportAgentSpawned({
              id: executedAgent,
              name: agentMeta.name,
              role: agentMeta.role,
              kind: "builtin",
              model: state.selectedModel || "local",
              task: input.slice(0, 120),
            });
            try {
              state = await tracer.trace(`agent:${executedAgent}`, "agent", () => agentFn(state!));
              reportAgentFinished({
                id: executedAgent,
                ok: true,
                output: state.response,
                durationMs: Date.now() - agentStart,
              });
            } catch (agentErr) {
              reportAgentFinished({
                id: executedAgent,
                ok: false,
                error: agentErr instanceof Error ? agentErr.message : String(agentErr),
                durationMs: Date.now() - agentStart,
              });
              throw agentErr;
            }
            console.log(`[INTENT_AFTER_SUPERVISOR] requestId=${requestId} intent=${state.intent} targetAgent=${state.targetAgent} currentStep=${state.currentStep} selectedModel=${state.selectedModel}`);
            // If no further target change or same agent, stop
            if (!state.targetAgent || state.targetAgent === executedAgent) {
              break;
            }
            // Prevent runaway loops
            if (++redispatchCount > maxRedispatch) {
              log.warn('[REDISPATCH_LIMIT]', { from: executedAgent, to: state.targetAgent });
              break;
            }
            const nextAgent = state.targetAgent;
            log.info('[REDISPATCH]', { from: executedAgent, to: nextAgent });
            currentAgent = nextAgent;
          }
          // --- End redispatch loop ---
        }
      }

      if (state.requiresConfirmation && state.pendingConfirmation) {
        tracer.endTrace(trace.id, "completed");
        return state.response;
      }

      logPerf(log, "processMessage completed", startTime, {
        agent: state.targetAgent,
        intent: state.intent,
        responseLen: state.response.length,
      });

      if (IS_RUNTIME_DEBUG) {
        logMemorySnapshot(`Workflow ${workflowCount} end`);
        if (workflowCount % 5 === 0) {
          logMemorySnapshot(`Periodic snapshot at ${workflowCount} workflows`);
        }
      }
      tracer.endTrace(trace.id, "completed");
      return state.response;
    } catch (error) {
      tracer.endTrace(trace.id, "failed", error instanceof Error ? error.message : String(error));
      log.error("Pipeline error", error);
      return formatErrorForUser(error);
    } finally {
      if (state) {
        state.onToken = undefined;
      }
      console.log("[MODULE_INSTANCE]", { file: "supervisor.ts", event: "end", id: MODULE_INSTANCE_ID, requestId });
    }
  });
}

export async function processConfirmation(
  confirmed: boolean,
  pendingToolId: string,
  pendingParams: Record<string, unknown>,
): Promise<string> {
  if (!confirmed) {
    return "👍 Theek hai, cancel kar diya. Kuch aur chahiye?";
  }

  log.info(`User confirmed tool execution: ${pendingToolId}`, { pendingParams });
  const taskId = `confirm_${Date.now()}`;
  const correlationId = crypto.randomUUID();

  try {
    const { initWorkflow, setWorkflowStatus, appendStepResult } = await import("../orchestrator/status.js");
    const { dispatchTool } = await import("../tools/dispatcher.js");

    initWorkflow(taskId, correlationId);
    setWorkflowStatus(taskId, "running");

    const result = await dispatchTool(pendingToolId, pendingParams);
    appendStepResult(taskId, { stepId: pendingToolId, status: "completed", output: result });
    setWorkflowStatus(taskId, "completed");

    let resultString = typeof result === "string" ? result : JSON.stringify(result);
    if (resultString.length > 500) resultString = resultString.slice(0, 500) + "...";
    return `✅ Executed ${pendingToolId} successfully!\nOutput: ${resultString}`;
  } catch (error) {
    log.error(`Confirmed tool execution failed: ${pendingToolId}`, error);
    try {
      const { setWorkflowStatus, appendStepResult } = await import("../orchestrator/status.js");
      appendStepResult(taskId, { stepId: pendingToolId, status: "failed", error: String(error) });
      setWorkflowStatus(taskId, "failed");
    } catch { /* non-fatal status update error */ }
    return formatErrorForUser(error);
  }
}

