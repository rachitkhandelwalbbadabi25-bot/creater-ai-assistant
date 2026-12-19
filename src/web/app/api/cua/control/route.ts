import { NextRequest, NextResponse } from "next/server";
import { advancedCuaEngine } from "../../../../../cua/cuaEngine.js";
import {
  getCuaApprovalPreset,
  setCuaApprovalPreset,
  type CuaApprovalPreset,
} from "../../../../../cua/cuaPolicy.js";
import {
  getLastNumberedScan,
  resolveNumberedElement,
  scanNumberedUiElements,
  showOverlayBoxes,
} from "../../../../../cua/showNumbersOverlay.js";
import { cuaWorkflowRecorder } from "../../../../../cua/cuaWorkflowRecorder.js";

export const dynamic = "force-dynamic";

function snapshotState() {
  return {
    aborted: advancedCuaEngine.isAborted(),
    approvalPreset: getCuaApprovalPreset(),
    isRecording: cuaWorkflowRecorder.isRecording(),
    recordedStepsCount: cuaWorkflowRecorder.getRecordedSteps().length,
    numberedElements: getLastNumberedScan(),
  };
}

export async function GET() {
  return NextResponse.json({
    success: true,
    data: snapshotState(),
  });
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      action?: string;
      preset?: CuaApprovalPreset;
      reason?: string;
      number?: number | string;
      name?: string;
    };

    switch (body.action) {
      case "abort": {
        advancedCuaEngine.abortAll(body.reason?.trim() || "UI Emergency Stop");
        return NextResponse.json({ success: true, message: "CUA aborted", data: snapshotState() });
      }
      case "reset": {
        advancedCuaEngine.resetAbort();
        return NextResponse.json({ success: true, message: "CUA resumed", data: snapshotState() });
      }
      case "set_preset": {
        const valid: CuaApprovalPreset[] = ["only_when_it_matters", "every_action", "never"];
        if (!body.preset || !valid.includes(body.preset)) {
          return NextResponse.json({ success: false, error: "Invalid approval preset" }, { status: 400 });
        }
        setCuaApprovalPreset(body.preset);
        return NextResponse.json({
          success: true,
          message: `Preset set to ${body.preset}`,
          data: snapshotState(),
        });
      }
      case "show_numbers": {
        const scan = await scanNumberedUiElements();
        if (scan.ok && scan.elements.length > 0) {
          showOverlayBoxes(
            scan.elements.map((el) => ({
              index: el.index,
              x: el.bounds.x,
              y: el.bounds.y,
              width: el.bounds.width,
              height: el.bounds.height,
            }))
          );
        }
        return NextResponse.json({
          success: scan.ok,
          message: scan.ok
            ? `Numbered ${scan.elements.length} controls on "${scan.windowTitle}"`
            : scan.error ?? "Scan failed",
          data: snapshotState(),
        });
      }
      case "click_number": {
        const target = await resolveNumberedElement(body.number ?? "");
        if (!target) {
          return NextResponse.json(
            { success: false, error: `Control #${String(body.number ?? "")} not found` },
            { status: 404 }
          );
        }
        const execRes = await advancedCuaEngine.execute({
          action: "click",
          mode: "background",
          target: { controlName: target.name, bounds: target.bounds },
        });
        if (execRes.success) {
          cuaWorkflowRecorder.recordStep(
            { action: "click", mode: "background", target: { controlName: target.name, bounds: target.bounds } },
            true
          );
        }
        return NextResponse.json({
          success: execRes.success,
          message: execRes.success
            ? `Clicked #${target.index} (${target.name})`
            : execRes.error ?? "Click failed",
          data: snapshotState(),
        });
      }
      case "record_start": {
        cuaWorkflowRecorder.startRecording(body.name?.trim() || "Recorded CUA Workflow");
        return NextResponse.json({
          success: true,
          message: "CUA workflow recording started",
          data: snapshotState(),
        });
      }
      case "record_stop": {
        const wf = cuaWorkflowRecorder.stopAndSaveWorkflow(body.name?.trim() || undefined);
        return NextResponse.json({
          success: true,
          message: `Saved workflow "${wf.name}" (${wf.steps.length} steps)`,
          workflowId: wf.id,
          data: snapshotState(),
        });
      }
      default:
        return NextResponse.json({ success: false, error: "Unknown CUA control action" }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
