import { describe, test, expect } from "bun:test";
import { z } from "zod";
import { runInCodeSandbox } from "../src/tools/codeSandbox.js";
import { extractAndRepairJson, generateStructured } from "../src/llm/structuredOutput.js";
import {
  splitCompoundTasks,
  decomposeAndRunParallel,
  runParallelSwarm,
} from "../src/orchestration/dynamicSwarm.js";

describe("Phase 2: QuickJS Sandbox, Strict Zod Output & Dynamic Parallel Swarm", () => {
  test("QuickJS WASM sandbox executes multi-step JS with INPUT and captures logs safely", async () => {
    const res = await runInCodeSandbox(
      `
      console.log("processing items:", INPUT.items.length);
      const total = INPUT.items.reduce((sum, x) => sum + x.price, 0);
      return { total, count: INPUT.items.length };
      `,
      {
        input: { items: [{ price: 120 }, { price: 80 }, { price: 50 }] },
        timeoutMs: 2000,
      }
    );

    expect(res.ok).toBe(true);
    expect(res.value).toEqual({ total: 250, count: 3 });
    expect(res.logs.length).toBe(1);
    expect(res.logs[0]).toContain("3");
  });

  test("QuickJS WASM sandbox kills infinite loops via timeout interrupt and blocks host process", async () => {
    const loopRes = await runInCodeSandbox("while (true) {}", { timeoutMs: 120 });
    expect(loopRes.ok).toBe(false);
    expect(loopRes.error).toContain("timed out");

    const isoRes = await runInCodeSandbox("return typeof process;");
    expect(isoRes.ok).toBe(true);
    expect(isoRes.value).toBe("undefined");
  });

  test("extractAndRepairJson cleans markdown fences, prose, and trailing commas", () => {
    const noisy = `Haan bro ye raha JSON:\n\`\`\`json\n{ "action": "open_browser", "url": "https://youtube.com", }\n\`\`\``;
    const parsed = extractAndRepairJson(noisy) as { action: string; url: string };
    expect(parsed.action).toBe("open_browser");
    expect(parsed.url).toBe("https://youtube.com");
  });

  test("generateStructured retries once on Zod mismatch and returns valid typed object", async () => {
    const TaskSchema = z.object({
      title: z.string(),
      priority: z.enum(["low", "medium", "high"]),
    });

    let calls = 0;
    const result = await generateStructured({
      schema: TaskSchema,
      schemaHint: '{ "title": string, "priority": "low" | "medium" | "high" }',
      userPrompt: "Create a high priority task to study",
      maxRetries: 1,
      invokeLlm: async () => {
        calls++;
        if (calls === 1) {
          // Simulate small model returning invalid enum on attempt 1
          return '{"title": "Study for exam", "priority": "super_urgent"}';
        }
        return '{"title": "Study for exam", "priority": "high"}';
      },
    });

    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.data).toEqual({ title: "Study for exam", priority: "high" });
  });

  test("splitCompoundTasks splits Hinglish and English compound goals accurately", () => {
    const hinglish = splitCompoundTasks("downloads me latest pdf summarize kar aur git status check kar");
    expect(hinglish.length).toBe(2);
    expect(hinglish[0]).toContain("downloads");
    expect(hinglish[1]).toContain("git status");
  });

  test("decomposeAndRunParallel dynamically spawns specialist agents and runs them in true parallel", async () => {
    const swarmRes = await decomposeAndRunParallel(
      "downloads me latest pdf summarize kar aur git status check kar",
      {
        usesLlm: false,
        maxConcurrency: 2,
        customExecutor: async (task, agent) => {
          await new Promise((r) => setTimeout(r, 60));
          return `${agent.role} handled: ${task}`;
        },
      }
    );

    expect(swarmRes.results.length).toBe(2);
    expect(swarmRes.succeeded).toBe(2);
    expect(swarmRes.failed).toBe(0);
    // Proves parallel execution: wall clock should be noticeably faster than sum of both 60ms tasks
    expect(swarmRes.wallClockMs).toBeLessThan(swarmRes.sumWorkerMs);
    expect(swarmRes.results[0]?.role).toBe("Document & File Analyst");
    expect(swarmRes.results[1]?.role).toBe("Code & Dev Specialist");
  });

  test("runParallelSwarm isolates sibling failures so successful workers still return output", async () => {
    const res = await runParallelSwarm(
      [
        {
          name: "ok-worker",
          role: "Good Worker",
          task: "succeed",
          execute: async () => "all good",
        },
        {
          name: "bad-worker",
          role: "Failing Worker",
          task: "fail",
          execute: async () => {
            throw new Error("simulated crash");
          },
        },
      ],
      { usesLlm: false, maxConcurrency: 2 }
    );

    expect(res.succeeded).toBe(1);
    expect(res.failed).toBe(1);
    expect(res.results[0]?.ok).toBe(true);
    expect(res.results[0]?.output).toBe("all good");
    expect(res.results[1]?.ok).toBe(false);
    expect(res.results[1]?.error).toContain("simulated crash");
  });
});
