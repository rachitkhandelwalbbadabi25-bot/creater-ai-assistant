import { describe, test, expect } from "bun:test";
import {
  buildNumberedElements,
  parseNumberedClickCommand,
  resolveNumberedElement,
  setLastNumberedScan,
} from "../src/cua/showNumbersOverlay.js";
import { cuaWorkflowRecorder, saveVerifiedCuaChainAsWorkflow } from "../src/cua/cuaWorkflowRecorder.js";

describe("Phase 2 Skydive-Style Show-Numbers & Saved CUA Workflows", () => {
  test("1. parseNumberedClickCommand parses Hinglish and English numbered clicks", () => {
    expect(parseNumberedClickCommand("click 3")).toBe(3);
    expect(parseNumberedClickCommand("tap 12")).toBe(12);
    expect(parseNumberedClickCommand("dabao 4")).toBe(4);
    expect(parseNumberedClickCommand("7")).toBe(7);
    expect(parseNumberedClickCommand("open google chrome")).toBeNull();
  });

  test("2. buildNumberedElements & resolveNumberedElement map UIA bounds to centers", async () => {
    const numbered = buildNumberedElements([
      { type: "Text", name: "NoBounds" },
      { type: "Button", name: "Save", bounds: { x: 100, y: 200, width: 80, height: 40 } },
      { type: "Button", name: "Cancel", bounds: { x: 200, y: 200, width: 60, height: 40 } },
    ]);

    expect(numbered).toHaveLength(2);
    expect(numbered[0]).toEqual({
      index: 1,
      type: "Button",
      name: "Save",
      bounds: { x: 100, y: 200, width: 80, height: 40 },
      center: { x: 140, y: 220 },
    });

    setLastNumberedScan(numbered);
    const resolved = await resolveNumberedElement("click 2", false);
    expect(resolved?.name).toBe("Cancel");
    expect(resolved?.center).toEqual({ x: 230, y: 220 });
  });

  test("3. cuaWorkflowRecorder saves verified CUA chains into WorkflowEngine DAG", () => {
    cuaWorkflowRecorder.startRecording("Open Settings Flow");
    expect(cuaWorkflowRecorder.isRecording()).toBe(true);

    cuaWorkflowRecorder.recordStep({ action: "focus", target: { windowTitle: "Settings" } }, true);
    cuaWorkflowRecorder.recordStep({ action: "click", target: { controlName: "FailedBtn" } }, false);
    cuaWorkflowRecorder.recordStep({ action: "click", target: { controlName: "Bluetooth" } }, true);

    const wf = cuaWorkflowRecorder.stopAndSaveWorkflow("Open Settings Flow");
    expect(cuaWorkflowRecorder.isRecording()).toBe(false);
    expect(wf.name).toBe("Open Settings Flow");
    expect(wf.steps).toHaveLength(2);
    expect(wf.steps[0]?.input.toolId).toBe("cua.focus");
    expect(wf.steps[1]?.input.toolId).toBe("cua.click");
    expect(wf.steps[1]?.dependsOn).toEqual([wf.steps[0]!.id]);

    expect(() => saveVerifiedCuaChainAsWorkflow("Empty", "None", [])).toThrow();
  });
});
