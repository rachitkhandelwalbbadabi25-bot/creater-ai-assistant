// ════════════════════════════════════════════════════════════════════════════════
// src/tools/osFastControls.ts — Sub-200ms Zero-LLM OS Controls (#49)
// Handles instant Windows hardware/media/screen actions without invoking Ollama:
//   - volume up/down/set/mute
//   - brightness up/down/set
//   - media play/pause/next/prev
//   - lock screen
//   - quick screenshot saved to data/screenshots
// ════════════════════════════════════════════════════════════════════════════════

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync } from "node:fs";
import path from "node:path";

const execFileAsync = promisify(execFile);

export type OsControlAction =
  | { type: "volume_set"; value: number }
  | { type: "volume_step"; delta: number }
  | { type: "volume_mute" }
  | { type: "brightness_set"; value: number }
  | { type: "media"; command: "play_pause" | "next" | "prev" }
  | { type: "lock_screen" }
  | { type: "screenshot" };

export interface OsControlResult {
  handled: boolean;
  action?: OsControlAction["type"];
  reply: string;
  filePath?: string;
  durationMs: number;
}

/**
 * Damerau-Levenshtein distance (adjacent transpositions count as 1 edit)
 * for fast, typo-tolerant OS command matching.
 */
function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        dp[i]![j] = Math.min(dp[i]![j]!, dp[i - 2]![j - 2]! + cost);
      }
    }
  }
  return dp[m]![n]!;
}

function normalizeOsToken(token: string): string {
  if (token.length < 3 || /^\d+%?$/.test(token)) return token;
  if (
    token === "vol" ||
    token === "volm" ||
    token === "vlm" ||
    token === "volum" ||
    token === "volumn" ||
    token === "sound" ||
    token === "audio"
  ) {
    return "volume";
  }
  // Catch transposed/extra-letter typos like "vlomume", "voulme", "volmue", "volumme"
  if (
    token.startsWith("v") &&
    token.length >= 5 &&
    token.length <= 9 &&
    token.includes("o") &&
    token.includes("l") &&
    token.includes("u") &&
    token.includes("m")
  ) {
    return "volume";
  }
  if (token.length >= 5 && token.length <= 9 && damerauLevenshtein(token, "volume") <= 2) {
    return "volume";
  }
  if (token.length >= 6 && token.length <= 12 && damerauLevenshtein(token, "brightness") <= 2) {
    return "brightness";
  }
  if (token.length >= 6 && token.length <= 10) {
    const dInc = damerauLevenshtein(token, "increase");
    const dDec = damerauLevenshtein(token, "decrease");
    if (dDec <= 2 && dDec < dInc) return "decrease";
    if (dInc <= 2 && dInc < dDec) return "increase";
  }
  return token;
}

/**
 * Deterministic sub-1ms Hinglish/English parser for instant OS hardware commands.
 * Supports natural verbs and common typos (e.g. "increaes vlomume to 90").
 * Returns null if the message is not a direct OS control command.
 */
export function parseFastOsControl(rawInput: string): OsControlAction | null {
  const rawLower = rawInput.trim().toLowerCase();
  if (!rawLower || rawLower.length > 90) return null;

  const text = rawLower
    .split(/\s+/)
    .map(normalizeOsToken)
    .join(" ");

  // Volume set: "volume 40", "volume 70 kar", "set volume to 50%", "increase volume to 90", "increaes vlomume to 90"
  const volSet = text.match(
    /^(?:(?:set|increase|decrease|raise|lower|turn\s+up|turn\s+down|change|make|put|boost|bring)\s+)?(?:volume|awaaz|awaz)\s*(?:up|down|to|at|on|pe|par|kar|karo|set|kr|karde|kar\s+de)?\s*(\d{1,3})\s*%?(?:\s*(?:pe|par|kar|karo|kr|karde|kar\s*de|please|pls|bro|yaar))?$/i
  );
  if (volSet?.[1]) {
    const value = Math.max(0, Math.min(100, Number(volSet[1])));
    return { type: "volume_set", value };
  }

  // Volume mute / unmute
  if (/^(?:mute|unmute|volume\s+mute|awaaz\s+band|awaz\s+band|sound\s+mute)(?:\s+(?:kar|karo|karde|kar\s*de))?$/i.test(text)) {
    return { type: "volume_mute" };
  }

  // Volume up / down (without explicit number)
  if (
    /^(?:(?:increase|raise|turn\s+up|boost)\s+(?:the\s+)?(?:volume|awaaz|awaz)|(?:volume|awaaz|awaz)\s+(?:up|badha|badhao|zyada|high|increase)(?:\s+(?:kar|karo|karde|bro|yaar))?|louder)$/i.test(
      text
    )
  ) {
    return { type: "volume_step", delta: 10 };
  }
  if (
    /^(?:(?:decrease|lower|turn\s+down|reduce)\s+(?:the\s+)?(?:volume|awaaz|awaz)|(?:volume|awaaz|awaz)\s+(?:down|kam|low|ghata|decrease)(?:\s+(?:kar|karo|karde|bro|yaar))?|quieter)$/i.test(
      text
    )
  ) {
    return { type: "volume_step", delta: -10 };
  }

  // Brightness set: "brightness 60", "increase brightness to 80%", "brightness full", "brightness kam"
  const brightSet = text.match(
    /^(?:(?:set|increase|decrease|raise|lower|change|make)\s+)?brightness\s*(?:up|down|to|at|on|pe|par|kar|karo|set)?\s*(\d{1,3})\s*%?(?:\s*(?:pe|par|kar|karo|kr|karde|kar\s*de|please|pls|bro|yaar))?$/i
  );
  if (brightSet?.[1]) {
    const value = Math.max(5, Math.min(100, Number(brightSet[1])));
    return { type: "brightness_set", value };
  }
  if (/^brightness\s+(?:full|max|100)(?:\s+(?:kar|karo|karde))?$/i.test(text)) {
    return { type: "brightness_set", value: 100 };
  }
  if (/^brightness\s+(?:low|kam|dim|night)(?:\s+(?:kar|karo|karde))?$/i.test(text)) {
    return { type: "brightness_set", value: 25 };
  }

  // Media controls
  if (/^(?:next\s+(?:song|track|gaana)|agla\s+gaana|skip\s+track)$/i.test(text)) {
    return { type: "media", command: "next" };
  }
  if (/^(?:prev(?:ious)?\s+(?:song|track|gaana)|pichla\s+gaana)$/i.test(text)) {
    return { type: "media", command: "prev" };
  }
  if (/^(?:pause\s+(?:music|song|media)|resume\s+(?:music|song|media)|play\s*\/?\s*pause)$/i.test(text)) {
    return { type: "media", command: "play_pause" };
  }

  // Lock screen
  if (/^(?:\/lock|lock\s+(?:screen|pc|laptop)|laptop\s+lock(?:\s+kar)?)$/i.test(text)) {
    return { type: "lock_screen" };
  }

  // Quick screenshot
  if (/^(?:\/screenshot|take\s+screenshot|screenshot\s+(?:le|lo|kar|capture))$/i.test(text)) {
    return { type: "screenshot" };
  }

  return null;
}

async function runPs(script: string): Promise<string> {
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
    { timeout: 6000 }
  );
  return stdout.trim();
}

export async function executeFastOsControl(
  action: OsControlAction,
  opts?: { dryRun?: boolean }
): Promise<OsControlResult> {
  const started = Date.now();
  if (opts?.dryRun) {
    return {
      handled: true,
      action: action.type,
      reply: `⚡ [Dry-Run] OS action ready: ${JSON.stringify(action)}`,
      durationMs: Date.now() - started,
    };
  }

  try {
    switch (action.type) {
      case "volume_mute": {
        await runPs(`(New-Object -ComObject WScript.Shell).SendKeys([char]173)`);
        return { handled: true, action: action.type, reply: "🔇 Volume mute/unmute toggle kar diya bro!", durationMs: Date.now() - started };
      }
      case "volume_step": {
        const key = action.delta > 0 ? 175 : 174;
        const steps = Math.max(1, Math.round(Math.abs(action.delta) / 2));
        await runPs(`$ws = New-Object -ComObject WScript.Shell; 1..${steps} | ForEach-Object { $ws.SendKeys([char]${key}) }`);
        return {
          handled: true,
          action: action.type,
          reply: action.delta > 0 ? "🔊 Volume badha diya bro!" : "🔉 Volume kam kar diya bro!",
          durationMs: Date.now() - started,
        };
      }
      case "volume_set": {
        const steps = Math.round(action.value / 2);
        await runPs(
          `$ws = New-Object -ComObject WScript.Shell; 1..50 | ForEach-Object { $ws.SendKeys([char]174) }; 1..${steps} | ForEach-Object { $ws.SendKeys([char]175) }`
        );
        return {
          handled: true,
          action: action.type,
          reply: `🔊 Volume ~${action.value}% set kar diya bro!`,
          durationMs: Date.now() - started,
        };
      }
      case "brightness_set": {
        await runPs(
          `(Get-WmiObject -Namespace root/WMI -Class WmiMonitorBrightnessMethods).WmiSetBrightness(1, ${action.value})`
        );
        return {
          handled: true,
          action: action.type,
          reply: `☀️ Brightness ${action.value}% set kar diya bro!`,
          durationMs: Date.now() - started,
        };
      }
      case "media": {
        const keyMap = { play_pause: 179, next: 176, prev: 177 };
        await runPs(`(New-Object -ComObject WScript.Shell).SendKeys([char]${keyMap[action.command]})`);
        return {
          handled: true,
          action: action.type,
          reply: `🎵 Media ${action.command.replace("_", "/")} kar diya bro!`,
          durationMs: Date.now() - started,
        };
      }
      case "lock_screen": {
        await runPs(`rundll32.exe user32.dll,LockWorkStation`);
        return {
          handled: true,
          action: action.type,
          reply: "🔒 Laptop lock kar diya bro!",
          durationMs: Date.now() - started,
        };
      }
      case "screenshot": {
        const outDir = path.resolve(process.cwd(), "data", "screenshots");
        mkdirSync(outDir, { recursive: true });
        const outPath = path.join(outDir, `screen_${Date.now()}.png`);
        const escaped = outPath.replace(/'/g, "''");
        await runPs(
          `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; ` +
            `$b = [System.Windows.Forms.SystemInformation]::VirtualScreen; ` +
            `$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height; ` +
            `$g = [System.Drawing.Graphics]::FromImage($bmp); ` +
            `$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size); ` +
            `$bmp.Save('${escaped}', [System.Drawing.Imaging.ImageFormat]::Png); ` +
            `$g.Dispose(); $bmp.Dispose()`
        );
        return {
          handled: true,
          action: action.type,
          filePath: outPath,
          reply: `📸 Screenshot save kar diya: \`${outPath}\``,
          durationMs: Date.now() - started,
        };
      }
    }
  } catch (err) {
    return {
      handled: true,
      action: action.type,
      reply: `⚠️ OS control error (${action.type}): ${err instanceof Error ? err.message : String(err)}`,
      durationMs: Date.now() - started,
    };
  }
}

export async function tryHandleFastOsControl(
  rawInput: string,
  opts?: { dryRun?: boolean }
): Promise<OsControlResult> {
  const parsed = parseFastOsControl(rawInput);
  if (!parsed) return { handled: false, reply: "", durationMs: 0 };
  return executeFastOsControl(parsed, opts);
}
