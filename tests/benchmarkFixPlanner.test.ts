// ════════════════════════════════════════════════════════════════════════════════
// tests/benchmarkFixPlanner.test.ts
// Regression suite for Fix Groups 2 & 4: clause splitting, compare routing,
// DAG planner guards, parallel fan-in plans, fallback file recovery, 3-turn
// taskContextStore continuity, non-echo document synthesis + verification,
// honest constraint/pause disclosure, and AbortSignal cancellation.
// ════════════════════════════════════════════════════════════════════════════════

import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import { PROJECT_ROOT } from "../src/config/index.js";
import { routeFastCommand } from "../src/graph/commandRouter.js";
import { tryDeterministicDagPlan } from "../src/workflow/dagPlanner.js";
import {
  splitIntoActionClauses,
  decomposeTask,
  formatPlanExecutionSummary,
} from "../src/orchestration/universalPlan.js";
import {
  executeUniversalPlan,
  defaultActionVerifier,
  runWithExecutionSignal,
  extractiveSummarizer,
  ensureSourceLinksPreserved,
} from "../src/orchestration/universalExecutor.js";
import {
  getTaskContext,
  clearTaskContext,
  recordPlanExecution,
} from "../src/conversation/taskContextStore.js";

describe("Fix Groups 2 & 4 — Planner, Context Continuity, Synthesis & Verification", () => {
  const tempDir = path.resolve(PROJECT_ROOT, "temp_planner_fix_tests");

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    clearTaskContext("web", "planner_test_3turn");
    clearTaskContext("web", "planner_test_fallback");
    clearTaskContext("web", "planner_test_parallel");
  });

  it("1. splitIntoActionClauses preserves comma-separated prose lists while splitting sentence & imperative boundaries", () => {
    const researchPrompt =
      "Research OpenClaw, Hermes Agent, OpenHuman, and n8n on how they handle multi-step tasks, use browser tools, coordinate agents, recover from errors, and verify results. Save the report in reports/comparison.md. Reopen and verify the saved file.";
    const clauses = splitIntoActionClauses(researchPrompt);

    expect(clauses.length).toBe(3);
    expect(clauses[0]).toContain("OpenClaw, Hermes Agent, OpenHuman, and n8n");
    expect(clauses[0]).toContain("multi-step tasks, use browser tools, coordinate agents, recover from errors, and verify results");
    expect(clauses[1]).toBe("Save the report in reports/comparison.md");
    expect(clauses[2]).toBe("Reopen and verify the saved file.");

    // Still splits explicit imperative comma chains (like browser -> find -> summarize -> save -> open)
    const imperativeChain =
      "Open my browser, find the latest AI news, summarize the three most important articles, save the summary in a document, and open that document.";
    const imperativeClauses = splitIntoActionClauses(imperativeChain);
    expect(imperativeClauses.length).toBe(5);
  });

  it("2. compare routing only uses web.compare_prices for shopping/price terms and avoids false-positive approval on text edits", () => {
    const docComparePlan = decomposeTask(
      "Read docs/alpha.md and compare its architecture with the summary, then remove duplicate points"
    );
    expect(docComparePlan.actions.some((a) => a.type === "web.compare_prices")).toBe(false);
    expect(docComparePlan.actions.some((a) => a.type === "content.summarize")).toBe(true);
    expect(docComparePlan.actions.every((a) => a.requiresApproval === false)).toBe(true);

    const priceComparePlan = decomposeTask(
      "Search for mechanical keyboard on Amazon and compare its price across listings"
    );
    expect(priceComparePlan.actions.some((a) => a.type === "web.compare_prices")).toBe(true);
  });

  it("3. tryDeterministicDagPlan preserves subdirectories and only intercepts short native utility chains", () => {
    // Simple native utility chain with relative subdirectory output path
    const simpleDag = tryDeterministicDagPlan(
      "git status check kar aur summary save kar reports/sub/git_summary.md"
    );
    expect(simpleDag).not.toBeNull();
    const writeStep = simpleDag?.workflowParams.steps.find((s) => s.input?.toolId === "fs.write_file");
    expect(writeStep?.input?.params?.path).toBe("reports/sub/git_summary.md");

    // Complex multi-sentence / multi-tab synthesis prompt must NOT be hijacked by deterministic DAG
    const complexPrompt =
      "Open 3 browser tabs for official documentation of ToolA, ToolB, and ToolC. Extract key workflow patterns and compare them. Save the synthesis in docs/multi_tab.md.";
    expect(tryDeterministicDagPlan(complexPrompt)).toBeNull();
  });

  it("4. Parallel enumerated subtasks decompose into parallel idempotent roots + per-branch writes + fan-in merge without clobbering", async () => {
    const prompt =
      "Run 3 independent parallel subtasks: A. Research agent loop patterns B. Research browser automation sandboxes C. Research workflow error recovery. Save each result in a separate file under temp_planner_fix_tests/parallel/ and merge all findings into temp_planner_fix_tests/parallel_summary.md while preserving source links.";
    const plan = decomposeTask(prompt);

    const searchActions = plan.actions.filter((a) => a.type === "browser.search");
    expect(searchActions.length).toBe(3);
    expect(searchActions.every((a) => a.dependsOn.length === 0 && a.idempotent === true)).toBe(true);

    const mergeSummarize = plan.actions.find((a) => a.type === "content.summarize");
    expect(mergeSummarize).toBeDefined();
    expect(mergeSummarize!.dependsOn.length).toBe(3);

    const res = await executeUniversalPlan(plan, {
      channel: "web",
      sessionId: "planner_test_parallel",
      maxConcurrency: 3,
      toolDispatcher: async (toolId, params) => {
        if (toolId === "browser.extract_text") {
          const url = String(params.url);
          if (url.includes("loop")) return "Loop finding from https://example.com/loop-docs";
          if (url.includes("sandbox")) return "Sandbox finding from https://example.com/sandbox-docs";
          return "Recovery finding from https://example.com/recovery-docs";
        }
        if (toolId === "fs.write_file") {
          const p = String(params.path);
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, String(params.content), "utf8");
          return { success: true, path: p };
        }
        if (toolId === "fs.read_file") {
          return fs.readFileSync(String(params.path), "utf8");
        }
        throw new Error(`Unexpected tool ${toolId}`);
      },
    });

    expect(res.success).toBe(true);
    const stepOutputs = plan.sharedContext.metadata?.stepOutputs as Record<string, string>;
    expect(Object.keys(stepOutputs).length).toBeGreaterThanOrEqual(3);

    const mergedPath = path.resolve(PROJECT_ROOT, "temp_planner_fix_tests/parallel_summary.md");
    expect(fs.existsSync(mergedPath)).toBe(true);
    const mergedContent = fs.readFileSync(mergedPath, "utf8");
    expect(mergedContent).toContain("https://example.com/loop-docs");
    expect(mergedContent).toContain("https://example.com/sandbox-docs");
    expect(mergedContent).toContain("https://example.com/recovery-docs");
  });

  it("5. Conditional fallback file read recovers cleanly when primary file is missing", async () => {
    fs.mkdirSync(tempDir, { recursive: true });
    const fallbackFile = path.join(tempDir, "fallback_notes.md");
    fs.writeFileSync(fallbackFile, "# Fallback Notes\n- Verified recovery note alpha\n- Verified recovery note beta\n", "utf8");

    const prompt =
      "Read temp_planner_fix_tests/missing_primary.md or if unavailable, use temp_planner_fix_tests/fallback_notes.md. Save a short recovery report in temp_planner_fix_tests/recovery_report.md.";
    const plan = decomposeTask(prompt);

    const readAction = plan.actions.find((a) => a.type === "fs.read_file");
    expect(readAction).toBeDefined();
    expect(readAction?.params.path).toBe("temp_planner_fix_tests/missing_primary.md");
    expect(readAction?.params.fallbackPath).toBe("temp_planner_fix_tests/fallback_notes.md");

    const res = await executeUniversalPlan(plan, {
      channel: "web",
      sessionId: "planner_test_fallback",
      toolDispatcher: async (toolId, params) => {
        if (toolId === "fs.read_file") {
          const p = String(params.path);
          if (!fs.existsSync(p)) throw new Error(`ENOENT: file not found: ${p}`);
          return fs.readFileSync(p, "utf8");
        }
        if (toolId === "fs.write_file") {
          const p = String(params.path);
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, String(params.content), "utf8");
          return { success: true, path: p };
        }
        throw new Error(`Unexpected tool ${toolId}`);
      },
    });

    expect(res.success).toBe(true);
    const readResult = readAction?.result as Record<string, unknown>;
    expect(readResult.recoveryUsed).toBe(true);
    expect(String(readResult.primaryError)).toContain("ENOENT");
    expect(res.summary).toContain("Recovery Applied");

    const reportPath = path.join(tempDir, "recovery_report.md");
    expect(fs.existsSync(reportPath)).toBe(true);
    expect(fs.readFileSync(reportPath, "utf8")).toContain("Verified recovery note alpha");
  });

  it("6. 3-turn taskContextStore continuity tracks recentFiles + active directory across plan -> step execution -> comparison", async () => {
    const followDir = path.join(tempDir, "followup");
    fs.mkdirSync(followDir, { recursive: true });
    const planPath = path.join(followDir, "plan.md");

    // Turn 1: Create plan file
    const t1Plan = decomposeTask("Create temp_planner_fix_tests/followup/plan.md with a 5-step plan for API testing");
    t1Plan.actions[0]!.params.content = "# 5-Step Plan\n1. Setup\n2. Auth\n3. Run integration checks\n4. Report\n5. Cleanup";
    const t1Res = await executeUniversalPlan(t1Plan, {
      channel: "web",
      sessionId: "planner_test_3turn",
      toolDispatcher: async (toolId, params) => {
        if (toolId === "fs.write_file") {
          fs.mkdirSync(path.dirname(String(params.path)), { recursive: true });
          fs.writeFileSync(String(params.path), String(params.content), "utf8");
          return { success: true, path: params.path };
        }
        throw new Error(`Unexpected tool ${toolId}`);
      },
    });
    expect(t1Res.success).toBe(true);

    const ctx1 = getTaskContext("web", "planner_test_3turn");
    expect(ctx1?.activeTarget?.directory).toBe(followDir);
    expect(ctx1?.recentFiles.length).toBe(1);
    expect(ctx1?.recentFiles[0]?.path).toBe(planPath);

    // Turn 2: Complete step 3 from that plan and save in the same folder as step3_result.md
    const t2Plan = decomposeTask(
      "Complete step 3 from that plan and save the result in the same folder as step3_result.md",
      { activeTarget: ctx1?.activeTarget, recentFiles: ctx1?.recentFiles, lastPlan: ctx1?.lastPlan }
    );
    expect(t2Plan.actions.map((a) => a.type)).toEqual([
      "fs.read_file",
      "content.summarize",
      "fs.write_document",
      "fs.verify_file",
    ]);
    const writeStep = t2Plan.actions.find((a) => a.type === "fs.write_document");
    expect(path.resolve(String(writeStep?.params.fileName))).toBe(path.join(followDir, "step3_result.md"));

    const t2Res = await executeUniversalPlan(t2Plan, {
      channel: "web",
      sessionId: "planner_test_3turn",
      toolDispatcher: async (toolId, params) => {
        if (toolId === "fs.read_file") return fs.readFileSync(String(params.path), "utf8");
        if (toolId === "fs.write_file") {
          fs.writeFileSync(String(params.path), String(params.content), "utf8");
          return { success: true, path: params.path };
        }
        throw new Error(`Unexpected tool ${toolId}`);
      },
    });
    expect(t2Res.success).toBe(true);
    expect(fs.existsSync(path.join(followDir, "step3_result.md"))).toBe(true);

    // Turn 3: Compare the result with the plan and tell me which steps remain
    const ctx2 = getTaskContext("web", "planner_test_3turn");
    expect(ctx2?.recentFiles.length).toBe(2);
    const t3Plan = decomposeTask("Compare the result with the plan and tell me which steps remain", {
      activeTarget: ctx2?.activeTarget,
      recentFiles: ctx2?.recentFiles,
      lastPlan: ctx2?.lastPlan,
    });
    expect(t3Plan.actions.filter((a) => a.type === "fs.read_file").length).toBe(2);
    expect(t3Plan.actions.some((a) => a.type === "web.compare_prices")).toBe(false);
    expect(t3Plan.actions.some((a) => a.type === "content.summarize")).toBe(true);
  });

  it("7. defaultActionVerifier rejects literal prompt-echo files & invalid JSON, and formatPlanExecutionSummary discloses pause/resume & constraint checks honestly", async () => {
    fs.mkdirSync(tempDir, { recursive: true });
    const echoPath = path.join(tempDir, "echo.md");
    const echoText = "save it in temp_planner_fix_tests/echo.md. If the application supports pause/resume";
    fs.writeFileSync(echoPath, echoText, "utf8");

    const echoEvidence = await defaultActionVerifier(
      {
        id: "a1",
        type: "fs.write_document",
        category: "file_operation",
        params: { path: echoPath, instruction: echoText },
        dependsOn: [],
        method: "native",
        fallbackMethods: [],
        expectedOutcome: "Saved report",
        requiresApproval: false,
        approvalState: "not_required",
        idempotent: true,
        timeoutMs: 5000,
        retryPolicy: { maxAttempts: 1, backoffMs: 100, allowRetryAfterSideEffect: false },
        status: "running",
        verificationRequirement: "file_exists",
      },
      { filePath: echoPath },
      {}
    );
    expect(echoEvidence.verified).toBe(false);
    expect(echoEvidence.method).toBe("file_not_prompt_echo");

    // Invalid JSON rejected
    const badJsonPath = path.join(tempDir, "broken.json");
    fs.writeFileSync(badJsonPath, "{ broken json", "utf8");
    const jsonEvidence = await defaultActionVerifier(
      {
        id: "a2",
        type: "fs.write_file",
        category: "file_operation",
        params: { path: badJsonPath },
        dependsOn: [],
        method: "native",
        fallbackMethods: [],
        expectedOutcome: "Saved JSON",
        requiresApproval: false,
        approvalState: "not_required",
        idempotent: true,
        timeoutMs: 5000,
        retryPolicy: { maxAttempts: 1, backoffMs: 100, allowRetryAfterSideEffect: false },
        status: "running",
        verificationRequirement: "file_exists",
      },
      { filePath: badJsonPath },
      {}
    );
    expect(jsonEvidence.verified).toBe(false);
    expect(jsonEvidence.method).toBe("json_syntax_valid");

    // Honest pause/resume + word/citation disclosure
    const constrainedPlan = decomposeTask(
      "Research distributed workflow engines. Keep the report under 200 words with at least 3 distinct cited findings. If the application supports pause/resume, pause halfway and resume."
    );
    constrainedPlan.sharedContext.metadata = {
      ...constrainedPlan.sharedContext.metadata,
      constraintAudit: {
        wordCount: 150,
        maxWords: 200,
        distinctCitedUrls: 2,
        minCitedFindings: 3,
        warnings: ["Only 2 distinct source URL(s) verified (requested at least 3)."],
      },
    };
    const summary = formatPlanExecutionSummary(constrainedPlan);
    expect(summary).toContain("General mid-task pause/resume is not supported");
    expect(summary).toContain("Word count: 150/200");
    expect(summary).toContain("Distinct cited URLs: 2/3");
  });

  it("8. AbortSignal propagates through runWithExecutionSignal and cancels pending actions cleanly", async () => {
    const controller = new AbortController();
    controller.abort();

    const plan = decomposeTask("Search for TypeScript 5 features and summarize");
    const res = await runWithExecutionSignal(controller.signal, () =>
      executeUniversalPlan(plan, {
        toolDispatcher: async () => "should not run",
      })
    );
    expect(res.success).toBe(false);
    expect(plan.overallStatus).toBe("cancelled");
  });

  it("9. commandRouter open_path does NOT hijack multi-tab documentation prompts as Windows Documents", () => {
    const multiTabPrompt =
      "Open at least four relevant official documentation pages in separate browser tabs, extract key workflow patterns, compare them, and save a report in docs/synthesis.md.";
    expect(routeFastCommand(multiTabPrompt)).toBeNull();

    // Short desktop folder command still works
    const shortFolderCmd = routeFastCommand("open documents");
    expect(shortFolderCmd?.kind).toBe("open_path");
  });

  it("10. Multi-tab extraction handles word-number minTabs=4 and reads browserSessionManager.openAndExtractTabs results[] contract", async () => {
    const prompt =
      "Open at least four relevant official documentation pages in separate browser tabs, extract the key workflow design patterns from each, compare them, and save a structured synthesis in temp_planner_fix_tests/multi_tab.md.";
    const plan = decomposeTask(prompt);
    const extractAction = plan.actions.find((a) => a.type === "browser.multi_tab_extract");
    expect(extractAction).toBeDefined();
    expect(extractAction?.params.minTabs).toBe(4);

    let receivedUrls: string[] = [];
    const res = await executeUniversalPlan(plan, {
      channel: "web",
      sessionId: "planner_test_parallel",
      toolDispatcher: async (toolId, params) => {
        if (toolId === "web.search") {
          return {
            success: true,
            results: [
              { url: "https://docs.example.com/a" },
              { url: "https://docs.example.com/b" },
              { url: "https://docs.example.com/c" },
              { url: "https://docs.example.com/d" },
            ],
          };
        }
        if (toolId === "browser.multi_tab_extract") {
          receivedUrls = (params.urls as string[]) || [];
          return {
            success: true,
            tabsOpened: receivedUrls.length,
            results: receivedUrls.map((u, idx) => ({
              tabId: `tab_${idx + 1}`,
              requestedUrl: u,
              finalUrl: u,
              title: `Doc ${idx + 1}`,
              headings: [`Pattern ${idx + 1}`],
              textSnippet: `Verified workflow pattern ${idx + 1} from ${u}`,
              ok: true,
            })),
          };
        }
        if (toolId === "fs.write_file") {
          const p = String(params.path);
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, String(params.content), "utf8");
          return { success: true, path: p };
        }
        if (toolId === "fs.read_file") {
          return fs.readFileSync(String(params.path), "utf8");
        }
        throw new Error(`Unexpected tool ${toolId}`);
      },
    });

    expect(res.success).toBe(true);
    expect(receivedUrls.length).toBe(4);
    const saved = fs.readFileSync(path.resolve(PROJECT_ROOT, "temp_planner_fix_tests/multi_tab.md"), "utf8");
    expect(saved).toContain("https://docs.example.com/a");
    expect(saved).toContain("https://docs.example.com/d");
  });

  it("11. project.scaffold_and_validate uses standard fileURLToPath(import.meta.url) instead of Bun-only import.meta.dir", async () => {
    const projDir = path.join(tempDir, "scaffold_proj");
    const plan = decomposeTask(
      "Create a local test project at temp_planner_fix_tests/scaffold_proj with a README, JSON config, and TypeScript script, then run validation and fix any errors."
    );
    expect(plan.actions.map((a) => a.type)).toEqual([
      "fs.create_directory",
      "project.scaffold_and_validate",
      "fs.verify_file",
    ]);

    const writtenFiles = new Map<string, string>();
    const res = await executeUniversalPlan(plan, {
      channel: "web",
      sessionId: "planner_test_parallel",
      toolDispatcher: async (toolId, params) => {
        if (toolId === "fs.create_directory") {
          fs.mkdirSync(String(params.path), { recursive: true });
          return { success: true, path: params.path };
        }
        if (toolId === "fs.write_file") {
          const p = String(params.path);
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, String(params.content), "utf8");
          writtenFiles.set(path.basename(p), String(params.content));
          return { success: true, path: p };
        }
        if (toolId === "fs.read_file") {
          return fs.readFileSync(String(params.path), "utf8");
        }
        if (toolId === "shell.execute") {
          return { exitCode: 0, stdout: '{"ok":true}', stderr: "" };
        }
        throw new Error(`Unexpected tool ${toolId}`);
      },
    });

    expect(res.success).toBe(true);
    const indexTs = writtenFiles.get("index.ts") || "";
    expect(indexTs).toContain("fileURLToPath");
    expect(indexTs).not.toContain("import.meta.dir");
    expect(fs.existsSync(path.join(projDir, "validation_report.md"))).toBe(true);
  });

  it("12. Parenthetical fallback file read with intermediate words + error-recovery summarize produces zero task.execute_step", () => {
    const prompt =
      "Read the primary test input at temp_planner_fix_tests/missing.md (or if unavailable, use the fallback input at temp_planner_fix_tests/fallback.md). Identify any failed step, explain the actual error, and recover cleanly. Save the report in temp_planner_fix_tests/out.md.";
    const plan = decomposeTask(prompt);

    const readAction = plan.actions.find((a) => a.type === "fs.read_file");
    expect(readAction).toBeDefined();
    expect(readAction?.params.path).toBe("temp_planner_fix_tests/missing.md");
    expect(readAction?.params.fallbackPath).toBe("temp_planner_fix_tests/fallback.md");
    expect(plan.actions.some((a) => a.type === "content.summarize")).toBe(true);
    expect(plan.actions.some((a) => a.type === "fs.write_document")).toBe(true);
    expect(plan.actions.some((a) => a.type === "task.execute_step")).toBe(false);
  });

  it("13. Nameless report clauses do not emit stray creater_doc_*.txt and meta/constraint clauses do not spawn task.execute_step", () => {
    // Case A: nameless report followed by explicit Save it in <path>
    const p1 = decomposeTask(
      "Research AgentX and AgentY. Create a structured comparison report. Save it in temp_planner_fix_tests/comp.md. Include the exact path in your response."
    );
    const writeActions1 = p1.actions.filter((a) => a.type === "fs.write_document");
    expect(writeActions1.length).toBe(1);
    expect(writeActions1[0]?.params.fileName).toBe("temp_planner_fix_tests/comp.md");
    expect(p1.actions.some((a) => a.type === "task.execute_step")).toBe(false);

    // Case B: chat-only constrained report with NO file path anywhere ("Keep it under 500 words" + "Use at least two authoritative sources")
    const p2 = decomposeTask(
      "Create a report comparing SystemA, SystemB, and SystemC. Keep it under 400 words. Use at least two authoritative sources per system. If these requirements conflict, disclose any trade-offs."
    );
    expect(p2.actions.map((a) => a.type)).toEqual(["browser.search", "content.summarize"]);
    expect(p2.actions.some((a) => a.type === "fs.write_document")).toBe(false);
    expect(p2.actions.some((a) => a.type === "task.execute_step")).toBe(false);

    // Case C: consecutive synthesis clauses coalesce into a single content.summarize call
    const p3 = decomposeTask(
      "Research ToolA and ToolB. Compare how they handle browser automation. Create a structured comparison report. Save it in temp_planner_fix_tests/coalesced.md."
    );
    expect(p3.actions.filter((a) => a.type === "content.summarize").length).toBe(1);
    expect(p3.actions.filter((a) => a.type === "fs.write_document").length).toBe(1);
  });

  it("14. Parallel separateDir strips trailing dots and slashes cleanly (no /./ in branch paths)", () => {
    const plan = decomposeTask(
      "Run 2 parallel subtasks: A. Research topic alpha B. Research topic beta. Save each result in a separate file under temp_planner_fix_tests/parallel/. Merge into temp_planner_fix_tests/merged.md."
    );
    const branchWrites = plan.actions.filter(
      (a) => a.type === "fs.write_document" && String(a.params.fileName).includes("parallel")
    );
    expect(branchWrites.length).toBe(2);
    for (const w of branchWrites) {
      expect(String(w.params.fileName)).not.toContain("/./");
      expect(String(w.params.fileName)).toMatch(/^temp_planner_fix_tests\/parallel\/[ab]_/);
    }
  });

  it("15. Constraint clauses ('Use official sources', 'Report elapsed time') and duplicate verify_file are deduplicated", () => {
    const plan = decomposeTask(
      "Research official documentation for Alpha, Beta, and Gamma. Compare how they handle tasks and recovery. Use official sources and include source links for each claim. Save the report to temp_planner_fix_tests/r1.md. Reopen the saved file, verify its contents and source links, and report the total elapsed time."
    );
    expect(plan.actions.some((a) => a.type === "task.execute_step")).toBe(false);
    expect(plan.actions.filter((a) => a.type === "fs.verify_file").length).toBe(1);
    expect(plan.actions.filter((a) => a.type === "fs.write_document").length).toBe(1);
  });

  it("16. extractiveSummarizer produces structured Markdown with comparison table and exact source links", async () => {
    const tabSource = [
      "### Tab 1: Alpha Docs",
      "URL: https://alpha.example.dev/docs",
      "Headings: Workflows | Recovery",
      "Alpha supports durable DAG retries and checkpointing.",
      "",
      "### Tab 2: Beta Docs",
      "URL: https://beta.example.dev/docs",
      "Headings: Browser | Agents",
      "Beta runs isolated CDP sessions with bounded memory.",
    ].join("\n");

    const md = await extractiveSummarizer("Create a comparison table of workflow patterns", tabSource);
    expect(md).toContain("## Comparison Table");
    expect(md).toContain("https://alpha.example.dev/docs");
    expect(md).toContain("https://beta.example.dev/docs");
    expect(md).toContain("## Verified Source Links");
  });

  it("17. ensureSourceLinksPreserved strips dangling cutoff bullets and appends real source URLs when LLM omits them", () => {
    const rawLlm = "### Comparison\n- Tool A supports workflows.\n\n### Conclusion\n-";
    const source = "1. Tool A\nURL: https://toola.example.dev/docs\n2. Tool B\nURL: https://toolb.example.dev/docs";
    const fixed = ensureSourceLinksPreserved(rawLlm, source);
    expect(fixed).not.toMatch(/### Conclusion\s*\n-$/);
    expect(fixed).toContain("## Verified Source Links");
    expect(fixed).toContain("https://toola.example.dev/docs");
    expect(fixed).toContain("https://toolb.example.dev/docs");
  });
});
