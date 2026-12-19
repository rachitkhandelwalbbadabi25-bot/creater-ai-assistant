// ════════════════════════════════════════════════════════════════════════════════
// src/tools/instantSearchAndWindow.ts — Instant PC File Search + Visible Window Helper
// 1. Uses Everything CLI (`es.exe`) on Windows for <10ms whole-PC search with
//    automatic fast-glob fallback across user directories (Downloads/Documents/Desktop).
// 2. Native Windows window listing & safe focus recovery so visible on-screen
//    automation works cleanly even if the user switches screens mid-task.
// ════════════════════════════════════════════════════════════════════════════════

import { execFile, spawnSync } from "child_process";
import { promisify } from "util";
import * as os from "os";
import * as path from "path";
import * as fs from "fs";
import fg from "fast-glob";
import { createLogger } from "@utils/logger.js";

const execFileAsync = promisify(execFile);
const log = createLogger("tools/instantSearchAndWindow");

export interface InstantSearchOptions {
  /** Max results to return (default 15) */
  limit?: number;
  /** Optional root directory to scope search */
  directory?: string;
  /** Optional file extension filter e.g. "pdf" or ".pdf" */
  extension?: string;
}

export interface InstantSearchResult {
  backend: "everything-cli" | "fast-glob";
  matches: string[];
  durationMs: number;
}

let hasEverythingCache: boolean | null = null;

export function isEverythingCliAvailable(): boolean {
  if (hasEverythingCache !== null) return hasEverythingCache;
  if (process.platform !== "win32") {
    hasEverythingCache = false;
    return false;
  }
  try {
    const res = spawnSync("where.exe", ["es.exe"], { stdio: "ignore", windowsHide: true });
    hasEverythingCache = res.status === 0;
  } catch {
    hasEverythingCache = false;
  }
  return hasEverythingCache;
}

/**
 * Instant whole-PC file search.
 * Uses voidtools Everything (`es.exe`) when installed (<10ms across all drives),
 * and gracefully falls back to `fast-glob` across standard user folders.
 */
export async function instantFileSearch(
  query: string,
  options: InstantSearchOptions = {}
): Promise<InstantSearchResult> {
  const start = performance.now();
  const limit = Math.max(1, Math.min(100, options.limit ?? 15));
  const cleanQuery = query.trim();
  const ext = options.extension?.replace(/^\./, "").toLowerCase();

  if (!cleanQuery && !ext) {
    return { backend: "fast-glob", matches: [], durationMs: 0 };
  }

  // 1. Fast path: Everything CLI (`es.exe`)
  if (isEverythingCliAvailable()) {
    try {
      const args: string[] = ["-n", String(limit)];
      if (options.directory) {
        args.push("-path", options.directory);
      }
      if (ext) {
        args.push(`ext:${ext}`);
      }
      if (cleanQuery) {
        args.push(cleanQuery);
      }
      const { stdout } = await execFileAsync("es.exe", args, {
        timeout: 4000,
        windowsHide: true,
      });
      const matches = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
        .slice(0, limit);

      return {
        backend: "everything-cli",
        matches,
        durationMs: Math.round(performance.now() - start),
      };
    } catch (err) {
      log.warn("Everything CLI search failed, falling back to fast-glob", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. Fallback: fast-glob across target dir or standard Windows user directories
  const home = os.homedir();
  const roots = options.directory
    ? [options.directory]
    : [
        path.join(home, "Downloads"),
        path.join(home, "Documents"),
        path.join(home, "Desktop"),
      ].filter((d) => fs.existsSync(d));

  const escapedQuery = cleanQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = ext
    ? `**/*${escapedQuery ? `${escapedQuery}*` : ""}.${ext}`
    : `**/*${escapedQuery}*`;

  const matches: string[] = [];
  for (const root of roots) {
    if (matches.length >= limit) break;
    try {
      const found = await fg(pattern, {
        cwd: root,
        absolute: true,
        caseSensitiveMatch: false,
        deep: 4,
        onlyFiles: true,
        suppressErrors: true,
        ignore: ["**/node_modules/**", "**/.git/**", "**/dist/**"],
      });
      for (const file of found) {
        matches.push(file);
        if (matches.length >= limit) break;
      }
    } catch {
      // skip unreadable directory
    }
  }

  return {
    backend: "fast-glob",
    matches,
    durationMs: Math.round(performance.now() - start),
  };
}

// ─── Visible Windows Window Manager ──────────────────────────────────────────────

export interface VisibleWindowInfo {
  pid: number;
  processName: string;
  title: string;
}

/**
 * Lists currently visible top-level Windows application windows (title + PID + process).
 */
export async function listVisibleWindows(): Promise<VisibleWindowInfo[]> {
  if (process.platform !== "win32") return [];
  try {
    const ps =
      "Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object Id, ProcessName, MainWindowTitle | ConvertTo-Json -Compress";
    const { stdout } = await execFileAsync("powershell", ["-NoProfile", "-Command", ps], {
      timeout: 5000,
      windowsHide: true,
    });
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr.map((item: { Id?: number; ProcessName?: string; MainWindowTitle?: string }) => ({
      pid: Number(item.Id ?? 0),
      processName: String(item.ProcessName ?? ""),
      title: String(item.MainWindowTitle ?? ""),
    }));
  } catch (err) {
    log.warn("listVisibleWindows failed", { error: err instanceof Error ? err.message : String(err) });
    return [];
  }
}

/**
 * Safely brings a visible window matching `titleOrProcess` to the foreground on Windows
 * (used when the user wants live on-screen automation or after switching screens).
 */
export async function focusWindowByTitle(titleOrProcess: string): Promise<boolean> {
  if (process.platform !== "win32" || !titleOrProcess.trim()) return false;
  const safeNeedle = titleOrProcess.replace(/'/g, "''");
  const ps = [
    "$wshell = New-Object -ComObject WScript.Shell;",
    `$proc = Get-Process | Where-Object { $_.MainWindowTitle -like '*${safeNeedle}*' -or $_.ProcessName -like '*${safeNeedle}*' } | Select-Object -First 1;`,
    "if ($proc) { $wshell.AppActivate($proc.Id) } else { $false }",
  ].join(" ");

  try {
    const { stdout } = await execFileAsync("powershell", ["-NoProfile", "-Command", ps], {
      timeout: 4000,
      windowsHide: true,
    });
    return stdout.trim().toLowerCase() === "true";
  } catch {
    return false;
  }
}
