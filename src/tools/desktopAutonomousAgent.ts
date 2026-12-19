// ════════════════════════════════════════════════════════════════════════════════
// src/tools/desktopAutonomousAgent.ts — Full Windows Desktop Autonomous Agent (#31)
// Uses native Windows UI Automation (UIA) + WinRT OCR (~5-10MB RAM, zero Vision LLM)
// to inspect the active desktop app and safely click/invoke/type elements in front
// of the user, gated by the 3-Level Autonomy Slider (#75).
// ════════════════════════════════════════════════════════════════════════════════

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readActiveWindowUiTree, readScreenTextWinRt } from "./screenVisionLite.js";
import { requiresConfirmationForRisk } from "../runtime/autonomy.js";
import { reportAgentSpawned, reportAgentFinished } from "../orchestration/agentTelemetry.js";

const execFileAsync = promisify(execFile);

export interface DesktopActionPlan {
  action: "inspect" | "click_element" | "type_text" | "press_keys";
  targetName?: string;
  text?: string;
  confirmed?: boolean;
  dryRun?: boolean;
}

export interface DesktopActionResult {
  ok: boolean;
  action: DesktopActionPlan["action"];
  requiresConfirmation?: boolean;
  message: string;
  uiSummary?: string;
  durationMs: number;
}

async function runUiaScript(script: string): Promise<string> {
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
    { timeout: 8000 }
  );
  return stdout.trim();
}

export async function runDesktopAutonomousAction(
  plan: DesktopActionPlan
): Promise<DesktopActionResult> {
  const started = Date.now();
  const risk = plan.action === "inspect" ? "read" : "write";

  if (requiresConfirmationForRisk(risk) && !plan.confirmed) {
    return {
      ok: false,
      action: plan.action,
      requiresConfirmation: true,
      message: `🛡️ Autonomy mode is **Safe** — confirm desktop action \`${plan.action}\` (${plan.targetName ?? plan.text ?? ""}) or switch Autonomy to Co-Pilot / Full Auto.`,
      durationMs: Date.now() - started,
    };
  }

  const agentId = "desktopAgent";
  reportAgentSpawned({
    id: agentId,
    name: "Desktop UIA Agent",
    role: "Windows Desktop Automation",
    kind: "builtin",
    model: "win32-uia",
    task: `${plan.action} ${plan.targetName ?? plan.text ?? ""}`.trim(),
  });

  try {
    if (plan.action === "inspect") {
      const [ui, ocr] = await Promise.all([
        readActiveWindowUiTree(35),
        readScreenTextWinRt(),
      ]);
      const summary = [
        ui.ok ? ui.summaryText : `UI Tree: ${ui.error}`,
        ocr.ok ? `\nOCR Preview:\n${(ocr.text ?? "").slice(0, 600)}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      reportAgentFinished({ id: agentId, ok: true, output: summary, durationMs: Date.now() - started });
      return {
        ok: true,
        action: "inspect",
        message: "🦾 Desktop active window inspected via native UIA + WinRT OCR.",
        uiSummary: summary,
        durationMs: Date.now() - started,
      };
    }

    if (plan.dryRun) {
      const msg = `🦾 [Dry-Run] Would execute ${plan.action} (${plan.targetName ?? plan.text ?? ""})`;
      reportAgentFinished({ id: agentId, ok: true, output: msg, durationMs: Date.now() - started });
      return { ok: true, action: plan.action, message: msg, durationMs: Date.now() - started };
    }

    if (plan.action === "click_element") {
      const target = (plan.targetName ?? "").replace(/'/g, "''");
      if (!target) throw new Error("targetName is required for click_element");
      const ps = `
        Add-Type -AssemblyName UIAutomationClient;
        Add-Type -AssemblyName UIAutomationTypes;
        $root = [System.Windows.Automation.AutomationElement]::FocusedElement;
        if (-not $root) { $root = [System.Windows.Automation.AutomationElement]::RootElement }
        $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, '${target}');
        $el = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond);
        if (-not $el) { Write-Output 'NOT_FOUND'; exit 0 }
        try {
          $inv = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern);
          $inv.Invoke();
          Write-Output 'INVOKED';
        } catch {
          $el.SetFocus();
          Write-Output 'FOCUSED';
        }
      `;
      const out = await runUiaScript(ps);
      const ok = out === "INVOKED" || out === "FOCUSED";
      const msg = ok
        ? `🦾 Desktop Agent ${out === "INVOKED" ? "clicked" : "focused"} UI element **"${plan.targetName}"**!`
        : `⚠️ UI element "${plan.targetName}" active windows mein nahi mila.`;
      reportAgentFinished({ id: agentId, ok, output: msg, durationMs: Date.now() - started });
      return { ok, action: "click_element", message: msg, durationMs: Date.now() - started };
    }

    if (plan.action === "type_text" || plan.action === "press_keys") {
      const safeText = (plan.text ?? "").replace(/'/g, "''");
      if (!safeText) throw new Error("text is required");
      await runUiaScript(
        `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${safeText}')`
      );
      const msg = `⌨️ Desktop Agent typed "${plan.text?.slice(0, 60)}" into active window.`;
      reportAgentFinished({ id: agentId, ok: true, output: msg, durationMs: Date.now() - started });
      return { ok: true, action: plan.action, message: msg, durationMs: Date.now() - started };
    }

    throw new Error(`Unsupported desktop action: ${String(plan.action)}`);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    reportAgentFinished({ id: agentId, ok: false, error: errMsg, durationMs: Date.now() - started });
    return {
      ok: false,
      action: plan.action,
      message: `❌ Desktop Agent error: ${errMsg}`,
      durationMs: Date.now() - started,
    };
  }
}
