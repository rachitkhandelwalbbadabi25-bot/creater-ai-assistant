import { describe, test, expect } from "bun:test";
import {
  executeRoutedIntent,
  parseRoutedIntentJson,
  routeIntentWithQwen,
  stripThinkTags,
} from "../src/llm/qwenIntentRouter.js";

describe("qwen3:4b Structured Intent Router", () => {
  test("1. stripThinkTags removes Qwen3 <think> blocks cleanly", () => {
    const raw = `<think>User wants volume 90</think>\n{"tool":"volume_set","value":90,"confidence":0.96}`;
    expect(stripThinkTags(raw)).toBe(`{"tool":"volume_set","value":90,"confidence":0.96}`);
  });

  test("2. parseRoutedIntentJson enforces strict Zod schema & confidence gate", () => {
    const ok = parseRoutedIntentJson(`{"tool":"volume_set","value":90,"confidence":0.95}`);
    expect(ok).toEqual({ tool: "volume_set", value: 90, confidence: 0.95 });

    // Low confidence falls back to chat
    const lowConf = parseRoutedIntentJson(`{"tool":"volume_set","value":90,"confidence":0.4}`);
    expect(lowConf.tool).toBe("chat");

    // Unknown/hallucinated tool falls back to chat
    const badTool = parseRoutedIntentJson(`{"tool":"delete_windows","confidence":0.99}`);
    expect(badTool).toEqual({ tool: "chat", confidence: 0 });

    // Broken JSON falls back safely to chat
    expect(parseRoutedIntentJson("not json at all")).toEqual({ tool: "chat", confidence: 0 });
  });

  test("3. routeIntentWithQwen sends think:false, format:json, model:qwen3:4b", async () => {
    const captured: { body?: Record<string, unknown> } = {};
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      captured.body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          message: {
            content: `<think>typo detected</think>{"tool":"volume_set","value":90,"confidence":0.97}`,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const intent = await routeIntentWithQwen("increaes vlomume to 90", {
      fetchImpl: mockFetch,
    });
    expect(intent).toEqual({ tool: "volume_set", value: 90, confidence: 0.97 });
    expect(captured.body?.model).toBe("qwen3:4b");
    expect(captured.body?.think).toBe(false);
    expect(captured.body?.format).toBe("json");
    expect(captured.body?.stream).toBe(false);
  });

  test("4. executeRoutedIntent returns handled:false for chat intent", async () => {
    const res = await executeRoutedIntent({ tool: "chat", confidence: 1 });
    expect(res.handled).toBe(false);
  });

  test("5. routeIntentWithQwen fails safe to chat on HTTP error", async () => {
    const mockFetch = (async () => new Response("oops", { status: 500 })) as unknown as typeof fetch;
    const intent = await routeIntentWithQwen("awaaz badhao", { fetchImpl: mockFetch });
    expect(intent).toEqual({ tool: "chat", confidence: 0 });
  });
});
