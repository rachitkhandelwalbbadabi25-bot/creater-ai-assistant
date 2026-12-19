// ════════════════════════════════════════════════════════════════════════════════
// src/tools/memoryBackup.ts — Indestructible AI Brain Auto-Backup
// Safely backs up SQLite memory (`creater.db`) + vector memory (`vectors.db`)
// with automatic rotation (keeps last N backups) and optional rclone cloud sync.
// ════════════════════════════════════════════════════════════════════════════════

import * as fs from "fs";
import * as path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { env, PROJECT_ROOT } from "@config/index.js";
import { getDB } from "@memory/db.js";
import { createLogger } from "@utils/logger.js";

const execFileAsync = promisify(execFile);
const log = createLogger("tools/memoryBackup");

export interface BackupOptions {
  /** Destination directory for backups (default: <PROJECT_ROOT>/data/backups) */
  backupRootDir?: string;
  /** Keep only the latest N backups (default 7) */
  maxBackups?: number;
  /** Optional rclone remote target e.g. "gdrive:CreaterBackups" */
  rcloneRemote?: string;
}

export interface BackupResult {
  ok: boolean;
  backupDir: string;
  filesBackedUp: string[];
  totalBytes: number;
  prunedCount: number;
  rcloneSynced: boolean;
  durationMs: number;
  error?: string;
}

function makeTimestampSlug(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join("-") + "_" + [pad(date.getHours()), pad(date.getMinutes()), pad(date.getSeconds())].join("-");
}

function pruneOldBackups(backupRoot: string, maxBackups: number): number {
  if (!fs.existsSync(backupRoot)) return 0;
  const dirs = fs
    .readdirSync(backupRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith("backup-"))
    .map((d) => ({
      name: d.name,
      fullPath: path.join(backupRoot, d.name),
      mtimeMs: fs.statSync(path.join(backupRoot, d.name)).mtimeMs,
    }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  let pruned = 0;
  for (const old of dirs.slice(maxBackups)) {
    try {
      fs.rmSync(old.fullPath, { recursive: true, force: true });
      pruned++;
    } catch {
      // ignore locked folder
    }
  }
  return pruned;
}

/**
 * Runs a safe local backup of Creater AI's memory & vector databases.
 */
export async function runBrainBackup(options: BackupOptions = {}): Promise<BackupResult> {
  const start = performance.now();
  const backupRoot = options.backupRootDir ?? path.join(PROJECT_ROOT, "data", "backups");
  const maxBackups = Math.max(1, options.maxBackups ?? 7);
  const backupDir = path.join(backupRoot, `backup-${makeTimestampSlug()}`);

  const filesBackedUp: string[] = [];
  let totalBytes = 0;
  let rcloneSynced = false;

  try {
    fs.mkdirSync(backupDir, { recursive: true });

    // 1. Main SQLite DB (prefer atomic VACUUM INTO, fallback to file copy)
    const mainDest = path.join(backupDir, "creater.db");
    let usedVacuum = false;
    try {
      const db = getDB();
      if (typeof db.exec === "function") {
        const escaped = mainDest.replace(/'/g, "''");
        db.exec(`VACUUM INTO '${escaped}'`);
        if (fs.existsSync(mainDest)) {
          usedVacuum = true;
        }
      }
    } catch {
      usedVacuum = false;
    }

    if (!usedVacuum && fs.existsSync(env.SQLITE_DB_PATH)) {
      fs.copyFileSync(env.SQLITE_DB_PATH, mainDest);
    }

    if (fs.existsSync(mainDest)) {
      filesBackedUp.push("creater.db");
      totalBytes += fs.statSync(mainDest).size;
    }

    // 2. sqlite-vec vector DB (if exists)
    const vecSrc = path.join(env.VECTOR_DB_PATH, "vectors.db");
    if (fs.existsSync(vecSrc)) {
      const vecDest = path.join(backupDir, "vectors.db");
      fs.copyFileSync(vecSrc, vecDest);
      filesBackedUp.push("vectors.db");
      totalBytes += fs.statSync(vecDest).size;
    }

    // 3. Optional rclone encrypted cloud sync
    const remote = options.rcloneRemote?.trim();
    if (remote && filesBackedUp.length > 0) {
      try {
        await execFileAsync("rclone", ["copy", backupDir, `${remote}/${path.basename(backupDir)}`], {
          timeout: 30_000,
          windowsHide: true,
        });
        rcloneSynced = true;
      } catch (rcloneErr) {
        log.warn("rclone cloud sync skipped/failed (local backup still safe)", {
          error: rcloneErr instanceof Error ? rcloneErr.message : String(rcloneErr),
        });
      }
    }

    const prunedCount = pruneOldBackups(backupRoot, maxBackups);
    const durationMs = Math.round(performance.now() - start);
    log.info("Brain backup completed", { backupDir, filesBackedUp, totalBytes, prunedCount, durationMs });

    return {
      ok: true,
      backupDir,
      filesBackedUp,
      totalBytes,
      prunedCount,
      rcloneSynced,
      durationMs,
    };
  } catch (err) {
    return {
      ok: false,
      backupDir,
      filesBackedUp,
      totalBytes,
      prunedCount: 0,
      rcloneSynced: false,
      durationMs: Math.round(performance.now() - start),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
