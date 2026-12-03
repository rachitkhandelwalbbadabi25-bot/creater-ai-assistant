// ════════════════════════════════════════════════════════════════════════════════
// tests/toolsAgent.test.ts — n8n-Style ToolsAgent Suite (UNIT, MOCKED & REAL Ollama)
// ════════════════════════════════════════════════════════════════════════════════

import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { TOOLS_AGENT_SCHEMAS, runToolsAgent } from "../src/agents/toolsAgent.js";
import { processMessage } from "../src/graph/supervisor.js";
import { getPendingActionApproval, clearPendingActionApproval } from "../src/conversation/pendingIntentStore.js";
import * as llmClient from "../src/llm/client.js";

describe("n8n-Style Universal ToolsAgent (Local Ollama Native Tools)", () => {
  const spies: Array<{ mockRestore: () => void }> = [];

  afterEach(() => {
    while (spies.length > 0) {
      spies.pop()?.mockRestore();
    }
  });

  it("[UNIT] 1. Exposes 10 compact, well-formed Super-Tool schemas", () => {
    expect(TOOLS_AGENT_SCHEMAS.length).toBe(10);
    const names = TOOLS_AGENT_SCHEMAS.map((t) => t.function.name);
    expect(names).toEqual([
      "open_website",
      "web_research",
      "youtube_action",
      "open_app",
      "write_and_save_app",
      "browser_task",
      "file_tool",
      "system_tool",
      "reminder_tool",
      "memory_tool",
    ]);
    for (const schema of TOOLS_AGENT_SCHEMAS) {
      expect(schema.type).toBe("function");
      expect(schema.function.description.length).toBeGreaterThan(10);
      expect(schema.function.parameters.type).toBe("object");
    }
  });

  it("[MOCKED] 2. Chains multiple tools across iterations while accumulating scratchpad observations", async () => {
    let callNum = 0;
    const toolSpy = spyOn(llmClient, "chatWithTools").mockImplementation(async (opts) => {
      callNum++;
      if (callNum === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "c1", name: "web_research", arguments: { query: "n8n AI Agent" } }],
        };
      }
      if (callNum === 2) {
        // Verify previous tool observation was appended into scratchpad messages
        const hasObservation = opts.messages.some((m) => m.role === "tool" && m.content.includes("ToolsAgent loop"));
        expect(hasObservation).toBe(true);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "c2",
              name: "file_tool",
              arguments: { action: "write", path: "notes/n8n.txt", content: "n8n uses ToolsAgent loop" },
            },
          ],
        };
      }
      return {
        content: "Researched n8n AI Agent and saved the notes to notes/n8n.txt.",
        finishReason: "stop",
        toolCalls: [],
      };
    });
    spies.push(toolSpy);

    const executed: string[] = [];
    const res = await runToolsAgent({
      input: "Research n8n AI Agent and save a note",
      channel: "web",
      sessionId: `ta_chain_${Date.now()}`,
      toolExecutor: async (name) => {
        executed.push(name);
        if (name === "web_research") return { success: true, output: "n8n uses ToolsAgent loop with native tools." };
        return { success: true, output: "File saved." };
      },
    });

    expect(res.success).toBe(true);
    expect(res.iterations).toBe(3);
    expect(executed).toEqual(["web_research", "file_tool"]);
    expect(res.response).toContain("notes/n8n.txt");
  });

  it("[MOCKED] 3. Blocks duplicate identical tool loops and feeds error observation for self-recovery", async () => {
    let turnCount = 0;
    const toolSpy = spyOn(llmClient, "chatWithTools").mockImplementation(async (opts) => {
      turnCount++;
      if (turnCount <= 2) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: `c${turnCount}`, name: "open_app", arguments: { app_name: "notepad" } }],
        };
      }
      const sawDuplicateBlock = opts.messages.some(
        (m) => m.role === "tool" && m.content.includes("Duplicate call")
      );
      expect(sawDuplicateBlock).toBe(true);
      return {
        content: "Notepad is already open and ready.",
        finishReason: "stop",
        toolCalls: [],
      };
    });
    spies.push(toolSpy);

    let execCount = 0;
    const res = await runToolsAgent({
      input: "open notepad",
      channel: "web",
      sessionId: `ta_loop_${Date.now()}`,
      toolExecutor: async () => {
        execCount++;
        return { success: true, output: "Launched notepad." };
      },
    });

    expect(execCount).toBe(1);
    expect(res.success).toBe(true);
    expect(res.response).toContain("Notepad");
  });

  it("[MOCKED] 4. Enforces human-in-the-loop approval before external messaging in browser_task", async () => {
    const sessionId = `ta_approval_${Date.now()}`;
    const toolSpy = spyOn(llmClient, "chatWithTools").mockResolvedValue({
      content: "",
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "c1",
          name: "browser_task",
          arguments: { goal: "Send message to Rahul on WhatsApp Web: Hello bro", start_url: "https://web.whatsapp.com" },
        },
      ],
    });
    spies.push(toolSpy);

    const res = await runToolsAgent({
      input: "Send Hello bro to Rahul on WhatsApp",
      channel: "web",
      sessionId,
    });

    expect(res.awaitingApproval).toBe(true);
    expect(res.response).toContain("confirm");
    expect(getPendingActionApproval("web", sessionId)?.actionType).toBe("browser.autonomous_act");
    clearPendingActionApproval("web", sessionId);
  });

  it("[MOCKED] 5. Blocks path traversal escapes inside file_tool", async () => {
    let callNum = 0;
    const toolSpy = spyOn(llmClient, "chatWithTools").mockImplementation(async (opts) => {
      callNum++;
      if (callNum === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "c1",
              name: "file_tool",
              arguments: { action: "write", path: "../../escape.txt", content: "bad" },
            },
          ],
        };
      }
      const sawBlocked = opts.messages.some((m) => m.role === "tool" && m.content.includes("PATH_TRAVERSAL_BLOCKED"));
      expect(sawBlocked).toBe(true);
      return {
        content: "I blocked writing outside the workspace for safety.",
        finishReason: "stop",
        toolCalls: [],
      };
    });
    spies.push(toolSpy);

    const res = await runToolsAgent({
      input: "write ../../escape.txt",
      channel: "web",
      sessionId: `ta_path_${Date.now()}`,
    });

    expect(res.toolsUsed[0]?.success).toBe(false);
    expect(res.response).toContain("workspace");
  });

  it("[REAL] 6. Live Ollama handles incomplete messaging prompt with natural clarification (NO dead-end error)", async () => {
    const sessionId = `ta_real_clarify_${Date.now()}`;
    const reply = await processMessage(
      "can you send message to someone now a app which i tell you to open it bro",
      "web",
      sessionId
    );
    expect(reply).not.toContain("I couldn't determine a concrete action to execute.");
    expect(reply.trim().length).toBeGreaterThan(15);
  }, 90000);

  it("[REAL] 7. Live Ollama invokes native system_tool when asked for CPU & RAM info", async () => {
    const sessionId = `ta_real_sys_${Date.now()}`;
    const res = await runToolsAgent({
      input: "Check my laptop CPU and RAM usage right now",
      channel: "web",
      sessionId,
      maxIterations: 4,
    });
    expect(res.toolsUsed.some((t) => t.name === "system_tool" && t.success)).toBe(true);
    expect(res.response.toLowerCase()).toMatch(/cpu|ram|gb|ryzen|windows/);
  }, 90000);
});
