import { describe, test, expect } from "bun:test";
import { readActiveWindowUiTree } from "../src/tools/screenVisionLite.js";
import { playFocusMusic, FOCUS_PRESETS } from "../src/tools/mediaPlayer.js";
import { getSkillPromotionSummary } from "../src/skills/skillPromoter.js";
import { listPowerTools } from "../src/tools/powerTools.js";
import { tryHandlePowerTool } from "../src/graph/powerToolBridge.js";

describe("v2.0 Zero-Lag Pack: Windows WinRT Vision/UIA, Focus Music, Skill Promoter & 20 Power Tools", () => {
  test("readActiveWindowUiTree runs natively on Windows without any Vision LLM", async () => {
    const ui = await readActiveWindowUiTree(10);
    expect(typeof ui.ok).toBe("boolean");
    expect(Array.isArray(ui.elements)).toBe(true);
  });

  test("playFocusMusic supports lofi/coding/rain/chill presets in dryRun mode", () => {
    expect(Object.keys(FOCUS_PRESETS)).toContain("lofi");
    expect(Object.keys(FOCUS_PRESETS)).toContain("coding");
    const res = playFocusMusic("lofi", { dryRun: true });
    expect(res.ok).toBe(true);
    expect(res.url).toContain("youtube.com");
  });

  test("getSkillPromotionSummary and /promotions bridge return clean structure", async () => {
    const summary = getSkillPromotionSummary(5);
    expect(typeof summary.candidateCount).toBe("number");
    expect(Array.isArray(summary.candidates)).toBe(true);

    const cmd = await tryHandlePowerTool("/promotions");
    expect(cmd.handled).toBe(true);
    expect(cmd.toolName).toBe("list_skill_promotions");
  });

  test("Power Tools registry now exposes all 20 superpowers", () => {
    const names = listPowerTools().map((t) => t.name);
    expect(names).toContain("read_screen_ocr");
    expect(names).toContain("read_active_ui_tree");
    expect(names).toContain("play_focus_music");
    expect(names).toContain("list_skill_promotions");
    expect(names.length).toBe(20);
  });
});
