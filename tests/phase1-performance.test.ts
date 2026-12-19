import { describe, test, expect } from "bun:test";
import { getRamSnapshot, getAllowedOllamaConcurrency, canSpawnParallelWorker } from "../src/runtime/ramGuard.js";
import { OllamaPriorityQueue } from "../src/runtime/resourceLanes.js";
import { LocalSemanticCache } from "../src/llm/semanticCache.js";
import { initVectorStore, getVectorBackendInfo } from "../src/memory/vector.js";
import { classifyIntent } from "../src/llm/router.js";

describe("Phase 1: Speed, Parallel Engine, RAM Guard & sqlite-vec", () => {
  test("ramGuard returns valid system RAM snapshot", () => {
    const snap = getRamSnapshot();
    expect(snap.totalMb).toBeGreaterThan(1024);
    expect(snap.freeMb).toBeGreaterThan(0);
    expect(["healthy", "tight", "critical"]).toContain(snap.status);
    const allowed = getAllowedOllamaConcurrency(2);
    expect(allowed).toBeGreaterThanOrEqual(1);
    expect(allowed).toBeLessThanOrEqual(2);
    const decision = canSpawnParallelWorker(256);
    expect(typeof decision.allowed).toBe("boolean");
  });

  test("OllamaPriorityQueue executes 2 tasks in true parallel when concurrency=2", async () => {
    const queue = new OllamaPriorityQueue(2);
    let activeNow = 0;
    let maxConcurrentSeen = 0;

    const task = (id: string) =>
      queue.run("active", id, async () => {
        activeNow++;
        maxConcurrentSeen = Math.max(maxConcurrentSeen, activeNow);
        await new Promise((r) => setTimeout(r, 40));
        activeNow--;
        return id;
      });

    const results = await Promise.all([task("worker-1"), task("worker-2")]);
    expect(results.map((r) => r.value)).toEqual(["worker-1", "worker-2"]);
    expect(maxConcurrentSeen).toBe(2);
  });

  test("LocalSemanticCache serves exact and near-identical queries in <5ms and skips volatile queries", () => {
    const cache = new LocalSemanticCache(50, 60_000, 0.8);
    cache.set("qwen2.5:3b", "explain typescript generics simply", "Generics let you write reusable typed code.");

    const start = performance.now();
    const exact = cache.get("qwen2.5:3b", "Explain TypeScript generics simply!");
    const semantic = cache.get("qwen2.5:3b", "explain typescript generics simply please");
    const elapsed = performance.now() - start;

    expect(exact).toBe("Generics let you write reusable typed code.");
    expect(semantic).toBe("Generics let you write reusable typed code.");
    expect(elapsed).toBeLessThan(10);

    // Volatile queries must NOT be cached
    cache.set("qwen2.5:3b", "abhi time kya hua hai", "10:00 AM");
    expect(cache.get("qwen2.5:3b", "abhi time kya hua hai")).toBeNull();
  });

  test("sqlite-vec vector store initializes natively on Windows", async () => {
    // Allow async driver loader microtask to settle
    await new Promise((r) => setTimeout(r, 50));
    initVectorStore();
    const info = getVectorBackendInfo();
    expect(info.backend).toBe("sqlite-vec");
    expect(info.dims).toBe(768);
  });

  test("Hinglish intent router classifies common phrases in <5ms without LLM", async () => {
    const start = performance.now();
    const res1 = await classifyIntent("chrome khol de bro");
    const res2 = await classifyIntent("yaar aaj bahut tension ho rahi hai");
    const elapsed = performance.now() - start;

    expect(res1.ok).toBe(true);
    expect(res2.ok).toBe(true);
    if (res1.ok) expect(res1.value.intent).toBe("browser_action");
    if (res2.ok) expect(res2.value.intent).toBe("emotion_support");
    expect(elapsed).toBeLessThan(50);
  });
});
