// ════════════════════════════════════════════════════════════════════════════════
// src/cua/showNumbersOverlay.ts — Opensky-Style "Show Numbers" & Guide Overlay
// Assigns 1-based numbers to active window UIA elements so voice/text commands
// like "click 3" execute with zero vision-LLM latency, plus lightweight WinForms
// click-through overlay badges and Guide/Dry-Run highlight boxes.
// ════════════════════════════════════════════════════════════════════════════════

import { spawn } from "child_process";
import { readActiveWindowUiTree, type UiTreeElement } from "../tools/screenVisionLite.js";

export interface NumberedUiElement {
  index: number;
  type: string;
  name: string;
  bounds: { x: number; y: number; width: number; height: number };
  center: { x: number; y: number };
}

export interface OverlayBox {
  index?: number;
  label?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
}

let lastNumberedScan: NumberedUiElement[] = [];

export function getLastNumberedScan(): NumberedUiElement[] {
  return lastNumberedScan;
}

export function setLastNumberedScan(items: NumberedUiElement[]): void {
  lastNumberedScan = items;
}

/**
 * Parses commands like "click 3", "tap 2", "press 4", "number 1", or "3".
 */
export function parseNumberedClickCommand(rawInput: string): number | null {
  const text = rawInput.trim().toLowerCase();
  if (!text || text.length > 40) return null;

  const match = text.match(
    /^(?:(?:click|tap|press|select|open|number|dabao|chuno)\s*(?:on\s+|number\s+|#\s*)?)?(\d{1,3})$/i
  );
  if (!match?.[1]) return null;
  const num = Number(match[1]);
  return Number.isInteger(num) && num > 0 ? num : null;
}

/**
 * Converts raw UIA elements with valid bounding boxes into 1-based NumberedUiElements.
 */
export function buildNumberedElements(elements: UiTreeElement[]): NumberedUiElement[] {
  const numbered: NumberedUiElement[] = [];
  for (const el of elements) {
    if (!el.bounds || el.bounds.width <= 0 || el.bounds.height <= 0) continue;
    const index = numbered.length + 1;
    numbered.push({
      index,
      type: el.type,
      name: el.name,
      bounds: el.bounds,
      center: {
        x: Math.round(el.bounds.x + el.bounds.width / 2),
        y: Math.round(el.bounds.y + el.bounds.height / 2),
      },
    });
  }
  return numbered;
}

/**
 * Scans the active Windows foreground app via UIA and caches numbered elements.
 */
export async function scanNumberedUiElements(maxElements = 30): Promise<{
  ok: boolean;
  windowTitle: string;
  elements: NumberedUiElement[];
  error?: string;
}> {
  const tree = await readActiveWindowUiTree(maxElements);
  if (!tree.ok) {
    return {
      ok: false,
      windowTitle: tree.windowTitle,
      elements: [],
      error: tree.error,
    };
  }
  const elements = buildNumberedElements(tree.elements);
  lastNumberedScan = elements;
  return {
    ok: true,
    windowTitle: tree.windowTitle,
    elements,
  };
}

/**
 * Resolves a numbered UI element by index or command string (e.g. "click 3").
 */
export async function resolveNumberedElement(
  indexOrCommand: number | string,
  autoScanIfEmpty = true
): Promise<NumberedUiElement | null> {
  const index =
    typeof indexOrCommand === "number" ? indexOrCommand : parseNumberedClickCommand(indexOrCommand);
  if (!index) return null;

  if (lastNumberedScan.length === 0 && autoScanIfEmpty) {
    await scanNumberedUiElements();
  }
  return lastNumberedScan.find((el) => el.index === index) ?? null;
}

/**
 * Renders a lightweight, click-through topmost Windows Forms overlay with
 * numbered badges or Guide highlight boxes for `durationMs` milliseconds.
 * Non-blocking and zero Electron RAM overhead.
 */
export function showOverlayBoxes(boxes: OverlayBox[], durationMs = 3500): boolean {
  if (process.platform !== "win32" || boxes.length === 0) return false;

  const safeDuration = Math.min(Math.max(durationMs, 500), 15000);
  const payload = JSON.stringify(boxes.slice(0, 40));
  const b64 = Buffer.from(payload, "utf8").toString("base64");

  const psScript = `
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    Add-Type @"
      using System;
      using System.Runtime.InteropServices;
      public class OverlayWin32 {
        [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
        [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
      }
"@
    $json = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String("${b64}"))
    $boxes = $json | ConvertFrom-Json
    $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen

    $form = New-Object System.Windows.Forms.Form
    $form.FormBorderStyle = 'None'
    $form.StartPosition = 'Manual'
    $form.Location = New-Object System.Drawing.Point($bounds.X, $bounds.Y)
    $form.Size = New-Object System.Drawing.Size($bounds.Width, $bounds.Height)
    $form.TopMost = $true
    $form.ShowInTaskbar = $false
    $form.BackColor = [System.Drawing.Color]::Magenta
    $form.TransparencyKey = [System.Drawing.Color]::Magenta

    $form.Add_Shown({
      $exStyle = [OverlayWin32]::GetWindowLong($form.Handle, -20)
      [OverlayWin32]::SetWindowLong($form.Handle, -20, $exStyle -bor 0x80000 -bor 0x20) | Out-Null
    })

    $form.Add_Paint({
      param($sender, $e)
      $g = $e.Graphics
      $font = New-Object System.Drawing.Font("Segoe UI", 10, [System.Drawing.FontStyle]::Bold)
      $textBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
      foreach ($b in $boxes) {
        $rx = [int]($b.x - $bounds.X)
        $ry = [int]($b.y - $bounds.Y)
        $rw = [Math]::Max(16, [int]$b.width)
        $rh = [Math]::Max(16, [int]$b.height)
        $penColor = if ($b.color) { [System.Drawing.ColorTranslator]::FromHtml($b.color) } else { [System.Drawing.Color]::FromArgb(0, 210, 255) }
        $pen = New-Object System.Drawing.Pen($penColor, 2)
        $g.DrawRectangle($pen, $rx, $ry, $rw, $rh)
        if ($null -ne $b.index -or $b.label) {
          $tag = if ($null -ne $b.index) { "$($b.index)" } else { "$($b.label)" }
          $badgeBrush = New-Object System.Drawing.SolidBrush($penColor)
          $badgeW = [Math]::Max(22, $tag.Length * 9 + 10)
          $g.FillRectangle($badgeBrush, $rx, [Math]::Max(0, $ry - 20), $badgeW, 20)
          $g.DrawString($tag, $font, $textBrush, $rx + 4, [Math]::Max(0, $ry - 18))
          $badgeBrush.Dispose()
        }
        $pen.Dispose()
      }
      $font.Dispose()
      $textBrush.Dispose()
    })

    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = ${safeDuration}
    $timer.Add_Tick({
      $timer.Stop()
      $form.Close()
    })
    $timer.Start()
    [System.Windows.Forms.Application]::Run($form)
  `;

  try {
    const child = spawn(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript],
      { detached: true, windowsHide: true, stdio: "ignore" }
    );
    child.unref();
    return true;
  } catch {
    return false;
  }
}
