import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { getProjectRoot, PROJECT_ROOT } from "../src/config/index.js";
import {
  createDirectory,
  readFileContent,
  resolveWorkspacePath,
  writeFileContent,
} from "../src/tools/laptop/fileSystem.js";
import { db, initDatabase } from "../src/memory/db.js";
import { findMatchingSkill } from "../src/skills/manager.js";
import { promoteLessonToSkill, recordExecutionLesson } from "../src/intelligence/proceduralMemory.js";
import { browserSessionManager } from "../src/mcp/browser/sessionManager.js";
import { extractMultiEntitySubQueries, performWebSearch } from "../src/tools/external/webSearch.js";
import { OllamaPriorityQueue } from "../src/runtime/resourceLanes.js";
import { validateCommand } from "../src/tools/safety.js";
import { executeCommand } from "../src/tools/laptop/executor.js";

const tempDirsToClean: string[] = [];

afterAll(async () => {
  for (const dir of tempDirsToClean) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
  await browserSessionManager.cleanupAll().catch(() => {});
});

describe("Benchmark Fix Core (Fix Groups 1 & 3)", () => {
  test("getProjectRoot and resolveWorkspacePath anchor to repo root even when cwd is src/web", () => {
    const webDir = path.join(PROJECT_ROOT, "src", "web");
    const resolvedRoot = getProjectRoot(webDir);
    expect(resolvedRoot).toBe(PROJECT_ROOT);
    expect(fs.existsSync(path.join(resolvedRoot, "src", "graph", "supervisor.ts"))).toBe(true);

    const originalCwd = process.cwd();
    try {
      process.chdir(webDir);
      const rel = resolveWorkspacePath("benchmark/sample_output.md");
      expect(rel).toBe(path.join(PROJECT_ROOT, "benchmark", "sample_output.md"));
      expect(rel.toLowerCase()).not.toContain(path.join("src", "web", "benchmark").toLowerCase());

      const absPath = path.join(os.tmpdir(), "creater_abs_test.txt");
      expect(resolveWorkspacePath(absPath)).toBe(path.resolve(absPath));
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("createDirectory and writeFileContent return structured objects instead of void", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "creater-fs-core-"));
    tempDirsToClean.push(baseDir);

    const subDir = path.join(baseDir, "nested", "project");
    const dirRes = await createDirectory(subDir);
    expect(dirRes).toEqual({ success: true, path: path.resolve(subDir) });
    expect(fs.existsSync(subDir)).toBe(true);

    const filePath = path.join(subDir, "notes.md");
    const payload = "# Structured FS Test\nHello Creater AI";
    const writeRes = await writeFileContent(filePath, payload);
    expect(writeRes.success).toBe(true);
    expect(writeRes.path).toBe(path.resolve(filePath));
    expect(writeRes.bytesWritten).toBe(Buffer.byteLength(payload, "utf-8"));

    const readBack = await readFileContent(filePath);
    expect(readBack).toBe(payload);
  });

  test("findMatchingSkill ignores learned_browser_* and placeholder/localhost skills on complex prompts", () => {
    initDatabase();
    const staleSkillId = `skill_test_learned_browser_${Date.now()}`;
    const staleSkillName = `learned_browser_test_${Date.now().toString(36)}`;
    const validLearnedId = `skill_test_learned_valid_${Date.now()}`;
    const validLearnedName = `learned_workflow_test_${Date.now().toString(36)}`;

    try {
      // 1. Insert a stale localhost / bare-domain learned skill (mimicking RC-1)
      db.prepare(
        `INSERT OR REPLACE INTO skills (id, name, description, trigger_patterns, steps, usage_count)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(
        staleSkillId,
        staleSkillName,
        "Auto-evolved skill from 2 verified run(s): Executed verified chain: browser.navigate -> browser.extract",
        JSON.stringify(["open http://127.0.0.1:57797/test", "browser"]),
        JSON.stringify(["Executed verified chain: open http://127.0.0.1:57797/test"]),
        3
      );

      // 2. Insert a non-placeholder learned skill with a multi-word trigger
      db.prepare(
        `INSERT OR REPLACE INTO skills (id, name, description, trigger_patterns, steps, usage_count)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(
        validLearnedId,
        validLearnedName,
        "Auto-evolved workflow skill",
        JSON.stringify(["export weekly metrics summary report", "browser"]),
        JSON.stringify(["Collect metrics and write markdown report"]),
        2
      );

      // Complex multi-sentence prompt mentioning "browser" must NOT be hijacked by either learned skill
      const complexPrompt =
        "Research how modern AI agents coordinate multi-step tasks, use browser tools, recover from errors, and save a comparison report.";
      expect(findMatchingSkill(complexPrompt)).toBeNull();

      // Explicit /skill invocation still resolves the learned skill by name
      const explicit = findMatchingSkill(`/skill ${validLearnedName}`);
      expect(explicit?.name).toBe(validLearnedName);

      // Near-exact full-sentence match (>=12 chars, >=50% word coverage) matches valid learned skill
      const nearExact = findMatchingSkill("please export weekly metrics summary report");
      expect(nearExact?.name).toBe(validLearnedName);
    } finally {
      db.prepare("DELETE FROM skills WHERE id IN (?, ?)").run(staleSkillId, validLearnedId);
    }
  });

  test("promoteLessonToSkill blocks localhost/<url> lessons and never registers bare domain as trigger", async () => {
    initDatabase();
    const uniqueSuffix = Date.now().toString(36);
    const createdLessonIds: string[] = [];
    const createdSkillIds: string[] = [];

    try {
      const badLesson = recordExecutionLesson({
        domain: "browser",
        taskPattern: `open http://127.0.0.1:54321/demo-${uniqueSuffix}`,
        strategy: "Navigate to http://127.0.0.1:54321/demo and click submit",
        success: true,
      });
      expect(badLesson).not.toBeNull();
      createdLessonIds.push(badLesson!.id);

      const badPromo = await promoteLessonToSkill(badLesson!.id);
      expect(badPromo.success).toBe(false);

      const goodLesson = recordExecutionLesson({
        domain: "workflow",
        taskPattern: `compile release changelog summary ${uniqueSuffix}`,
        strategy: "Read git commits since last tag and format markdown changelog",
        success: true,
      });
      expect(goodLesson).not.toBeNull();
      createdLessonIds.push(goodLesson!.id);
      createdSkillIds.push(`skill_${goodLesson!.id}`);

      const goodPromo = await promoteLessonToSkill(goodLesson!.id);
      expect(goodPromo.success).toBe(true);

      const row = db
        .prepare("SELECT trigger_patterns FROM skills WHERE id = ?")
        .get(`skill_${goodLesson!.id}`) as { trigger_patterns: string } | undefined;
      expect(row).toBeDefined();
      const triggers = JSON.parse(row!.trigger_patterns) as string[];
      expect(triggers).not.toContain("workflow");
      expect(triggers).not.toContain("browser");
      expect(triggers.length).toBe(1);
    } finally {
      for (const id of createdSkillIds) {
        db.prepare("DELETE FROM skills WHERE id = ?").run(id);
      }
      for (const id of createdLessonIds) {
        db.prepare("DELETE FROM learned_lessons WHERE id = ?").run(id);
      }
    }
  });

  test("browserSessionManager.openAndExtractTabs extracts multiple isolated tabs concurrently and closes them", async () => {
    const url1 =
      "data:text/html," +
      encodeURIComponent(
        "<html><head><title>Doc Alpha</title></head><body><main><h1>Alpha Architecture</h1><h2>Loop Design</h2><p>Alpha uses a deterministic execution loop with isolated tabs.</p></main></body></html>"
      );
    const url2 =
      "data:text/html," +
      encodeURIComponent(
        "<html><head><title>Doc Beta</title></head><body><article><h1>Beta Workflow</h1><h2>Recovery</h2><p>Beta provides structured fallback branches and checkpoints.</p></article></body></html>"
      );

    const res = await browserSessionManager.openAndExtractTabs([url1, url2], {
      concurrency: 2,
      timeoutMs: 10000,
    });

    expect(res.tabsOpened).toBe(2);
    expect(res.results.length).toBe(2);

    expect(res.results[0]?.ok).toBe(true);
    expect(res.results[0]?.title).toBe("Doc Alpha");
    expect(res.results[0]?.headings).toContain("Alpha Architecture");
    expect(res.results[0]?.textSnippet).toContain("deterministic execution loop");

    expect(res.results[1]?.ok).toBe(true);
    expect(res.results[1]?.title).toBe("Doc Beta");
    expect(res.results[1]?.headings).toContain("Beta Workflow");
    expect(res.results[1]?.textSnippet).toContain("structured fallback branches");

    // Verify temporary tabs were closed cleanly
    expect(browserSessionManager.getPage(res.results[0]!.tabId)).toBeUndefined();
    expect(browserSessionManager.getPage(res.results[1]!.tabId)).toBeUndefined();
  }, 30000);

  test("performWebSearch resolves GitHub official repos/homepages and fetches clean HTTP-200 excerpts", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes("html.duckduckgo.com")) {
        return new Response("<html><body></body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (url.includes("en.wikipedia.org")) {
        return new Response(JSON.stringify({ query: { search: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("api.github.com/search/repositories")) {
        return new Response(
          JSON.stringify({
            items: [
              {
                full_name: "acme/agent-runtime",
                html_url: "https://github.com/acme/agent-runtime",
                description: "Modular multi-agent workflow runtime with browser tools",
                homepage: "https://docs.acme-agent.example/overview",
                stargazers_count: 1420,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url === "https://docs.acme-agent.example/overview") {
        return new Response(
          "<html><head><title>Acme Agent Docs</title></head><body><main><h1>Overview</h1><p>Acme Agent Runtime executes DAG plans with strict postcondition verification.</p></main></body></html>",
          { status: 200, headers: { "content-type": "text/html" } }
        );
      }
      if (url === "https://github.com/acme/agent-runtime") {
        return new Response(
          "<html><head><title>acme/agent-runtime</title></head><body><article><h1>agent-runtime</h1><p>Open-source agent orchestration engine.</p></article></body></html>",
          { status: 200, headers: { "content-type": "text/html" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    try {
      const response = await performWebSearch("acme agent runtime official docs", 5);
      expect(response.success).toBe(true);
      expect(response.results.length).toBeGreaterThanOrEqual(2);

      const docsItem = response.results.find((r) => r.url === "https://docs.acme-agent.example/overview");
      expect(docsItem).toBeDefined();
      expect(docsItem?.httpStatus).toBe(200);
      expect(docsItem?.excerpt).toContain("strict postcondition verification");

      const ghItem = response.results.find((r) => r.url === "https://github.com/acme/agent-runtime");
      expect(ghItem).toBeDefined();
      expect(ghItem?.source).toBe("github");
      expect(response.text).toContain("https://docs.acme-agent.example/overview");
      expect(response.text).toContain("Excerpt:");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("OllamaPriorityQueue removes aborted queued requests immediately without starving subsequent tasks", async () => {
    const queue = new OllamaPriorityQueue();
    let releaseFirst!: () => void;
    const firstHold = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const firstPromise = queue.run("active", "task-1", async () => {
      await firstHold;
      return "first-done";
    });

    const controller = new AbortController();
    const abortedPromise = queue.run(
      "active",
      "task-aborted",
      async () => "should-not-run",
      controller.signal
    );

    const thirdPromise = queue.run("active", "task-3", async () => "third-done");

    expect(queue.getStats().queued).toBe(2);

    controller.abort();
    await expect(abortedPromise).rejects.toThrow(/aborted/i);

    // Aborted waiter should have been spliced out immediately
    expect(queue.getStats().queued).toBe(1);

    releaseFirst();
    const [firstRes, thirdRes] = await Promise.all([firstPromise, thirdPromise]);
    expect(firstRes.value).toBe("first-done");
    expect(thirdRes.value).toBe("third-done");
    expect(queue.getStats().busy).toBe(false);
    expect(queue.getStats().queued).toBe(0);
  });

  test("validateCommand and executeCommand allow safe local validation commands under strict mode while blocking chaining", async () => {
    const bunCheck = validateCommand("bun --version");
    expect(bunCheck.allowed).toBe(true);
    expect(bunCheck.requiresConfirmation).toBe(false);

    const tscCheck = validateCommand('bunx tsc --noEmit -p "d:\\creater-ai-assistant\\tsconfig.json"');
    expect(tscCheck.allowed).toBe(true);
    expect(tscCheck.requiresConfirmation).toBe(false);

    const scriptCheck = validateCommand('bun "d:\\creater-ai-assistant\\benchmark\\proj\\index.ts"');
    expect(scriptCheck.allowed).toBe(true);
    expect(scriptCheck.requiresConfirmation).toBe(false);

    // Chaining must still require confirmation in strict mode
    const chainedCheck = validateCommand("bun --version && whoami");
    expect(chainedCheck.requiresConfirmation).toBe(true);

    // Real (non-mocked) execution under default SAFETY_MODE="strict"
    const execRes = await executeCommand("bun --version");
    expect(execRes.exitCode).toBe(0);
    expect(execRes.stdout.trim().length).toBeGreaterThan(0);
  });

  test("performWebSearch splits multi-entity documentation queries and retrieves real authoritative URLs", async () => {
    const subQueries = extractMultiEntitySubQueries(
      "official documentation for TypeScript, Playwright, and Zod"
    );
    expect(subQueries).toEqual([
      "TypeScript official documentation",
      "Playwright official documentation",
      "Zod official documentation",
    ]);

    // Real (non-mocked) multi-entity web search
    const liveRes = await performWebSearch(
      "official documentation for TypeScript, Playwright, and Zod",
      6
    );
    expect(liveRes.success).toBe(true);
    expect(liveRes.results.length).toBeGreaterThanOrEqual(3);
    expect(liveRes.results.some((r) => r.url.startsWith("https://"))).toBe(true);
    expect(liveRes.text).toContain("https://");
  }, 30000);
});
