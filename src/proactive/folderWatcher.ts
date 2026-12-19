// ════════════════════════════════════════════════════════════════════════════════
// src/proactive/folderWatcher.ts — Proactive Chokidar Folder Watcher
// Watches Downloads / project folders with near-zero CPU, ignores incomplete
// browser temp files (.crdownload/.part/.tmp), classifies new files, and emits
// proactive Hinglish suggestions.
// ════════════════════════════════════════════════════════════════════════════════

import * as path from "path";
import * as os from "os";
import * as fs from "fs";
import chokidar, { type FSWatcher } from "chokidar";
import { createLogger } from "@utils/logger.js";

const log = createLogger("proactive/folderWatcher");

export type FileCategory =
  | "document"
  | "spreadsheet"
  | "image"
  | "video"
  | "audio"
  | "archive"
  | "code"
  | "other";

export interface WatchedFileEvent {
  filePath: string;
  fileName: string;
  extension: string;
  category: FileCategory;
  suggestion: string;
  detectedAt: string;
}

const IGNORED_TEMP_EXTENSIONS = new Set([".crdownload", ".part", ".tmp", ".download", ".partial"]);

export function classifyFileCategory(filePath: string): FileCategory {
  const ext = path.extname(filePath).toLowerCase();
  if ([".pdf", ".docx", ".doc", ".txt", ".md", ".pptx"].includes(ext)) return "document";
  if ([".xlsx", ".xls", ".csv", ".ods"].includes(ext)) return "spreadsheet";
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg"].includes(ext)) return "image";
  if ([".mp4", ".mkv", ".mov", ".avi", ".webm"].includes(ext)) return "video";
  if ([".mp3", ".wav", ".m4a", ".ogg", ".flac"].includes(ext)) return "audio";
  if ([".zip", ".rar", ".7z", ".tar", ".gz"].includes(ext)) return "archive";
  if ([".ts", ".tsx", ".js", ".jsx", ".py", ".json", ".yaml", ".yml", ".sql"].includes(ext)) return "code";
  return "other";
}

export function buildProactiveFileSuggestion(fileName: string, category: FileCategory): string {
  switch (category) {
    case "document":
      return `Naya document aaya hai (${fileName}) — summary ya key points nikal du bro?`;
    case "spreadsheet":
      return `Nayi spreadsheet aayi hai (${fileName}) — totals/insights analyze kar du?`;
    case "image":
      return `Nayi image aayi hai (${fileName}) — OCR ya explain kar du?`;
    case "archive":
      return `Naya archive (${fileName}) download hua hai — extract karke organize kar du?`;
    case "code":
      return `Nayi code file (${fileName}) mili hai — review ya explain kar du?`;
    default:
      return `Nayi file detect hui hai (${fileName}) — organize kar du?`;
  }
}

export class ProactiveFolderWatcher {
  private watcher: FSWatcher | null = null;
  private listeners: Array<(event: WatchedFileEvent) => void> = [];

  public onFileDetected(cb: (event: WatchedFileEvent) => void): () => void {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== cb);
    };
  }

  public start(directories?: string[]): boolean {
    if (this.watcher) return true;

    const targets = (
      directories && directories.length > 0
        ? directories
        : [path.join(os.homedir(), "Downloads")]
    ).filter((d) => fs.existsSync(d));

    if (targets.length === 0) {
      log.warn("No existing directories to watch");
      return false;
    }

    this.watcher = chokidar.watch(targets, {
      ignoreInitial: true,
      depth: 0,
      awaitWriteFinish: {
        stabilityThreshold: 400,
        pollInterval: 100,
      },
    });

    this.watcher.on("add", (filePath: string) => {
      const ext = path.extname(filePath).toLowerCase();
      if (IGNORED_TEMP_EXTENSIONS.has(ext)) return;

      const fileName = path.basename(filePath);
      const category = classifyFileCategory(filePath);
      const event: WatchedFileEvent = {
        filePath,
        fileName,
        extension: ext,
        category,
        suggestion: buildProactiveFileSuggestion(fileName, category),
        detectedAt: new Date().toISOString(),
      };

      log.info("Proactive folder watcher detected new file", { fileName, category });
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch (err) {
          log.warn("Folder watcher listener error", { error: String(err) });
        }
      }
    });

    log.info("Proactive folder watcher started", { targets });
    return true;
  }

  public async stop(): Promise<void> {
    if (!this.watcher) return;
    await this.watcher.close();
    this.watcher = null;
    log.info("Proactive folder watcher stopped");
  }

  public isRunning(): boolean {
    return this.watcher !== null;
  }
}

export const proactiveFolderWatcher = new ProactiveFolderWatcher();
