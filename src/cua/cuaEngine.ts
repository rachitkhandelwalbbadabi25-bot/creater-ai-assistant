// ════════════════════════════════════════════════════════════════════════════════
// src/cua/cuaEngine.ts — Advanced CUA Execution Engine (Phase 8)
// Integrates visual grounding, policy evaluation, native desktop controls,
// and closed-loop post-action verification.
// ════════════════════════════════════════════════════════════════════════════════

import { createLogger } from "@utils/logger.js";
import {
  evaluateCuaPolicy,
  type CuaApprovalPreset,
  type CuaPolicyRequest,
  type CuaPolicyResult,
} from "./cuaPolicy.js";
export { executeFastCuaReflex, parseFastCuaReflex, type FastCuaReflexResult } from "./cuaFastReflex.js";
import { captureDesktopScreen, captureBrowserViewport, type VisualStateMetadata } from "./screenAnalyzer.js";
import {
  createPointAnchor,
  createBoxAnchor,
  resolveAnchorCoordinates,
  type VisualAnchor,
  type CoordinateSpace,
} from "./visualAnchor.js";
import {
  clickDesktop,
  moveDesktopMouse,
  typeDesktopText,
  pressDesktopKey,
  getActiveDesktopWindow,
  focusDesktopWindow,
  executeDesktopBatch,
  uiaSetValue,
  uiaInvokeControl,
  type DesktopActionResult,
  type DesktopBatchStep,
  type DesktopBatchResult,
} from "../tools/laptop/desktopControl.js";
import { verifyCuaAction, type ExpectedOutcome, type VerificationResult } from "./cuaVerifier.js";
import { tracer } from "../monitoring/tracer.js";
import { resourceLanes } from "../runtime/resourceLanes.js";

const log = createLogger("cua/engine");

export interface CuaActionRequest {
  action: "click" | "double_click" | "right_click" | "type" | "key" | "focus" | "inspect" | "uia_set_value" | "uia_invoke" | "wait";
  target?: {
    coordinates?: { x: number; y: number };
    bounds?: { x: number; y: number; width: number; height: number };
    anchor?: VisualAnchor;
    text?: string;
    windowTitle?: string;
    controlName?: string;
  };
  input?: {
    text?: string;
    key?: string;
    ms?: number;
  };
  verification?: ExpectedOutcome;
  safetyApproved?: boolean;
  /** Execution mode: 'background' (UIA-first, no mouse hijack), 'foreground' (cursor), or 'guide' (dry-run highlight only). */
  mode?: "background" | "foreground" | "guide";
  approvalPreset?: CuaApprovalPreset;
}

export interface CuaBatchExecutionResult {
  success: boolean;
  completed: number;
  total: number;
  batchResult?: DesktopBatchResult;
  verificationResult?: VerificationResult;
  error?: string;
  durationMs: number;
}

export interface CuaExecutionResult {
  success: boolean;
  action: string;
  policyResult: CuaPolicyResult;
  visualStateBefore?: VisualStateMetadata;
  targetAnchor?: VisualAnchor;
  actionResult?: DesktopActionResult;
  verificationResult?: VerificationResult;
  error?: string;
  durationMs: number;
}

class AdvancedCuaEngine {
  private aborted = false;
  private abortReason?: string;
  private abortedAt?: number;

  /**
   * Triggers the emergency CUA kill switch (e.g. Double-Esc global hotkey).
   */
  abortAll(reason = "Emergency kill switch triggered"): void {
    this.aborted = true;
    this.abortReason = reason;
    this.abortedAt = Date.now();
    log.warn(`CUA Emergency Abort triggered: ${reason}`);
  }

  /** Clears the emergency abort state so new CUA tasks can run. */
  resetAbort(): void {
    this.aborted = false;
    this.abortReason = undefined;
    this.abortedAt = undefined;
  }

  isAborted(): boolean {
    return this.aborted;
  }

  /**
   * Executes a complete closed-loop CUA action:
   * 1. Checks emergency kill switch & evaluates CUA Policy (API > DOM > CUA)
   * 2. Inspects current visual state (Active window / Desktop screen)
   * 3. Resolves visual anchor coordinates
   * 4. Executes UIA-first background action (or guide dry-run / foreground cursor)
   * 5. Runs post-action verification
   */
  async execute(request: CuaActionRequest): Promise<CuaExecutionResult> {
    const startTime = Date.now();
    const mode = request.mode ?? "background";
    log.info(`Initiating CUA action: '${request.action}' (mode=${mode})`);

    if (this.aborted) {
      const blockedPolicy = evaluateCuaPolicy({
        toolId: `cua.${request.action}`,
        userCancelled: true,
      });
      return {
        success: false,
        action: request.action,
        policyResult: blockedPolicy,
        error: `CUA aborted by kill switch: ${this.abortReason ?? "User cancelled"}`,
        durationMs: Date.now() - startTime,
      };
    }

    // 1. Evaluate execution policy
    const policyReq: CuaPolicyRequest = {
      toolId: `cua.${request.action}`,
      params: {
        text: request.input?.text ?? request.target?.text,
        controlName: request.target?.controlName,
        windowTitle: request.target?.windowTitle,
      },
      requiresVisualInteraction: true,
      safetyApproved: request.safetyApproved ?? true,
      approvalPreset: request.approvalPreset,
      actionDescription: `${request.action} ${request.target?.controlName ?? request.target?.text ?? ""}`.trim(),
    };
    const policy = evaluateCuaPolicy(policyReq);

    if (policy.decision === "CUA_UNAVAILABLE") {
      return {
        success: false,
        action: request.action,
        policyResult: policy,
        error: `CUA Policy blocked action: ${policy.reason}`,
        durationMs: Date.now() - startTime,
      };
    }

    return tracer.trace(
      `cua:${request.action}`,
      "tool",
      async () => {
        let visualStateBefore: VisualStateMetadata | undefined;
        let resolvedAnchor: VisualAnchor | undefined;

        // 2. Resolve anchor coordinates
        if (request.target?.anchor) {
          resolvedAnchor = request.target.anchor;
        } else if (request.target?.coordinates) {
          resolvedAnchor = createPointAnchor(
            request.target.coordinates.x,
            request.target.coordinates.y,
            "SCREEN",
            "user_coords"
          );
        } else if (request.target?.bounds) {
          resolvedAnchor = createBoxAnchor(
            request.target.bounds.x,
            request.target.bounds.y,
            request.target.bounds.width,
            request.target.bounds.height,
            "SCREEN",
            "user_bounds"
          );
        }

        // Capture visual state screenshot when verification requires baseline visual diff
        if (request.verification?.type === "visual_change") {
          try {
            const screenInspect = await captureDesktopScreen();
            if (screenInspect.success) {
              visualStateBefore = screenInspect.metadata;
            }
          } catch {
            // Non-blocking visual snapshot
          }
        }

        // Guide / Dry-Run mode: resolve anchor & return preview without mutating desktop
        if (mode === "guide") {
          return {
            success: true,
            action: request.action,
            policyResult: policy,
            visualStateBefore,
            targetAnchor: resolvedAnchor,
            actionResult: {
              success: true,
              action: request.action,
              message: `[GUIDE/DRY-RUN] Would execute '${request.action}' on '${request.target?.controlName ?? request.target?.text ?? "coordinates"}'`,
            },
            durationMs: Date.now() - startTime,
          };
        }

        // 3. Execution of the action under exclusive DesktopLease
        const actionResult: DesktopActionResult | undefined = await resourceLanes.desktop.withLease(
          `cua:${request.action}`,
          async () => {
            if (this.aborted) {
              return {
                success: false,
                action: request.action,
                message: `Aborted by kill switch: ${this.abortReason ?? "Cancelled"}`,
              };
            }

            if (request.action === "click") {
              // UIA-First Background Mode: click inside target app without stealing real mouse
              const uiaTarget = request.target?.controlName || request.target?.text;
              if (mode === "background" && uiaTarget) {
                const uiaRes = await uiaInvokeControl(uiaTarget);
                if (uiaRes.success || !resolvedAnchor) {
                  return uiaRes;
                }
              }
              const coords = resolvedAnchor ? resolveAnchorCoordinates(resolvedAnchor, "SCREEN") : { x: 0, y: 0 };
              return await clickDesktop(coords.x, coords.y, "left");
            } else if (request.action === "double_click") {
              const coords = resolvedAnchor ? resolveAnchorCoordinates(resolvedAnchor, "SCREEN") : { x: 0, y: 0 };
              return await clickDesktop(coords.x, coords.y, "double");
            } else if (request.action === "right_click") {
              const coords = resolvedAnchor ? resolveAnchorCoordinates(resolvedAnchor, "SCREEN") : { x: 0, y: 0 };
              return await clickDesktop(coords.x, coords.y, "right");
            } else if (request.action === "type") {
              const textToType = request.input?.text || request.target?.text || "";
              if (mode === "background" && request.target?.controlName) {
                const uiaSetRes = await uiaSetValue(textToType, request.target.controlName);
                if (uiaSetRes.success) {
                  return uiaSetRes;
                }
              }
              return await typeDesktopText(textToType);
            } else if (request.action === "key") {
              const keyToPress = request.input?.key || "{ENTER}";
              return await pressDesktopKey(keyToPress);
            } else if (request.action === "focus") {
              const winTarget = request.target?.windowTitle || "";
              const focusRes = await focusDesktopWindow(winTarget);
              return {
                success: focusRes.success,
                action: "focus",
                message: focusRes.message || `Focused window '${focusRes.title || winTarget}'`,
              };
            } else if (request.action === "uia_set_value") {
              const textToSet = request.input?.text || request.target?.text || "";
              return await uiaSetValue(textToSet, request.target?.controlName);
            } else if (request.action === "uia_invoke") {
              return await uiaInvokeControl(request.target?.controlName || request.target?.text || "");
            } else if (request.action === "wait") {
              const ms = Math.min(Math.max(request.input?.ms ?? 150, 10), 5000);
              await new Promise((r) => setTimeout(r, ms));
              return { success: true, action: "wait", message: `Waited ${ms}ms` };
            } else if (request.action === "inspect") {
              const win = await getActiveDesktopWindow();
              return {
                success: true,
                action: "inspect",
                message: `Active window: '${win.title || "Unknown"}' (PID: ${win.pid})`,
              };
            }
            return undefined;
          }
        );

        // 4. Post-action verification
        let verificationResult: VerificationResult | undefined;
        if (request.verification) {
          verificationResult = await verifyCuaAction(request.verification);
        }

        const isSuccess = actionResult?.success ?? true;
        return {
          success: isSuccess,
          action: request.action,
          policyResult: policy,
          visualStateBefore,
          targetAnchor: resolvedAnchor,
          actionResult,
          verificationResult,
          durationMs: Date.now() - startTime,
        };
      },
      { action: request.action }
    );
  }

  /**
   * Executes multiple desktop CUA actions in ONE Persistent PowerShell Worker batch RPC
   * under an exclusive DesktopLease (5x faster, zero focus/clipboard collisions).
   */
  async executeBatch(
    requests: CuaActionRequest[],
    finalVerification?: ExpectedOutcome
  ): Promise<CuaBatchExecutionResult> {
    const startTime = Date.now();
    if (this.aborted) {
      return {
        success: false,
        completed: 0,
        total: requests.length,
        error: `CUA batch aborted by kill switch: ${this.abortReason ?? "Cancelled"}`,
        durationMs: Date.now() - startTime,
      };
    }
    if (requests.length === 0) {
      return { success: true, completed: 0, total: 0, durationMs: 0 };
    }

    const steps: DesktopBatchStep[] = [];
    for (const req of requests) {
      const policy = evaluateCuaPolicy({
        toolId: `cua.${req.action}`,
        requiresVisualInteraction: true,
        safetyApproved: req.safetyApproved ?? true,
      });
      if (policy.decision === "CUA_UNAVAILABLE") {
        return {
          success: false,
          completed: 0,
          total: requests.length,
          error: `CUA Policy blocked batch action '${req.action}': ${policy.reason}`,
          durationMs: Date.now() - startTime,
        };
      }

      const resolveCoords = () => {
        const anchor =
          req.target?.anchor ??
          (req.target?.coordinates
            ? createPointAnchor(req.target.coordinates.x, req.target.coordinates.y, "SCREEN", "batch_coords")
            : req.target?.bounds
              ? createBoxAnchor(
                  req.target.bounds.x,
                  req.target.bounds.y,
                  req.target.bounds.width,
                  req.target.bounds.height,
                  "SCREEN",
                  "batch_bounds"
                )
              : undefined);
        return anchor ? resolveAnchorCoordinates(anchor, "SCREEN") : { x: 0, y: 0 };
      };

      if (req.action === "click" || req.action === "double_click" || req.action === "right_click") {
        const coords = resolveCoords();
        const button = req.action === "double_click" ? "double" : req.action === "right_click" ? "right" : "left";
        steps.push({ action: "click", params: { X: Math.round(coords.x), Y: Math.round(coords.y), Button: button } });
      } else if (req.action === "type") {
        steps.push({ action: "type", params: { Text: req.input?.text || req.target?.text || "" } });
      } else if (req.action === "key") {
        steps.push({ action: "key", params: { Key: req.input?.key || "{ENTER}" } });
      } else if (req.action === "focus") {
        steps.push({ action: "focuswindow", params: { TargetWindow: req.target?.windowTitle || "" } });
      } else if (req.action === "uia_set_value") {
        steps.push({
          action: "uiasetvalue",
          params: { Text: req.input?.text || req.target?.text || "", TargetWindow: req.target?.controlName || "" },
        });
      } else if (req.action === "uia_invoke") {
        steps.push({
          action: "uiainvoke",
          params: { TargetWindow: req.target?.controlName || req.target?.text || "" },
        });
      } else if (req.action === "wait") {
        steps.push({ action: "sleep", params: { SleepMs: req.input?.ms ?? 150 } });
      }
    }

    const batchResult = await executeDesktopBatch(steps, "cua-batch");
    let verificationResult: VerificationResult | undefined;
    if (batchResult.success && finalVerification) {
      verificationResult = await verifyCuaAction(finalVerification);
    }

    return {
      success: batchResult.success,
      completed: batchResult.completed,
      total: steps.length,
      batchResult,
      verificationResult,
      error: batchResult.error,
      durationMs: Date.now() - startTime,
    };
  }
}

export const advancedCuaEngine = new AdvancedCuaEngine();
