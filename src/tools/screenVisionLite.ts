// ════════════════════════════════════════════════════════════════════════════════
// src/tools/screenVisionLite.ts — Zero-RAM Windows Screen Vision (WinRT OCR + UIA)
// Replaces heavy 1.5 GB Vision LLMs for 90% of desktop tasks:
//   1. Windows Built-in WinRT OCR (`Windows.Media.Ocr`) — ~0 MB RAM, <0.4s
//   2. Windows Native UI Automation Tree (`System.Windows.Automation`) — <0.3s
// ════════════════════════════════════════════════════════════════════════════════

import { execFile } from "child_process";
import { promisify } from "util";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import screenshot from "screenshot-desktop";
import { createLogger } from "@utils/logger.js";

const execFileAsync = promisify(execFile);
const log = createLogger("tools/screenVisionLite");

export interface ScreenOcrResult {
  ok: boolean;
  text: string;
  lineCount: number;
  durationMs: number;
  engine: "windows-winrt-ocr";
  error?: string;
}

export interface UiTreeElement {
  type: string;
  name: string;
  bounds?: { x: number; y: number; width: number; height: number };
}

export interface ActiveWindowUiTree {
  ok: boolean;
  windowTitle: string;
  processId: number;
  elements: UiTreeElement[];
  summaryText: string;
  durationMs: number;
  error?: string;
}

/**
 * Runs Windows 10/11 built-in WinRT OCR on an image file (or captures the live screen
 * if no `imagePath` is given). Zero external model downloads, ~0 MB idle RAM!
 */
export async function readScreenTextWinRt(imagePath?: string): Promise<ScreenOcrResult> {
  const start = performance.now();
  if (process.platform !== "win32") {
    return {
      ok: false,
      text: "",
      lineCount: 0,
      durationMs: 0,
      engine: "windows-winrt-ocr",
      error: "Windows WinRT OCR is only supported on Windows 10/11",
    };
  }

  let targetPath = imagePath ? path.resolve(imagePath) : "";
  let createdTemp = false;

  try {
    if (!targetPath) {
      const tmpFile = path.join(os.tmpdir(), `creater-ocr-${Date.now()}.png`);
      const imgBuffer = await screenshot({ format: "png" });
      fs.writeFileSync(tmpFile, imgBuffer);
      targetPath = tmpFile;
      createdTemp = true;
    }

    if (!fs.existsSync(targetPath)) {
      throw new Error(`Image not found: ${targetPath}`);
    }

    const escaped = targetPath.replace(/'/g, "''");
    const psScript = `
      Add-Type -AssemblyName System.Runtime.WindowsRuntime
      $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
      Function Await($WinRtTask, $ResultType) {
        $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
        $netTask = $asTask.Invoke($null, @($WinRtTask))
        $netTask.Wait(-1) | Out-Null
        $netTask.Result
      }
      [Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] | Out-Null
      [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null
      [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null
      $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync('${escaped}')) ([Windows.Storage.StorageFile])
      $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
      $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      $ocrEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
      $ocrResult = Await ($ocrEngine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
      $ocrResult.Lines | ForEach-Object { $_.Text }
    `;

    const { stdout } = await execFileAsync(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript],
      { timeout: 12_000, windowsHide: true }
    );

    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    const text = lines.join("\n");
    const durationMs = Math.round(performance.now() - start);
    log.info("WinRT screen OCR completed", { lineCount: lines.length, durationMs });

    return {
      ok: true,
      text,
      lineCount: lines.length,
      durationMs,
      engine: "windows-winrt-ocr",
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    log.warn("WinRT screen OCR failed", { error: errorMsg });
    return {
      ok: false,
      text: "",
      lineCount: 0,
      durationMs: Math.round(performance.now() - start),
      engine: "windows-winrt-ocr",
      error: errorMsg,
    };
  } finally {
    if (createdTemp && targetPath) {
      try {
        fs.unlinkSync(targetPath);
      } catch {
        // ignore cleanup error
      }
    }
  }
}

/**
 * Reads the active foreground Windows app's UI Accessibility Tree (buttons, labels,
 * dialogs, text) without even taking a screenshot (~5 MB RAM, <0.3s!).
 */
export async function readActiveWindowUiTree(maxElements = 40): Promise<ActiveWindowUiTree> {
  const start = performance.now();
  if (process.platform !== "win32") {
    return {
      ok: false,
      windowTitle: "",
      processId: 0,
      elements: [],
      summaryText: "",
      durationMs: 0,
      error: "Windows UI Automation is only supported on Windows",
    };
  }

  const limit = Math.max(5, Math.min(100, maxElements));
  const psScript = `
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    Add-Type @"
      using System;
      using System.Runtime.InteropServices;
      public class Win32Fg {
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
      }
"@
    $hwnd = [Win32Fg]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero) { Write-Output '{"windowTitle":"","processId":0,"elements":[]}'; exit 0 }
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    $title = $root.Current.Name
    $pidVal = $root.Current.ProcessId
    $cond = [System.Windows.Automation.Condition]::TrueCondition
    $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    $items = @()
    $count = [Math]::Min($all.Count, ${limit * 3})
    for ($i = 0; $i -lt $count; $i++) {
      $el = $all.Item($i)
      $name = $el.Current.Name
      if ($name -and $name.Trim().Length -gt 0) {
        $rect = $el.Current.BoundingRectangle
        $boundsObj = $null
        if ($rect -and -not [double]::IsInfinity($rect.Width) -and -not [double]::IsInfinity($rect.Height) -and $rect.Width -gt 0 -and $rect.Height -gt 0) {
          $boundsObj = @{
            x = [int][Math]::Round($rect.X)
            y = [int][Math]::Round($rect.Y)
            width = [int][Math]::Round($rect.Width)
            height = [int][Math]::Round($rect.Height)
          }
        }
        $items += [PSCustomObject]@{
          type = $el.Current.ControlType.ProgrammaticName -replace '^ControlType\\.', ''
          name = $name.Trim().Substring(0, [Math]::Min(120, $name.Trim().Length))
          bounds = $boundsObj
        }
        if ($items.Count -ge ${limit}) { break }
      }
    }
    [PSCustomObject]@{ windowTitle = $title; processId = $pidVal; elements = $items } | ConvertTo-Json -Depth 3 -Compress
  `;

  try {
    const { stdout } = await execFileAsync(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript],
      { timeout: 8000, windowsHide: true }
    );
    const parsed = JSON.parse(stdout.trim() || "{}") as {
      windowTitle?: string;
      processId?: number;
      elements?: UiTreeElement[];
    };
    const elements = Array.isArray(parsed.elements) ? parsed.elements : [];
    const windowTitle = String(parsed.windowTitle ?? "");
    const processId = Number(parsed.processId ?? 0);

    const summaryText = [
      `Active Window: ${windowTitle || "(unknown)"} (PID ${processId})`,
      ...elements.slice(0, 20).map((e) => `- [${e.type}] ${e.name}`),
    ].join("\n");

    return {
      ok: true,
      windowTitle,
      processId,
      elements,
      summaryText,
      durationMs: Math.round(performance.now() - start),
    };
  } catch (err) {
    return {
      ok: false,
      windowTitle: "",
      processId: 0,
      elements: [],
      summaryText: "",
      durationMs: Math.round(performance.now() - start),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
