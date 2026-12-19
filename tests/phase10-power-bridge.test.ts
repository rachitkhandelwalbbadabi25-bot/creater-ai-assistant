import { describe, test, expect } from "bun:test";
import { tryHandlePowerTool } from "../src/graph/powerToolBridge.js";
import { processMessage } from "../src/graph/supervisor.js";

describe("Phase 10 Final Wiring: Power Tools Bridge in Main Supervisor Loop", () => {
  test("tryHandlePowerTool handles Hinglish RAM check, /sandbox, and /apps while ignoring normal chat", async () => {
    const ramCheck = await tryHandlePowerTool("bro ram check kar kitni free hai");
    expect(ramCheck.handled).toBe(true);
    expect(ramCheck.toolName).toBe("laptop_doctor");
    expect(ramCheck.reply).toContain("RAM:");

    const sandbox = await tryHandlePowerTool("/sandbox return 10 + 32;");
    expect(sandbox.handled).toBe(true);
    expect(sandbox.toolName).toBe("run_code_sandbox");
    expect(sandbox.reply).toContain("42");

    const apps = await tryHandlePowerTool("composio status bata");
    expect(apps.handled).toBe(true);
    expect(apps.toolName).toBe("composio_apps");

    const normal = await tryHandlePowerTool("yaar aaj kya khana khayein?");
    expect(normal.handled).toBe(false);
  });

  test("processMessage routes /sandbox and /doctor end-to-end through supervisor without LLM lag", async () => {
    const reply = await processMessage("/sandbox return [1,2,3].reduce((a,b) => a+b, 0);", "tui");
    expect(reply).toContain("Sandbox Output");
    expect(reply).toContain("6");

    const doctorReply = await processMessage("/doctor", "voice");
    expect(doctorReply).toContain("Laptop Doctor");
    expect(doctorReply).toContain("Vector DB: sqlite-vec");
  });
});
