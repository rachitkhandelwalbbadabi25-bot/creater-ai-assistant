// ════════════════════════════════════════════════════════════════════════════════
// tests/evolutionProactiveThinking.test.ts
// Regression suite for:
//   1. Self-Evolution SQLite Procedural Playbook (learned_lessons + skill promotion)
//   2. Self-Optimizer real persistence (no fake console.log stubs)
//   3. Universal Deep Thinking (ToolsAgent failure reflection + backtracking)
//   4. Live Proactive Feed API (/api/proactive GET + POST)
// ════════════════════════════════════════════════════════════════════════════════

import { describe, it, expect, spyOn, afterEach, beforeAll, afterAll } from "bun:test";
import { initDatabase, getDB } from "../src/memory/db.js";
import {
  recordExecutionLesson,
  retrieveRelevantLessons,
  formatLessonsForPrompt,
  getSkillPromotionCandidates,
  promoteLessonToSkill,
} from "../src/intelligence/proceduralMemory.js";
import { runOptimizationCycle, approveSuggestion } from "../src/intelligence/selfOptimizer.js";
import { recordExperience, clearExperiences } from "../src/intelligence/experienceMemory.js";
import { runToolsAgent } from "../src/agents/toolsAgent.js";
import * as llmClient from "../src/llm/client.js";
import { GET as proactiveGET, POST as proactivePOST } from "../src/web/app/api/proactive/route.js";
import { classifyRuntimeMode } from "../src/runtime/RuntimeModeClassifier.js";
import { processMessage } from "../src/graph/supervisor.js";

const TEST_DOMAIN_PREFIX = "qa_evo_test_";
const createdSkillIds: string[] = [];

function cleanupTestRows() {
  try {
    const db = getDB();
    db.prepare("DELETE FROM learned_lessons WHERE domain LIKE ?").run(`${TEST_DOMAIN_PREFIX}%`);
    db.prepare("DELETE FROM learned_lessons WHERE task_pattern LIKE ?").run("%qa_evo_sentinel%");
    for (const skillId of createdSkillIds) {
      db.prepare("DELETE FROM skills WHERE id = ?").run(skillId);
    }
    db.prepare("DELETE FROM skills WHERE id LIKE ?").run(`learned_${TEST_DOMAIN_PREFIX}%`);
  } catch {
    /* ignore cleanup failures */
  }
}

describe("Self-Evolution, Universal Deep Thinking & Live Proactive Feed", () => {
  const spies: Array<{ mockRestore: () => void }> = [];

  beforeAll(() => {
    initDatabase();
    cleanupTestRows();
  });

  afterEach(() => {
    while (spies.length > 0) {
      spies.pop()?.mockRestore();
    }
  });

  afterAll(() => {
    cleanupTestRows();
    clearExperiences();
  });

  it("[REAL] 1. Persists learned lessons in SQLite, retrieves relevant matches, and caps prompt block <= 480 chars", () => {
    const domain = `${TEST_DOMAIN_PREFIX}browser_dm`;
    const first = recordExecutionLesson({
      domain,
      taskPattern: "qa_evo_sentinel message individual recipient on social site",
      strategy: "Search recipient, strictly select 1-on-1 individual chat row, then type into compose box",
      mistakeToAvoid: "Do not open multi-person group threads when messaging one person",
      success: true,
      toolName: "browser.autonomous_web_task",
    });

    expect(first).not.toBeNull();
    expect(first!.successCount).toBe(1);

    // Second success on same pattern should increment success_count and raise confidence
    const second = recordExecutionLesson({
      domain,
      taskPattern: "qa_evo_sentinel message individual recipient on social site",
      strategy: "Search recipient, strictly select 1-on-1 individual chat row, then type into compose box",
      success: true,
      toolName: "browser.autonomous_web_task",
    });

    expect(second).not.toBeNull();
    expect(second!.successCount).toBeGreaterThanOrEqual(2);

    const retrieved = retrieveRelevantLessons("qa_evo_sentinel message recipient", domain, 3);
    expect(retrieved.length).toBeGreaterThanOrEqual(1);
    expect(retrieved[0]!.strategy).toContain("1-on-1 individual chat");

    const promptBlock = formatLessonsForPrompt(retrieved);
    expect(promptBlock).toContain("LEARNED EXPERIENCE");
    expect(promptBlock.length).toBeLessThanOrEqual(480);
  });

  it("[REAL] 2. Promotes proven learned lessons (success >= 2) into real SQLite skills table", async () => {
    const domain = `${TEST_DOMAIN_PREFIX}promo_workflow`;
    const pattern = "qa_evo_sentinel generate html summary and save cleanly";
    recordExecutionLesson({
      domain,
      taskPattern: pattern,
      strategy: "Generate full HTML document and save via fs.write_document",
      success: true,
      toolName: "fs.write_document",
    });
    const lesson = recordExecutionLesson({
      domain,
      taskPattern: pattern,
      strategy: "Generate full HTML document and save via fs.write_document",
      success: true,
      toolName: "fs.write_document",
    });

    expect(lesson).not.toBeNull();
    const candidates = getSkillPromotionCandidates(20);
    expect(candidates.some((c) => c.id === lesson!.id)).toBe(true);

    const promoted = await promoteLessonToSkill(lesson!.id);
    expect(promoted.success).toBe(true);
    expect(promoted.skillName).toBeTruthy();
    const expectedSkillId = `skill_${lesson!.id}`;
    createdSkillIds.push(expectedSkillId);

    const db = getDB();
    const row = db.prepare("SELECT id, name FROM skills WHERE id = ?").get(expectedSkillId) as
      | { id: string; name: string }
      | undefined;
    expect(row).toBeDefined();
    expect(row!.name).toBe(promoted.skillName!);

    // Should no longer appear in unpromoted candidates
    const candidatesAfter = getSkillPromotionCandidates(20);
    expect(candidatesAfter.some((c) => c.id === lesson!.id)).toBe(false);
  });

  it("[REAL] 3. SelfOptimizer persists genuine optimization lessons into SQLite instead of console.log stubs", async () => {
    clearExperiences();
    const reliableTool = `${TEST_DOMAIN_PREFIX}reliable_tool`;
    const failingTool = `${TEST_DOMAIN_PREFIX}flaky_tool`;
    for (let i = 0; i < 5; i++) {
      recordExperience({
        toolName: reliableTool,
        success: true,
        details: { ok: true },
      });
    }
    for (let i = 0; i < 4; i++) {
      recordExperience({
        toolName: failingTool,
        success: false,
        details: { error: "qa_evo_sentinel timeout error" },
      });
    }

    // First cycle auto-applies low-risk reliableTool and queues medium-risk failingTool
    const firstCycle = await runOptimizationCycle();
    expect(firstCycle.applied.includes(`enable-cache-${reliableTool}`)).toBe(true);
    expect(firstCycle.pendingUserApproval.includes(`cleanup-${failingTool}`)).toBe(true);

    // Approve medium-risk failure guard and verify it persists mistake_to_avoid into SQLite
    approveSuggestion(`cleanup-${failingTool}`);
    const secondCycle = await runOptimizationCycle();
    expect(secondCycle.applied.includes(`cleanup-${failingTool}`)).toBe(true);

    const db = getDB();
    const savedReliable = db
      .prepare("SELECT * FROM learned_lessons WHERE domain = ?")
      .all(reliableTool) as Array<{ strategy: string }>;
    const savedFailure = db
      .prepare("SELECT * FROM learned_lessons WHERE domain = ?")
      .all(failingTool) as Array<{ mistake_to_avoid: string; strategy: string }>;
    expect(savedReliable.length).toBeGreaterThanOrEqual(1);
    expect(savedFailure.length).toBeGreaterThanOrEqual(1);
    expect(savedFailure[0]!.mistake_to_avoid.length).toBeGreaterThan(5);
  });

  it("[MOCKED] 4. ToolsAgent injects reflection cue on tool failure and switches to a recovery tool", async () => {
    let iter = 0;
    let sawReflectionCue = false;

    const toolSpy = spyOn(llmClient, "chatWithTools").mockImplementation(async (opts) => {
      iter++;
      if (iter === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "t1", name: "open_app", arguments: { app: "nonexistent_web_app" } }],
        };
      }
      if (iter === 2) {
        sawReflectionCue = opts.messages.some(
          (m) => m.role === "tool" && m.content.includes("reflection") && m.content.includes("do NOT repeat")
        );
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "t2", name: "open_website", arguments: { url_or_site: "https://example.com" } }],
        };
      }
      return {
        content: "Opened the site directly in Chrome after desktop app fallback failed.",
        finishReason: "stop",
        toolCalls: [],
      };
    });
    spies.push(toolSpy);

    const result = await runToolsAgent({
      input: "open example app",
      channel: "web",
      sessionId: "test_reflection_session",
      toolExecutor: async (name) => {
        if (name === "open_app") {
          return { success: false, output: "", error: "Desktop app not installed" };
        }
        return { success: true, output: "Opened https://example.com in Chrome" };
      },
    });

    expect(sawReflectionCue).toBe(true);
    expect(result.success).toBe(true);
    expect(result.toolsUsed.map((t) => t.name)).toEqual(["open_app", "open_website"]);
    expect(result.response).toContain("Chrome");
  });

  it("[REAL] 5. Live Proactive API (/api/proactive GET + POST) returns real stats & supports actions", async () => {
    const getRes = await proactiveGET();
    expect(getRes.status).toBe(200);
    const body = (await getRes.json()) as {
      success: boolean;
      items: unknown[];
      stats: { learnedLessonsCount: number; skillCandidatesCount: number; activeRemindersCount: number };
    };
    expect(body.success).toBe(true);
    expect(Array.isArray(body.items)).toBe(true);
    expect(typeof body.stats.learnedLessonsCount).toBe("number");
    expect(body.stats.learnedLessonsCount).toBeGreaterThanOrEqual(1);

    const postReq = new Request("http://localhost:3010/api/proactive", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "run_optimizer" }),
    });
    const postRes = await proactivePOST(postReq);
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { success: boolean; applied: number };
    expect(postBody.success).toBe(true);
    expect(typeof postBody.applied).toBe("number");
  });

  it("[REAL] 6. Assistant self-questions with 'now' are NEVER hijacked to Google Search and return live Self-Evolution skills", async () => {
    const prompts = [
      "tell me your self evolution skills now",
      "tell me about your self evolution skills now",
      "show me your self evolution skills now",
      "what are your learned skills now",
    ];
    for (const p of prompts) {
      const cls = classifyRuntimeMode(p);
      expect(cls.mode).not.toBe("execution");
      expect(cls.executionSource).not.toBe("semantic-search");
    }

    const reply = await processMessage(
      "tell me your self evolution skills now",
      "web",
      "test_self_evo_query_session"
    );
    expect(reply).not.toContain("Searching Google");
    expect(reply).toContain("Self-Evolution");
    expect(reply).toContain("Learned Playbook Lessons");
  });
});
