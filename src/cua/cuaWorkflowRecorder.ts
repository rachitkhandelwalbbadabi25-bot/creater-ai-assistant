// ════════════════════════════════════════════════════════════════════════════════
// src/cua/cuaWorkflowRecorder.ts — Opensky-Style Saved CUA Workflows
// Records verified CUA action chains and persists them as 1-click replayable
// Workflow DAGs via workflowEngine.createWorkflow().
// ════════════════════════════════════════════════════════════════════════════════

import { createWorkflow } from "../workflow/workflowEngine.js";
import type { CreateWorkflowParams, Workflow } from "../workflow/types.js";
import type { CuaActionRequest } from "./cuaEngine.js";

export interface RecordedCuaStep {
  request: CuaActionRequest;
  verified: boolean;
  recordedAt: number;
}

/**
 * Converts a list of CUA action requests into a sequential Workflow DAG
 * and saves it into the persistent WorkflowEngine.
 */
export function saveVerifiedCuaChainAsWorkflow(
  name: string,
  description: string,
  steps: CuaActionRequest[]
): Workflow {
  if (steps.length === 0) {
    throw new Error("Cannot save an empty CUA action chain as a workflow.");
  }

  const workflowSteps: CreateWorkflowParams["steps"] = steps.map((req, idx) => {
    const stepId = `cua_step_${idx + 1}`;
    const dependsOn = idx > 0 ? [`cua_step_${idx}`] : [];

    return {
      id: stepId,
      name: `${req.action}${req.target?.controlName ? `: ${req.target.controlName}` : ""}`,
      type: "TOOL",
      input: {
        toolId: `cua.${req.action}`,
        params: {
          mode: req.mode ?? "background",
          target: req.target ?? {},
          input: req.input ?? {},
        },
      },
      dependsOn,
    };
  });

  return createWorkflow({
    name,
    description,
    steps: workflowSteps,
  });
}

class CuaWorkflowRecorder {
  private recording = false;
  private sessionName = "";
  private steps: RecordedCuaStep[] = [];

  startRecording(name = "Recorded CUA Workflow"): void {
    this.recording = true;
    this.sessionName = name;
    this.steps = [];
  }

  isRecording(): boolean {
    return this.recording;
  }

  recordStep(request: CuaActionRequest, verified = true): void {
    if (!this.recording) return;
    this.steps.push({
      request,
      verified,
      recordedAt: Date.now(),
    });
  }

  getRecordedSteps(): RecordedCuaStep[] {
    return [...this.steps];
  }

  stopAndSaveWorkflow(name?: string, description?: string): Workflow {
    const finalName = name?.trim() || this.sessionName || `CUA Workflow ${new Date().toISOString()}`;
    const verifiedSteps = this.steps.filter((s) => s.verified).map((s) => s.request);
    this.recording = false;
    this.steps = [];
    return saveVerifiedCuaChainAsWorkflow(
      finalName,
      description ?? "Auto-saved verified CUA action chain",
      verifiedSteps
    );
  }
}

export const cuaWorkflowRecorder = new CuaWorkflowRecorder();
