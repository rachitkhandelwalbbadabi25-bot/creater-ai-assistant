import { describe, expect, test } from "bun:test";
import {
  OllamaPriorityQueue,
  BrowserLanes,
  DesktopLease,
  BoundedSemaphore,
} from "../src/runtime/resourceLanes.js";
import { resolveOptimalLocalThreads, buildLocalOllamaOptions } from "../src/llm/ollama.js";

describe("Phase 1: ResourceLanes & Local Ollama Optimization", () => {
  test("OllamaPriorityQueue lets P0 interactive jump ahead of P2 background", async () => {
    const queue = new OllamaPriorityQueue();
    const order: string[] = [];

    let releaseBlocker!: () => void;
    const blocker = queue.run("active", "initial", async () => {
      order.push("initial-start");
      await new Promise<void>((r) => {
        releaseBlocker = r;
      });
      order.push("initial-end");
    });

    // Wait a tick so blocker holds the queue
    await new Promise((r) => setTimeout(r, 10));

    const p2 = queue.run("background", "bg-1", async () => {
      order.push("bg-1");
      return "bg";
    });
    const p1 = queue.run("active", "active-1", async () => {
      order.push("active-1");
      return "act";
    });
    const p0 = queue.run("interactive", "chat-1", async () => {
      order.push("chat-1");
      return "chat";
    });

    releaseBlocker();
    await Promise.all([blocker, p2, p1, p0]);

    expect(order).toEqual(["initial-start", "initial-end", "chat-1", "active-1", "bg-1"]);
  });

  test("BrowserLanes serializes same tab while running distinct tabs in parallel", async () => {
    const lanes = new BrowserLanes();
    const events: string[] = [];

    const tabA1 = lanes.run("tab-A", async () => {
      events.push("A1-start");
      await new Promise((r) => setTimeout(r, 40));
      events.push("A1-end");
      return "A1";
    });

    const tabB1 = lanes.run("tab-B", async () => {
      events.push("B1-start");
      await new Promise((r) => setTimeout(r, 10));
      events.push("B1-end");
      return "B1";
    });

    const tabA2 = lanes.run("tab-A", async () => {
      events.push("A2-start");
      events.push("A2-end");
      return "A2";
    });

    const results = await Promise.all([tabA1, tabB1, tabA2]);
    expect(results).toEqual(["A1", "B1", "A2"]);

    // B1 must finish before A1 ends (proves cross-tab parallelism)
    expect(events.indexOf("B1-end")).toBeLessThan(events.indexOf("A1-end"));
    // A2 must start strictly after A1 ends (proves per-tab mutual exclusion)
    expect(events.indexOf("A1-end")).toBeLessThan(events.indexOf("A2-start"));
  });

  test("DesktopLease enforces exclusive access and restores clipboard", async () => {
    const lease = new DesktopLease();
    let mockClipboard = "user-original-clip";
    const order: string[] = [];

    const t1 = lease.withLease(
      "task-1",
      async () => {
        order.push("t1-start");
        mockClipboard = "task-1-payload";
        await new Promise((r) => setTimeout(r, 25));
        order.push("t1-end");
      },
      {
        clipboard: {
          read: async () => mockClipboard,
          write: async (text) => {
            mockClipboard = text;
          },
        },
      }
    );

    const t2 = lease.withLease("task-2", async () => {
      order.push(`t2-saw:${mockClipboard}`);
    });

    await Promise.all([t1, t2]);
    expect(order).toEqual(["t1-start", "t1-end", "t2-saw:user-original-clip"]);
    expect(mockClipboard).toBe("user-original-clip");
  });

  test("BoundedSemaphore caps max concurrent native IO work", async () => {
    const sem = new BoundedSemaphore(2);
    let current = 0;
    let maxSeen = 0;

    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        sem.run(async () => {
          current++;
          maxSeen = Math.max(maxSeen, current);
          await new Promise((r) => setTimeout(r, 15));
          current--;
          return i;
        })
      )
    );

    expect(maxSeen).toBe(2);
  });

  test("resolveOptimalLocalThreads & buildLocalOllamaOptions compute sane defaults", () => {
    const threads = resolveOptimalLocalThreads();
    expect(threads).toBeGreaterThanOrEqual(2);
    expect(threads).toBeLessThanOrEqual(8);

    const opts = buildLocalOllamaOptions({ temperature: 0 });
    expect(opts.num_thread).toBe(threads);
    expect(opts.num_ctx).toBe(2048);
    expect(opts.temperature).toBe(0);
  });
});
