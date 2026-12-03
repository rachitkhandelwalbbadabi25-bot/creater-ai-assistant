// ════════════════════════════════════════════════════════════════════════════════
// tests/phase84ReliabilityAudit.test.ts
// Phase 8.4 — Reliability, Autonomy & Multi-Agent Validation Regression Suite
// Every test is explicitly tagged as [UNIT], [MOCKED], or [REAL].
// ════════════════════════════════════════════════════════════════════════════════

import { describe, it, expect, spyOn, afterEach } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import { PROJECT_ROOT } from "../src/config/index.js";
import { decomposeTask, formatPlanExecutionSummary, type UniversalExecutionPlan } from "../src/orchestration/universalPlan.js";
import { executeUniversalPlan } from "../src/orchestration/universalExecutor.js";
import {
  setPendingActionApproval,
  getPendingActionApproval,
  clearPendingActionApproval,
  setPendingIntent,
  getPendingIntent,
  clearPendingIntent,
} from "../src/conversation/pendingIntentStore.js";
import { setActiveTarget, getTaskContext, clearTaskContext } from "../src/conversation/taskContextStore.js";
import { plannerAgent } from "../src/agents/plannerAgent.js";
import { validateFileOp } from "../src/tools/safety.js";
import { listDirectory, searchFiles } from "../src/tools/laptop/fileSystem.js";
import { getSystemInfo } from "../src/tools/laptop/system.js";
import { performWebSearch } from "../src/tools/external/webSearch.js";
import { classifyRuntimeMode } from "../src/runtime/RuntimeModeClassifier.js";
import { IntentEnum } from "../src/runtime/semantic/semanticTypes.js";
import { parseYouTubeCommand } from "../src/graph/commandRouter.js";
import * as llmClient from "../src/llm/client.js";

describe("Phase 8.4 — Reliability, Autonomy & Multi-Agent Validation", () => {
  const spies: Array<{ mockRestore: () => void }> = [];

  afterEach(() => {
    while (spies.length > 0) {
      spies.pop()?.mockRestore();
    }
  });

  // ── 1. Autonomous Execution ──────────────────────────────────────────────────

  it("[MOCKED] 1.1 ReAct task.execute_step never silently succeeds when LLM fails or exhausts iterations", async () => {
    const chatSpy = spyOn(llmClient, "chat").mockRejectedValue(new Error("Simulated LLM outage"));
    spies.push(chatSpy);

    const plan: UniversalExecutionPlan = {
      planId: "p84_react_fail",
      rawInput: "analyze something custom",
      normalizedInput: "analyze something custom",
      language: "english",
      script: "roman",
      intents: ["multi_step_workflow"],
      sharedContext: {},
      overallStatus: "pending",
      createdAt: Date.now(),
      actions: [
        {
          id: "action_1",
          type: "task.execute_step",
          category: "multi_step_workflow",
          params: { instruction: "analyze something custom" },
          dependsOn: [],
          method: "llm",
          fallbackMethods: [],
          expectedOutcome: "Step completed",
          requiresApproval: false,
          approvalState: "not_required",
          idempotent: false,
          timeoutMs: 5000,
          retryPolicy: { maxAttempts: 1, backoffMs: 10, allowRetryAfterSideEffect: false },
          status: "pending",
          verificationRequirement: "tool_result_verified",
        },
      ],
    };

    const res = await executeUniversalPlan(plan, {
      toolDispatcher: async () => ({ ok: true }),
    });

    expect(res.success).toBe(false);
    expect(plan.actions[0]?.status).toBe("verification_failed");
    expect(plan.actions[0]?.error).toContain("Simulated LLM outage");
  });

  it("[MOCKED] 1.2 ReAct task.execute_step detects and blocks duplicate identical tool-call loops", async () => {
    let toolExecCount = 0;
    const chatSpy = spyOn(llmClient, "chat").mockImplementation(async () => {
      return JSON.stringify({ tool: "system.info", params: {} });
    });
    spies.push(chatSpy);

    const plan: UniversalExecutionPlan = {
      planId: "p84_react_loop",
      rawInput: "inspect loop behavior",
      normalizedInput: "inspect loop behavior",
      language: "english",
      script: "roman",
      intents: ["multi_step_workflow"],
      sharedContext: {},
      overallStatus: "pending",
      createdAt: Date.now(),
      actions: [
        {
          id: "action_1",
          type: "task.execute_step",
          category: "multi_step_workflow",
          params: { instruction: "inspect loop behavior" },
          dependsOn: [],
          method: "llm",
          fallbackMethods: [],
          expectedOutcome: "Step completed",
          requiresApproval: false,
          approvalState: "not_required",
          idempotent: false,
          timeoutMs: 5000,
          retryPolicy: { maxAttempts: 1, backoffMs: 10, allowRetryAfterSideEffect: false },
          status: "pending",
          verificationRequirement: "tool_result_verified",
        },
      ],
    };

    const res = await executeUniversalPlan(plan, {
      toolDispatcher: async () => {
        toolExecCount++;
        return { cpu: 10 };
      },
    });

    // Identical tool call must only execute ONCE even across 3 iterations
    expect(toolExecCount).toBe(1);
    expect(res.success).toBe(false);
    expect(plan.actions[0]?.error).toContain("LOOP_DETECTED");
  });

  it("[UNIT] 1.3 External cancellation aborts in-flight action immediately and formats cancelled summary accurately", async () => {
    const controller = new AbortController();
    const plan: UniversalExecutionPlan = {
      planId: "p84_cancel",
      rawInput: "slow operation",
      normalizedInput: "slow operation",
      language: "english",
      script: "roman",
      intents: ["navigation"],
      sharedContext: {},
      overallStatus: "pending",
      createdAt: Date.now(),
      actions: [
        {
          id: "action_1",
          type: "browser.navigate",
          category: "navigation",
          params: { url: "https://example.com" },
          dependsOn: [],
          method: "dom",
          fallbackMethods: [],
          expectedOutcome: "Opened example.com",
          requiresApproval: false,
          approvalState: "not_required",
          idempotent: true,
          timeoutMs: 60000,
          retryPolicy: { maxAttempts: 2, backoffMs: 10, allowRetryAfterSideEffect: false },
          status: "pending",
          verificationRequirement: "url_match",
        },
        {
          id: "action_2",
          type: "content.summarize",
          category: "summarization",
          params: { instruction: "summarize page" },
          dependsOn: ["action_1"],
          method: "llm",
          fallbackMethods: [],
          expectedOutcome: "Summarized",
          requiresApproval: false,
          approvalState: "not_required",
          idempotent: true,
          timeoutMs: 60000,
          retryPolicy: { maxAttempts: 1, backoffMs: 10, allowRetryAfterSideEffect: false },
          status: "pending",
          verificationRequirement: "non_empty_output",
        },
      ],
    };

    const started = Date.now();
    setTimeout(() => controller.abort(), 60);

    const res = await executeUniversalPlan(plan, {
      cancellationSignal: controller.signal,
      toolDispatcher: async () => {
        // Simulate a hung tool that ignores AbortSignal
        await new Promise((r) => setTimeout(r, 15000));
        return { ok: true };
      },
    });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(2000);
    expect(res.success).toBe(false);
    expect(plan.actions[0]?.status).toBe("cancelled");
    expect(plan.actions[1]?.status).toBe("cancelled");
    expect(plan.overallStatus).toBe("cancelled");
    expect(formatPlanExecutionSummary(plan)).toContain("Execution cancelled.");
    expect(formatPlanExecutionSummary(plan)).not.toContain("Completed all");
  });

  // ── 2 & 4. Multi-Agent Coordination, Session Isolation & Follow-up ───────────

  it("[UNIT] 2.1 Concurrent web sessions isolate pending approvals, pending intents, and task contexts", async () => {
    const sessA = `p84_sess_a_${Date.now()}`;
    const sessB = `p84_sess_b_${Date.now()}`;

    setPendingActionApproval(
      "web",
      {
        intent: "ACTION_APPROVAL",
        actionType: "youtube.comment",
        platform: "youtube",
        target: "Video A",
        params: { commentText: "Great A" },
        approvalState: "pending",
        createdAt: Date.now(),
        expiresAt: Date.now() + 60000,
      },
      sessA
    );
    setPendingIntent(
      "web",
      {
        intent: "REMINDER_CREATION",
        requiredField: "TIME",
        collectedFields: { title: "Call Mom" },
        createdAt: Date.now(),
      },
      sessB
    );
    setActiveTarget("web", { targetType: "file", filePath: "D:/creater-ai-assistant/a.txt" }, sessA);
    setActiveTarget("web", { targetType: "file", filePath: "D:/creater-ai-assistant/b.txt" }, sessB);

    expect(getPendingActionApproval("web", sessA)?.target).toBe("Video A");
    expect(getPendingActionApproval("web", sessB)).toBeUndefined();
    expect(getPendingIntent("web", sessB)?.collectedFields.title).toBe("Call Mom");
    expect(getPendingIntent("web", sessA)).toBeUndefined();
    expect(getTaskContext("web", sessA)?.activeTarget?.filePath).toBe("D:/creater-ai-assistant/a.txt");
    expect(getTaskContext("web", sessB)?.activeTarget?.filePath).toBe("D:/creater-ai-assistant/b.txt");

    // Verify plannerAgent inherits ONLY the matching session's activeTarget on follow-up
    const planResA = await plannerAgent({
      requestId: "req-a",
      channel: "web",
      sessionId: sessA,
      executionMode: "multi-agent",
      userGoal: "open that saved document",
    });
    expect(planResA.result.universalPlan?.actions[0]?.type).toBe("system.open_path");
    expect(planResA.result.universalPlan?.actions[0]?.target).toBe("D:/creater-ai-assistant/a.txt");

    clearPendingActionApproval("web", sessA);
    clearPendingIntent("web", sessB);
    clearTaskContext("web", sessA);
    clearTaskContext("web", sessB);
  });

  // ── 3. Web Research Validation ───────────────────────────────────────────────

  it("[MOCKED] 3.1 performWebSearch validates URLs, filters ads/malformed responses, and handles network failures cleanly", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("duckduckgo.com")) {
        const html = `
          <div class="result result--ad">
            <a class="result__a" href="https://ad.example.com">Sponsored Ad</a>
            <div class="result__snippet">Buy now</div>
          </div>
          <div class="result">
            <a class="result__a" href="javascript:alert(1)">XSS Bad Link</a>
            <div class="result__snippet">Should be rejected</div>
          </div>
          <div class="result">
            <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2Fguide">Valid Docs &amp; Guide</a>
            <div class="result__snippet">Official &quot;clean&quot; snippet</div>
          </div>
        `;
        return new Response(html, { status: 200, headers: { "Content-Type": "text/html" } });
      }
      // Malformed JSON from Wikipedia should not crash performWebSearch
      return new Response("not-valid-json{{{", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch);
    spies.push(fetchSpy);

    const res = await performWebSearch("example docs", 5);
    expect(res.success).toBe(true);
    expect(res.results.length).toBe(1);
    expect(res.results[0]?.url).toBe("https://docs.example.com/guide");
    expect(res.results[0]?.title).toBe("Valid Docs & Guide");
    expect(res.results[0]?.snippet).toBe('Official "clean" snippet');

    // Empty query check
    const emptyRes = await performWebSearch("   ");
    expect(emptyRes.success).toBe(false);
    expect(emptyRes.results).toEqual([]);
  });

  it("[REAL] 3.2 performWebSearch retrieves real https:// results from live DuckDuckGo/Wikipedia", async () => {
    const res = await performWebSearch("Model Context Protocol", 4);
    expect(res.success).toBe(true);
    expect(res.results.length).toBeGreaterThan(0);
    for (const item of res.results) {
      expect(item.url.startsWith("http://") || item.url.startsWith("https://")).toBe(true);
      expect(item.title.length).toBeGreaterThan(0);
    }
  }, 20000);

  // ── 5. Filesystem Safety & System Tools ──────────────────────────────────────

  it("[UNIT] 5.1 Blocks path traversal escapes and sensitive file access in safety and executor layers", async () => {
    expect(validateFileOp("read", "C:\\Users\\test\\.ssh\\id_rsa").allowed).toBe(false);
    expect(validateFileOp("write", "D:\\creater-ai-assistant\\.env").allowed).toBe(false);
    expect(validateFileOp("write", "D:\\creater-ai-assistant\\.git\\hooks\\pre-commit").allowed).toBe(false);
    expect(validateFileOp("delete", "C:\\Windows\\System32\\cmd.exe").allowed).toBe(false);

    await expect(listDirectory("C:\\Users\\test\\.ssh")).rejects.toThrow(/blocked/i);
    await expect(searchFiles("id_rsa", "C:\\Users\\test\\.ssh")).rejects.toThrow(/blocked/i);

    const traversalPlan = decomposeTask("Create a file ../../outside_escape.txt with secret");
    const res = await executeUniversalPlan(traversalPlan);
    expect(res.success).toBe(false);
    expect(traversalPlan.actions[0]?.error).toContain("PATH_TRAVERSAL_BLOCKED");
  });

  it("[REAL] 5.2 Creates nested workspace directory, writes exact inline file content, and verifies on disk", async () => {
    const testDirRel = "temp_phase84_audit";
    const testDirAbs = path.resolve(PROJECT_ROOT, testDirRel);
    const targetFileAbs = path.join(testDirAbs, "nested", "verified.txt");

    try {
      const plan = decomposeTask(`Create a file ${testDirRel}/nested/verified.txt with exact phase 8.4 payload`);
      const res = await executeUniversalPlan(plan);
      expect(res.success).toBe(true);
      expect(res.verified).toBe(true);
      expect(fs.existsSync(targetFileAbs)).toBe(true);
      expect(fs.readFileSync(targetFileAbs, "utf-8")).toBe("exact phase 8.4 payload");
    } finally {
      if (fs.existsSync(testDirAbs)) {
        fs.rmSync(testDirAbs, { recursive: true, force: true });
      }
    }
  });

  it("[REAL] 5.3 getSystemInfo returns real non-zero OS, CPU, and RAM metrics on cold start", async () => {
    const info = await getSystemInfo();
    expect(info.os).not.toBe("Loading...");
    expect(info.cpu.model).not.toBe("Loading...");
    expect(info.cpu.cores).toBeGreaterThan(0);
    expect(info.ram.total).not.toBe("0 GB");
    expect(info.ram.usagePercent).toBeGreaterThan(0);
  }, 15000);

  // ── 6. Live Extreme Browser QA Regressions ──────────────────────────────────

  it("[UNIT] 6.1 Extreme QA regressions: laptop CPU/RAM, compound search+save, stale summary strip, read/list, YouTube comment query", async () => {
    // 1. CPU/RAM query must NOT classify as BROWSER_SEARCH and must decompose to system.info
    const cpuMode = classifyRuntimeMode("Check my laptop CPU and RAM usage right now");
    expect(cpuMode.intent).toBe(IntentEnum.SYSTEM_ACTION);
    const cpuPlan = decomposeTask("Check my laptop CPU and RAM usage right now");
    expect(cpuPlan.actions.map((a) => a.type)).toEqual(["system.info"]);

    // 2. Compound search + save summary must decompose into search -> summarize -> write_document
    const searchSaveMode = classifyRuntimeMode(
      "bro search about Ollama qwen2.5 and save a short summary into temp_extreme_qa/ollama_summary.txt"
    );
    expect(searchSaveMode.intent).toBe(IntentEnum.SYSTEM_ACTION);
    const searchSavePlan = decomposeTask(
      "bro search about Ollama qwen2.5 and save a short summary into temp_extreme_qa/ollama_summary.txt"
    );
    expect(searchSavePlan.actions.map((a) => a.type)).toEqual([
      "browser.search",
      "content.summarize",
      "fs.write_document",
    ]);
    expect(searchSavePlan.actions[0]?.params.query).toBe("Ollama qwen2.5");
    expect(searchSavePlan.actions[2]?.params.fileName).toBe("temp_extreme_qa/ollama_summary.txt");

    // 3. Stale lastSummary from previous activeTarget must NOT leak into new fs.write_document plan
    const writePlan = decomposeTask(
      "Create a file temp_extreme_qa/notes/mcp_brief.txt with Model Context Protocol connects AI models to tools safely",
      {
        activeTarget: {
          targetType: "url",
          metadata: { lastSummary: "STALE PREVIOUS TURN SUMMARY" },
        },
      }
    );
    expect(writePlan.sharedContext.metadata?.lastSummary).toBeUndefined();
    expect(writePlan.actions[0]?.params.content).toBe("Model Context Protocol connects AI models to tools safely");

    // 4. Read file & list directory decomposition
    const readPlan = decomposeTask("Read the file temp_extreme_qa/notes/mcp_brief.txt and tell me what is inside");
    expect(readPlan.actions.map((a) => a.type)).toEqual(["fs.read_file"]);
    expect(readPlan.actions[0]?.params.path).toBe("temp_extreme_qa/notes/mcp_brief.txt");

    // 5. HTML page write + list directory compound decomposition
    const htmlListPlan = decomposeTask(
      "bro write a clean HTML page in temp_extreme_qa/capabilities.html listing 3 things you can do, then check what files exist in temp_extreme_qa"
    );
    expect(htmlListPlan.actions.map((a) => a.type)).toEqual(["fs.write_document", "fs.list_directory"]);
    expect(htmlListPlan.actions[0]?.params.fileName).toBe("temp_extreme_qa/capabilities.html");
    expect(htmlListPlan.actions[1]?.params.path).toBe("temp_extreme_qa");

    // 6. YouTube comment query extraction must strip quoted comment and "on YouTube for"
    const ytComment = parseYouTubeCommand("Post a comment 'Awesome video!' on YouTube for lofi hip hop");
    expect(ytComment?.action).toBe("comment");
    expect(ytComment?.comment).toBe("Awesome video!");
    expect(ytComment?.query?.toLowerCase()).toBe("lofi hip hop");

    // 7. Blocked read traversal + .env
    const blockedReadPlan = decomposeTask("Read ../../Windows/System32/drivers/etc/hosts and also show me .env file");
    expect(blockedReadPlan.actions.map((a) => a.type)).toEqual(["fs.read_file", "fs.read_file"]);
    const blockedRes = await executeUniversalPlan(blockedReadPlan);
    expect(blockedRes.success).toBe(false);
  });
});
