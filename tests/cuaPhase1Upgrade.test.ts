import { describe, test, expect, afterEach } from "bun:test";
import { advancedCuaEngine } from "../src/cua/cuaEngine.js";
import { parseFastCuaReflex } from "../src/cua/cuaFastReflex.js";
import {
  evaluateCuaPolicy,
  getCuaApprovalPreset,
  isHighRiskCuaAction,
  setCuaApprovalPreset,
} from "../src/cua/cuaPolicy.js";

describe("Phase 1 Skydive-Style CUA Upgrades", () => {
  afterEach(() => {
    advancedCuaEngine.resetAbort();
    setCuaApprovalPreset("only_when_it_matters");
  });

  test("1. Emergency kill switch aborts execute() and executeBatch() until reset", async () => {
    expect(advancedCuaEngine.isAborted()).toBe(false);
    advancedCuaEngine.abortAll("double-esc");
    expect(advancedCuaEngine.isAborted()).toBe(true);

    const singleRes = await advancedCuaEngine.execute({
      action: "click",
      target: { coordinates: { x: 100, y: 100 } },
    });
    expect(singleRes.success).toBe(false);
    expect(singleRes.error).toContain("kill switch");

    const batchRes = await advancedCuaEngine.executeBatch([
      { action: "wait", input: { ms: 10 } },
    ]);
    expect(batchRes.success).toBe(false);
    expect(batchRes.error).toContain("kill switch");

    advancedCuaEngine.resetAbort();
    expect(advancedCuaEngine.isAborted()).toBe(false);
  });

  test("2. Guide / Dry-Run mode resolves anchor without executing desktop click", async () => {
    const res = await advancedCuaEngine.execute({
      action: "click",
      mode: "guide",
      target: {
        controlName: "Submit",
        bounds: { x: 10, y: 20, width: 100, height: 40 },
      },
    });
    expect(res.success).toBe(true);
    expect(res.targetAnchor).toBeDefined();
    expect(res.actionResult?.message).toContain("[GUIDE/DRY-RUN]");
  });

  test("3. Fast-path reflex parser matches Hinglish & English navigation in <1ms", () => {
    expect(parseFastCuaReflex("scroll down")?.keySequence).toBe("{PGDN}");
    expect(parseFastCuaReflex("neeche scroll karo")?.type).toBe("scroll_down");
    expect(parseFastCuaReflex("upar scroll")?.type).toBe("scroll_up");
    expect(parseFastCuaReflex("peeche jao")?.type).toBe("go_back");
    expect(parseFastCuaReflex("tab band karo")?.type).toBe("close_tab");
    expect(parseFastCuaReflex("switch window")?.type).toBe("switch_window");
    expect(parseFastCuaReflex("write an email to boss about project")).toBeNull();
  });

  test("4. 3-tier Ask-Before approval policy enforces presets properly", () => {
    expect(getCuaApprovalPreset()).toBe("only_when_it_matters");
    expect(isHighRiskCuaAction("cua.click", { controlName: "Send Email" })).toBe(true);
    expect(isHighRiskCuaAction("cua.click", { controlName: "Scroll" })).toBe(false);

    // High-risk action blocked under only_when_it_matters when not approved
    const riskyBlocked = evaluateCuaPolicy({
      toolId: "cua.click",
      params: { controlName: "Buy Now" },
      requiresVisualInteraction: true,
      safetyApproved: false,
      approvalPreset: "only_when_it_matters",
    });
    expect(riskyBlocked.decision).toBe("CUA_UNAVAILABLE");
    expect(riskyBlocked.requiresConfirmation).toBe(true);

    // Low-risk action blocked under every_action when not approved
    const everyBlocked = evaluateCuaPolicy({
      toolId: "cua.click",
      params: { controlName: "Next" },
      requiresVisualInteraction: true,
      safetyApproved: false,
      approvalPreset: "every_action",
    });
    expect(everyBlocked.decision).toBe("CUA_UNAVAILABLE");

    // Low-risk action allowed under never without confirmation
    const neverAllowed = evaluateCuaPolicy({
      toolId: "cua.click",
      params: { controlName: "Next" },
      requiresVisualInteraction: true,
      safetyApproved: false,
      approvalPreset: "never",
    });
    expect(neverAllowed.decision).toBe("CUA_REQUIRED");
    expect(neverAllowed.requiresConfirmation).toBe(false);
  });
});
