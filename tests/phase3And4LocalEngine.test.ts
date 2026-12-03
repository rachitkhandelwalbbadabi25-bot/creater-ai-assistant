import { afterAll, describe, expect, test } from "bun:test";
import { advancedCuaEngine } from "../src/cua/cuaEngine.js";
import { shutdownDesktopWorker } from "../src/tools/laptop/desktopControl.js";
import { tryDeterministicDagPlan, DAG_PLAN_JSON_SCHEMA } from "../src/workflow/dagPlanner.js";
import { validateDag } from "../src/workflow/dagEvaluator.js";
import type { Workflow, WorkflowStep } from "../src/workflow/types.js";
import {
  recordSemanticSkill,
  findSemanticSkill,
  compileSkillReplayBatch,
} from "../src/intelligence/semanticSkillReplay.js";
import type { DomSnapshot } from "../src/mcp/browser/domIndexer.js";

describe("Phase 3 & 4: Batch CUA, Schema DAG Planner & 0-LLM Skill Replay", () => {
  afterAll(async () => {
    await shutdownDesktopWorker();
  });

  test("Phase 3: CUA executeBatch executes wait steps cleanly and respects policy", async () => {
    const res = await advancedCuaEngine.executeBatch([
      { action: "wait", input: { ms: 20 } },
      { action: "wait", input: { ms: 20 } },
    ]);
    expect(res.success).toBe(true);
    expect(res.completed).toBe(2);
    expect(res.total).toBe(2);
  }, 15000);

  test("Phase 4: tryDeterministicDagPlan compiles compound Hinglish prompt into parallel DAG", () => {
    const goal =
      "git status check kar, internshala pe react internship search kar, aur summary report.md mein save kar";
    const plan = tryDeterministicDagPlan(goal);

    expect(plan).not.toBeNull();
    expect(plan!.source).toBe("deterministic");
    expect(plan!.workflowParams.steps.length).toBe(3);
    expect(plan!.parallelRoots).toBe(2);
    expect(plan!.lanesUsed).toContain("native_io");
    expect(plan!.lanesUsed).toContain("browser");

    const [s1, s2, s3] = plan!.workflowParams.steps;
    expect(s1!.input.toolId).toBe("git.status");
    expect(s1!.dependsOn).toEqual([]);
    expect(s2!.input.toolId).toBe("browser.autonomous_act");
    expect(s2!.dependsOn).toEqual([]);
    expect(s3!.input.toolId).toBe("fs.write_file");
    expect(s3!.dependsOn).toEqual(["s1", "s2"]);

    // Verify DAG passes Phase 6.5 cycle/dependency validation without throwing
    const wf: Workflow = {
      id: "wf_dag_test",
      name: plan!.workflowParams.name,
      status: "PENDING",
      currentStepIndex: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      steps: plan!.workflowParams.steps.map(
        (s, idx): WorkflowStep => ({
          id: s.id || `s${idx + 1}`,
          name: s.name,
          type: s.type,
          status: "PENDING",
          input: s.input,
          dependsOn: s.dependsOn,
          retryCount: 0,
          metadata: s.metadata,
        })
      ),
    };
    expect(() => validateDag(wf)).not.toThrow();
    expect(DAG_PLAN_JSON_SCHEMA.type).toBe("object");
  });

  test("Phase 4: Semantic Skill Replay resolves changed refs with 0 LLM calls and detects layout drift", () => {
    const uniqueDomain = `test-portal-${Date.now()}.example.com`;
    const saved = recordSemanticSkill({
      domain: uniqueDomain,
      goal: "apply for frontend internship",
      startUrl: `https://${uniqueDomain}/apply`,
      steps: [
        { action: "fill", role: "textbox", label: "Full Name", valueKey: "name" },
        { action: "fill", role: "textbox", label: "Email Address", valueKey: "email" },
        { action: "select", role: "combobox", label: "Country", valueKey: "country" },
        { action: "click", role: "button", label: "Submit Application" },
      ],
    });
    expect(saved).not.toBeNull();

    const found = findSemanticSkill(`https://${uniqueDomain}/apply`, "apply for frontend internship");
    expect(found).not.toBeNull();
    expect(found!.steps.length).toBe(4);

    // Live page has DIFFERENT ref numbers (@e10, @e14, @e20, @e25) — semantic replay still resolves them!
    const liveSnapshot: DomSnapshot = {
      url: `https://${uniqueDomain}/apply`,
      title: "Apply",
      source: "cdp_axtree",
      challenge: { detected: false },
      formattedTree: "",
      compactTree: "",
      elements: [
        { ref: "@e10", tag: "input", role: "textbox", name: "Full Name", value: "" },
        { ref: "@e14", tag: "input", role: "textbox", name: "Email Address", value: "" },
        { ref: "@e20", tag: "select", role: "combobox", name: "Country", options: ["India", "USA"] },
        { ref: "@e25", tag: "button", role: "button", name: "Submit Application" },
      ],
    };

    const compiled = compileSkillReplayBatch(found!, liveSnapshot, {
      name: "Rachit",
      email: "rachit@example.com",
      country: "India",
    });

    expect(compiled.canReplay).toBe(true);
    expect(compiled.actions.map((a) => `${a.action}:${a.target}`)).toEqual([
      "fill:@e10",
      "fill:@e14",
      "select:@e20",
      "click:@e25",
    ]);

    // If website layout changes and Submit button is removed -> graceful fallback to local LLM
    const driftedSnapshot: DomSnapshot = {
      ...liveSnapshot,
      elements: liveSnapshot.elements.slice(0, 3),
    };
    const drifted = compileSkillReplayBatch(found!, driftedSnapshot, {
      name: "Rachit",
      email: "rachit@example.com",
      country: "India",
    });
    expect(drifted.canReplay).toBe(false);
    expect(drifted.missingLabel).toBe("Submit Application");
  });
});
