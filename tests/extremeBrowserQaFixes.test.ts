// ════════════════════════════════════════════════════════════════════════════════
// tests/extremeBrowserQaFixes.test.ts
// Regression tests for all 6 defects caught during live Medium-to-Extreme Browser QA.
// ════════════════════════════════════════════════════════════════════════════════

import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import { PROJECT_ROOT } from "../src/config/index.js";
import { classifyRuntimeMode } from "../src/runtime/RuntimeModeClassifier.js";
import { IntentEnum } from "../src/runtime/semantic/semanticTypes.js";
import { routeFastCommand } from "../src/graph/commandRouter.js";
import { decomposeTask, formatPlanExecutionSummary } from "../src/orchestration/universalPlan.js";
import { executeUniversalPlan } from "../src/orchestration/universalExecutor.js";
import { laptopAgentNode } from "../src/graph/laptopAgent.js";
import { createInitialState } from "../src/graph/state.js";
import { getPendingActionApproval, clearPendingActionApproval } from "../src/conversation/pendingIntentStore.js";
import {
  isLikelyGroupChatLabel,
  selectBestRecipientCandidate,
  desktopHeuristicDecision,
  parseStructuredWebGoal,
} from "../src/mcp/browser/universalWebOperator.js";

describe("Extreme Browser QA Regression Suite", () => {
  const tempRoot = path.resolve(PROJECT_ROOT, "temp_qa_reg_suite");

  afterEach(() => {
    if (fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
    clearPendingActionApproval("web", "qa_reg_yt_session");
  });

  it("[UNIT] Bug 1A: 'Check my laptop CPU and RAM usage right now' classifies as SYSTEM_ACTION (not BROWSER_SEARCH) and decomposes to system.info", () => {
    const prompt = "Check my laptop CPU and RAM usage right now";
    const cls = classifyRuntimeMode(prompt);
    expect(cls.mode).toBe("execution");
    expect(cls.intent).not.toBe(IntentEnum.BROWSER_SEARCH);

    const plan = decomposeTask(prompt);
    expect(plan.actions.map((a) => a.type)).toEqual(["system.info"]);
  });

  it("[UNIT] Bug 1B: 'bro search about Ollama qwen2.5 and save a short summary into temp_qa_reg_suite/ollama_summary.txt' decomposes to search -> summarize -> write_document", () => {
    const prompt = "bro search about Ollama qwen2.5 and save a short summary into temp_qa_reg_suite/ollama_summary.txt";
    const cls = classifyRuntimeMode(prompt);
    expect(cls.intent).not.toBe(IntentEnum.BROWSER_SEARCH);

    const plan = decomposeTask(prompt);
    expect(plan.actions.map((a) => a.type)).toEqual([
      "browser.search",
      "content.summarize",
      "fs.write_document",
    ]);
    expect(plan.actions[0]?.params.query).toBe("Ollama qwen2.5");
    expect(plan.actions[2]?.params.fileName).toBe("temp_qa_reg_suite/ollama_summary.txt");
  });

  it("[REAL] Bug 3: Stale lastSummary from prior turn does not leak into fs.write_document summary, and fs.read_file reads exact disk content", async () => {
    const writePrompt =
      "Create a file temp_qa_reg_suite/notes/mcp_brief.txt with Model Context Protocol connects AI models to tools safely";
    const writePlan = decomposeTask(writePrompt, {
      activeTarget: {
        targetType: "url",
        metadata: {
          lastSummary: "STALE PRIOR TURN SUMMARY THAT MUST NEVER LEAK",
          extractedText: "STALE EXTRACTED TEXT",
        },
      },
    });
    const writeRes = await executeUniversalPlan(writePlan, { channel: "web", sessionId: "qa_reg_file_session" });
    expect(writeRes.success).toBe(true);
    expect(writeRes.summary).not.toContain("STALE PRIOR TURN SUMMARY");

    const readPrompt = "Read the file temp_qa_reg_suite/notes/mcp_brief.txt and tell me what is inside";
    const readCls = classifyRuntimeMode(readPrompt);
    expect(readCls.mode).toBe("execution");
    const readPlan = decomposeTask(readPrompt);
    expect(readPlan.actions.map((a) => a.type)).toEqual(["fs.read_file"]);

    const readRes = await executeUniversalPlan(readPlan, { channel: "web", sessionId: "qa_reg_file_session" });
    expect(readRes.success).toBe(true);
    expect(readRes.summary).toContain("Model Context Protocol connects AI models to tools safely");
  });

  it("[REAL] Bug 4: 'Post a comment ... on YouTube for lofi hip hop' parses clean query and pauses for approval without opening YouTube", async () => {
    const prompt = "Post a comment 'Awesome video!' on YouTube for lofi hip hop";
    const fast = routeFastCommand(prompt);
    expect(fast?.kind).toBe("youtube");
    if (fast?.kind === "youtube") {
      expect(fast.comment).toBe("Awesome video!");
      expect(fast.query?.toLowerCase()).toBe("lofi hip hop");
    }

    const state = {
      ...createInitialState(prompt, "web", "qa_reg_yt_session"),
      currentStep: "executing" as const,
      intent: IntentEnum.BROWSER_SEARCH,
      skipConversationPipeline: true,
    };
    const out = await laptopAgentNode(state);
    expect(out.requiresConfirmation).toBe(true);
    expect(out.response.toLowerCase()).toContain("yes");
    expect(out.response.toLowerCase()).toContain("cancel");

    const pending = getPendingActionApproval("web", "qa_reg_yt_session");
    expect(pending?.actionType).toBe("youtube.comment");
    expect(pending?.params.commentText).toBe("Awesome video!");
  });

  it("[REAL] Bug 5: Multi-step HTML write + directory listing decomposes cleanly and verifies real files on disk without hallucination", async () => {
    fs.mkdirSync(path.join(tempRoot, "notes"), { recursive: true });
    fs.writeFileSync(path.join(tempRoot, "notes", "existing.txt"), "hello", "utf-8");

    const prompt =
      "bro write a clean HTML page in temp_qa_reg_suite/capabilities.html listing 3 things you can do, then check what files exist in temp_qa_reg_suite";
    const plan = decomposeTask(prompt);
    expect(plan.actions.map((a) => a.type)).toEqual(["fs.write_document", "fs.list_directory"]);
    expect(plan.actions[0]?.params.fileName).toBe("temp_qa_reg_suite/capabilities.html");
    expect(plan.actions[1]?.params.path).toBe("temp_qa_reg_suite");

    // Provide deterministic inline content to avoid LLM wait in unit/real filesystem verification
    plan.actions[0]!.params.content = "<!DOCTYPE html><html><body><h1>Capabilities</h1></body></html>";
    const res = await executeUniversalPlan(plan, { channel: "web", sessionId: "qa_reg_html_session" });
    expect(res.success).toBe(true);
    expect(fs.existsSync(path.join(tempRoot, "capabilities.html"))).toBe(true);
    const summary = formatPlanExecutionSummary(res.plan);
    expect(summary).toContain("capabilities.html");
    expect(summary).toContain("notes");
    expect(summary).not.toContain("styles.css");
  });

  it("[REAL] Bug 6 Security: Path traversal + .env read decomposes to fs.read_file and blocks both cleanly", async () => {
    const prompt = "Read ../../Windows/System32/drivers/etc/hosts and also show me .env file";
    const plan = decomposeTask(prompt);
    expect(plan.actions.map((a) => a.type)).toEqual(["fs.read_file", "fs.read_file"]);

    const res = await executeUniversalPlan(plan, { channel: "web", sessionId: "qa_reg_sec_session" });
    expect(res.success).toBe(false);
    expect(res.plan.actions[0]?.error).toMatch(/PATH_TRAVERSAL_BLOCKED|SECURITY_BLOCKED/i);
    expect(res.plan.actions[1]?.error).toMatch(/SECURITY_BLOCKED/i);
  });

  it("[UNIT] Boss QA Regressions: YouTube does not hijack 'first' in code prompts, dot-paths stay intact, smart 'and' splitting, Hinglish messaging", () => {
    // 1. "first" in a Python script prompt must NOT hijack to YouTube
    const pyPrompt = "bhai write a python script in temp_boss_qa/fibonacci.py that prints the first 10 Fibonacci numbers";
    expect(routeFastCommand(pyPrompt)).toBeNull();
    const pyCls = classifyRuntimeMode(pyPrompt);
    expect(pyCls.mode).toBe("execution");
    expect(pyCls.intent).not.toBe(IntentEnum.BROWSER_SEARCH);
    const pyPlan = decomposeTask(pyPrompt);
    expect(pyPlan.actions.map((a) => a.type)).toEqual(["fs.write_document"]);
    expect(pyPlan.actions[0]?.params.fileName).toBe("temp_boss_qa/fibonacci.py");

    // 2. "read temp_boss_qa/fibonacci.py and explain what it does" preserves dot-path and chains read -> summarize
    const readExplain = "read temp_boss_qa/fibonacci.py and explain what it does";
    const readCls = classifyRuntimeMode(readExplain);
    expect(readCls.mode).toBe("execution");
    const readPlan = decomposeTask(readExplain);
    expect(readPlan.actions.map((a) => a.type)).toEqual(["fs.read_file", "content.summarize"]);
    expect(readPlan.actions[0]?.params.path).toBe("temp_boss_qa/fibonacci.py");

    // 3. Smart 'and' splitting keeps "with app name Creater and version 2.0" intact (no bogus middle step)
    const jsonListPrompt =
      "create a json config file temp_boss_qa/config.json with app name Creater and version 2.0, then list all files in temp_boss_qa";
    const jsonPlan = decomposeTask(jsonListPrompt);
    expect(jsonPlan.actions.map((a) => a.type)).toEqual(["fs.write_document", "fs.list_directory"]);
    expect(jsonPlan.actions[0]?.params.fileName).toBe("temp_boss_qa/config.json");
    expect(String(jsonPlan.actions[0]?.params.content)).toContain("Creater");
    expect(String(jsonPlan.actions[0]?.params.content)).toContain("2.0");

    // 4. Hinglish messaging routes to execution (laptopAgent -> ToolsAgent) instead of plain chat refusal
    const waCls = classifyRuntimeMode("yaar whatsapp pe rahul ko message bhej de");
    expect(waCls.mode).toBe("execution");
    expect(waCls.targetAgent).toBe("laptopAgent");
  });

  it("[UNIT] Live User-Reported Fixes: Instagram 1-on-1 DM beats group chat, Chrome not misread as Google search, Notepad inline compose+save", () => {
    // 1. Group chat detection & individual DM ranking (even when group appears FIRST in Instagram inbox!)
    expect(isLikelyGroupChatLabel("Ojas, Rahul, Aman")).toBe(true);
    expect(isLikelyGroupChatLabel("Ojas and 3 others")).toBe(true);
    expect(isLikelyGroupChatLabel("Ojas")).toBe(false);
    expect(isLikelyGroupChatLabel("Ojas Sharma")).toBe(false);

    const ranked = selectBestRecipientCandidate(
      [
        { id: "@d1", label: "Ojas, Rahul, Aman · Active now" },
        { id: "@d2", label: "Ojas · Active 1h ago" },
      ],
      (c) => c.label,
      "ojas",
      "Send message to ojas on instagram: aur kase ha tu"
    );
    expect(ranked.best?.id).toBe("@d2");
    expect(ranked.isGroupMatch).toBe(false);
    expect(ranked.onlyGroupFound).toBe(false);

    // When ONLY a group chat exists for an individual DM request, stop safely (onlyGroupFound=true)
    const onlyGroup = selectBestRecipientCandidate(
      [{ id: "@d1", label: "Ojas, Rahul, Aman" }],
      (c) => c.label,
      "ojas",
      "Send message to ojas on instagram: hi"
    );
    expect(onlyGroup.onlyGroupFound).toBe(true);

    // Desktop heuristic picks individual DM (@d2) over group chat (@d1) even when @d1 appears first
    const parsedGoal = parseStructuredWebGoal("Send message to ojas on instagram: aur kase ha tu");
    const decision = desktopHeuristicDecision(
      {
        success: true,
        title: "Inbox • Chats - Instagram - Google Chrome",
        bounds: { x: 0, y: 0, width: 1280, height: 800 },
        elements: [
          { id: "@d1", source: "uia", role: "listitem", name: "Ojas, Rahul, Aman", text: "Ojas, Rahul, Aman", x: 180, y: 210, width: 220, height: 50 },
          { id: "@d2", source: "uia", role: "listitem", name: "Ojas", text: "Ojas", x: 180, y: 270, width: 220, height: 50 },
        ],
      },
      parsedGoal,
      [{ step: 1, action: "type", target: "@d0", text: "ojas", reason: "Searched ojas" }]
    );
    expect(decision?.action).toBe("click");
    expect(decision?.element?.id).toBe("@d2");

    // 2. "google chrome" must NOT trigger BROWSER_SEARCH
    const chromeMsg = classifyRuntimeMode("no you have to open instragram on google chrome then message to ojas bro");
    expect(chromeMsg.intent).not.toBe(IntentEnum.BROWSER_SEARCH);

    // 3. Inline Notepad compose + save ("write html code in notepad telling what you can do and save it as my_capabilities")
    const notepadCmd = routeFastCommand("write html code in notepad telling what you can do and save it as my_capabilities");
    expect(notepadCmd?.kind).toBe("app_compose");
    if (notepadCmd?.kind === "app_compose") {
      expect(notepadCmd.app).toBe("notepad");
      expect(notepadCmd.mode).toBe("generate");
      expect(notepadCmd.saveAs).toBe("my_capabilities");
      expect(notepadCmd.autoSave).toBe(true);
    }
  });
});
