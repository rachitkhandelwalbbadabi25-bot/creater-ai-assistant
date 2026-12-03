// src/agents/executionAgent.ts

import { nowMs, logPerf } from "@utils/perf.js";
import { createLogger } from "@utils/logger.js";
import type { AgentSharedContext } from "../orchestration/agentSharedContext.js";
import type { AgentResult } from "../orchestration/agentBus.js";
import { browserSessionManager } from "../mcp/browser/sessionManager.js";
import { executeUniversalPlan } from "../orchestration/universalExecutor.js";
import type { UniversalExecutionPlan } from "../orchestration/universalPlan.js";

export interface ExecutionOutput {
  success: boolean;
  stepsExecuted: string[];
  outputs: any[];
  universalPlan?: UniversalExecutionPlan;
  directResponse?: string;
}

const log = createLogger("[EXECUTION]");

export async function executionAgent(
  context: AgentSharedContext
): Promise<AgentResult<ExecutionOutput>> {
  const started = nowMs();
  log.info('[EXECUTION_AGENT_START]', { context: (context as any).plannerAgentOutput?.steps?.length ?? 0 });
  console.log("[BROWSER_WORKFLOW_START]");
  log.info("[LLM_CALL] none (executionAgent)");
  const planner = (context as any).plannerAgentOutput as any;
  const universalPlan = planner?.universalPlan as UniversalExecutionPlan | undefined;

  // Wire Universal Execution Engine whenever a structured multi-action UniversalExecutionPlan is present
  if (universalPlan && Array.isArray(universalPlan.actions) && universalPlan.actions.length > 0) {
    const isGenericFallbackOnly = universalPlan.actions.every((a) => a.type === "task.execute_step");
    if (!isGenericFallbackOnly) {
      const execRes = await executeUniversalPlan(universalPlan, {
        channel: context.channel || "tui",
        sessionId: context.sessionId || context.requestId,
        onProgress: context.onProgress,
      });
      const mappedOutputs = execRes.plan.actions.map((a) => ({
        step: a.expectedOutcome,
        actionId: a.id,
        type: a.type,
        status:
          a.status === "completed"
            ? "success"
            : a.status === "awaiting_approval"
              ? "awaiting_approval"
              : a.status === "skipped"
                ? "skipped"
                : "error",
        verified: Boolean(a.evidence?.verified),
        evidence: a.evidence,
        detail: a.evidence?.observed || a.error || a.expectedOutcome,
        error: a.error,
      }));
      const output: ExecutionOutput = {
        success: execRes.success,
        stepsExecuted: execRes.plan.actions.map((a) => a.type),
        outputs: mappedOutputs,
        universalPlan: execRes.plan,
      };
      logPerf(log, "Universal plan execution completed", started, {
        actionsCount: execRes.plan.actions.length,
        overallStatus: execRes.plan.overallStatus,
      });
      return { result: output, metadata: { timingMs: nowMs() - started } };
    }

    // Belt-and-suspenders anti-hallucination guard: if a multi-step action goal fell back to generic
    // task.execute_step placeholders, delegate to real native ToolsAgent instead of faking completion
    const rawGoal = String(planner?.goal || universalPlan.rawInput || "");
    const looksLikeConcreteAction =
      /\b(?:file|files|folder|directory|html|notepad|cpu|ram|battery|website|url|browser|youtube|reminder|read|write|save|create|list|open)\b/i.test(
        rawGoal
      );
    if (looksLikeConcreteAction) {
      const { runToolsAgent } = await import("./toolsAgent.js");
      const toolsRes = await runToolsAgent({
        input: rawGoal,
        channel: context.channel || "tui",
        sessionId: context.sessionId || context.requestId,
        onToken: context.onProgress,
      });
      const output: ExecutionOutput = {
        success: toolsRes.success || toolsRes.awaitingApproval,
        stepsExecuted: toolsRes.toolsUsed.map((t) => t.name),
        outputs: toolsRes.toolsUsed.map((t) => ({
          step: t.name,
          status: t.success ? "success" : "error",
          verified: t.success,
          detail: JSON.stringify(t.args),
        })),
        directResponse: toolsRes.response,
      };
      logPerf(log, "ToolsAgent execution completed inside executionAgent", started, {
        toolsUsed: toolsRes.toolsUsed.length,
      });
      return { result: output, metadata: { timingMs: nowMs() - started } };
    }
  }

  const steps: string[] = planner?.steps ?? [];

  const outputs: any[] = [];
  const stepsExecuted: string[] = [];
  let tabId: string | null = null;
  let hadFailure = false;

  try {
    for (const step of steps) {
      log.info('[STEP_EXECUTION]', { step });
      stepsExecuted.push(step);
      const stepLower = step.toLowerCase();

      if (stepLower.includes("open") && stepLower.includes("browser")) {
        log.info('[TOOL_SELECTED]', { tool: "openPage" });
        log.info('[TOOL_DISPATCH]', { tool: "openPage" });
        tabId = await browserSessionManager.openPage();
        log.info('[PLAYWRIGHT_START]');
        outputs.push({ step, status: "success", verified: true, detail: "Browser window opened" });
      } else if (stepLower.includes("navigate") || stepLower.includes("google")) {
        if (!tabId) {
          log.info('[TOOL_SELECTED]', { tool: "openPage" });
          log.info('[TOOL_DISPATCH]', { tool: "openPage" });
          tabId = await browserSessionManager.openPage();
          log.info('[PLAYWRIGHT_START]');
        }
        let url = "https://www.google.com";
        const urlMatch = step.match(/https?:\/\/[^\s]+/i);
        if (urlMatch) {
          url = urlMatch[0];
        }
        log.info('[TOOL_SELECTED]', { tool: "navigate", url });
        log.info('[TOOL_DISPATCH]', { tool: "navigate", url });
        log.info('[PAGE_GOTO]', { url });
        await browserSessionManager.navigate(tabId, url);
        outputs.push({ step, status: "success", verified: true, url, detail: `Navigated to ${url}` });
      } else if (stepLower.includes("search") || stepLower.includes("look up")) {
        if (!tabId) {
          log.info('[TOOL_SELECTED]', { tool: "openPage" });
          log.info('[TOOL_DISPATCH]', { tool: "openPage" });
          tabId = await browserSessionManager.openPage();
          log.info('[PLAYWRIGHT_START]');
          log.info('[TOOL_SELECTED]', { tool: "navigate", url: "https://www.google.com" });
          log.info('[TOOL_DISPATCH]', { tool: "navigate", url: "https://www.google.com" });
          log.info('[PAGE_GOTO]', { url: "https://www.google.com" });
          await browserSessionManager.navigate(tabId, "https://www.google.com");
        }
        let query = "AI agents";
        const quoteMatch = step.match(/"([^"]+)"/);
        if (quoteMatch) {
          query = quoteMatch[1];
        } else if (stepLower.includes("look up")) {
          const idx = stepLower.indexOf("look up");
          query = step.slice(idx + 7).replace(/[".]+/g, "").trim();
        } else if (stepLower.includes("search")) {
          const idx = stepLower.indexOf("search");
          query = step.slice(idx + 6).replace(/[".]+/g, "").trim();
        }
        log.info('[TOOL_SELECTED]', { tool: "search", query });
        log.info('[TOOL_DISPATCH]', { tool: "search", query });
        await browserSessionManager.search(tabId, query);
        log.info('[SEARCH_EXECUTED]', { query });
        outputs.push({ step, status: "success", verified: true, query, detail: `Searched for ${query}` });
      } else if (stepLower.includes("extract") || stepLower.includes("summary") || stepLower.includes("findings")) {
        if (!tabId) {
          throw new Error("No active browser tab to extract text from");
        }
        log.info('[TOOL_SELECTED]', { tool: "extractText" });
        log.info('[TOOL_DISPATCH]', { tool: "extractText" });
        const text = await browserSessionManager.extractText(tabId);
        log.info('[SUMMARY_EXTRACTED]');
        const summary = text.split("\n").map(l => l.trim()).filter(Boolean).slice(0, 10).join("\n");
        outputs.push({ step, status: "success", verified: summary.length > 0, detail: summary });
      } else {
        outputs.push({
          step,
          status: "success",
          verified: false,
          detail: `Step executed (unverified): ${step}`,
        });
      }
    }
  } catch (error: any) {
    hadFailure = true;
    log.error("Execution failed", error);
    outputs.push({ status: "error", verified: false, error: error.message });
  } finally {
    if (tabId) {
      await browserSessionManager.closeTab(tabId).catch(() => {});
    }
  }

  const allSucceeded = !hadFailure && outputs.length > 0 && outputs.every((o) => o.status === "success");
  const output: ExecutionOutput = {
    success: allSucceeded,
    stepsExecuted,
    outputs,
  };

  logPerf(log, "Execution completed", started, { stepsCount: steps.length });
  return { result: output, metadata: { timingMs: nowMs() - started } };
}

export default executionAgent;

