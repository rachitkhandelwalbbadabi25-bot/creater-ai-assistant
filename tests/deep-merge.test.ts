import { describe, expect, test } from "bun:test";
import {
  listPowerTools,
  updatePowerToolSettings,
  resetPowerToolSettings,
  invokePowerTool,
} from "../src/tools/powerTools.js";
import { tryHandlePowerTool } from "../src/graph/powerToolBridge.js";
import {
  createCustomAgent,
  updateCustomAgent,
  deleteCustomAgent,
  findCustomAgentByMention,
  addEvolutionRule,
  deleteEvolutionRule,
  buildEvolutionRulesPromptBlock,
} from "../src/orchestration/agentTelemetry.js";

describe("Deep Merge: Power Tools Manager + Agents Hub + Main Chat", () => {
  test("Power Tool can be disabled, edited with custom trigger, and reset", async () => {
    // Disable read_screen_ocr
    const disabled = updatePowerToolSettings("read_screen_ocr", { enabled: false });
    expect(disabled?.enabled).toBe(false);

    const blockedRes = await invokePowerTool("read_screen_ocr");
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.error).toContain("disabled");

    const chatBlocked = await tryHandlePowerTool("/ocr");
    expect(chatBlocked.handled).toBe(true);
    expect(chatBlocked.reply).toContain("disabled");

    // Re-enable with custom trigger & description
    const updated = updatePowerToolSettings("run_code_sandbox", {
      enabled: true,
      customTrigger: "/calcquick",
      customDescription: "Quick local calculator",
    });
    expect(updated?.customTrigger).toBe("/calcquick");
    expect(updated?.description).toBe("Quick local calculator");

    const trigRes = await tryHandlePowerTool("/calcquick 6 * 7");
    expect(trigRes.handled).toBe(true);
    expect(trigRes.toolName).toBe("run_code_sandbox");

    // Reset both
    expect(resetPowerToolSettings("read_screen_ocr")).toBe(true);
    expect(resetPowerToolSettings("run_code_sandbox")).toBe(true);
    const restored = listPowerTools().find((t) => t.name === "read_screen_ocr");
    expect(restored?.enabled).toBe(true);
  });

  test("Custom Agent supports update, @mention routing, and Evolution Rules build prompt block + delete", () => {
    const created = createCustomAgent({
      name: "TestCoder",
      role: "Code Helper",
      systemPrompt: "Be concise",
      model: "qwen2.5:1.5b",
    });

    const edited = updateCustomAgent(created.id, { role: "TS Specialist" });
    expect(edited?.role).toBe("TS Specialist");

    const mention = findCustomAgentByMention("@TestCoder explain closures");
    expect(mention?.agent.id).toBe(created.id);
    expect(mention?.task).toBe("explain closures");

    const rule = addEvolutionRule("Always keep replies under 3 bullets", "correction", "test");
    const block = buildEvolutionRulesPromptBlock(20);
    expect(block).toContain("Always keep replies under 3 bullets");

    expect(deleteEvolutionRule(rule.id)).toBe(true);
    expect(deleteCustomAgent(created.id)).toBe(true);
  });
});
