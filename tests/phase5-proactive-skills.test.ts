import { describe, test, expect } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { sendNtfyAlert } from "../src/proactive/ntfyClient.js";
import {
  ProactiveFolderWatcher,
  classifyFileCategory,
  buildProactiveFileSuggestion,
  type WatchedFileEvent,
} from "../src/proactive/folderWatcher.js";
import { listFabricPatterns, runFabricPattern } from "../src/skills/fabricPatterns.js";

describe("Phase 5: ntfy Push Alerts, Chokidar Folder Watcher & Fabric Skill Patterns", () => {
  test("sendNtfyAlert gracefully skips when topic is empty and delivers when topic is set", async () => {
    const skipped = await sendNtfyAlert({ message: "test", topic: "" });
    expect(skipped.sent).toBe(false);
    expect(skipped.skipped).toBe(true);

    let capturedUrl = "";
    let capturedTitle = "";
    let capturedBody = "";

    const delivered = await sendNtfyAlert({
      topic: "creater-test-topic",
      title: "Creater AI Alert",
      message: "Bro deadline 1 hour me hai!",
      priority: "high",
      tags: ["bell"],
      fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(url);
        capturedTitle = (init?.headers as Record<string, string>)?.["Title"] ?? "";
        capturedBody = String(init?.body ?? "");
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });

    expect(delivered.sent).toBe(true);
    expect(capturedUrl).toContain("ntfy.sh/creater-test-topic");
    expect(capturedTitle).toBe("Creater AI Alert");
    expect(capturedBody).toContain("deadline");
  });

  test("ProactiveFolderWatcher classifies files and detects new files while ignoring .crdownload", async () => {
    expect(classifyFileCategory("resume.pdf")).toBe("document");
    expect(classifyFileCategory("expenses.xlsx")).toBe("spreadsheet");
    expect(classifyFileCategory("app.ts")).toBe("code");
    expect(buildProactiveFileSuggestion("resume.pdf", "document")).toContain("summary");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "creater-watch-"));
    const watcher = new ProactiveFolderWatcher();
    const events: WatchedFileEvent[] = [];

    try {
      watcher.onFileDetected((ev) => events.push(ev));
      expect(watcher.start([tmpDir])).toBe(true);

      // Give chokidar a brief moment to attach FS listener
      await new Promise((r) => setTimeout(r, 150));

      // Write an ignored temp download + a real PDF
      fs.writeFileSync(path.join(tmpDir, "temp.crdownload"), "partial");
      fs.writeFileSync(path.join(tmpDir, "notes.pdf"), "fake pdf content");

      // Wait for awaitWriteFinish (400ms stability)
      await new Promise((r) => setTimeout(r, 850));

      expect(events.length).toBe(1);
      expect(events[0]?.fileName).toBe("notes.pdf");
      expect(events[0]?.category).toBe("document");
    } finally {
      await watcher.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Fabric skill patterns expose 10+ ready skills and execute cleanly", async () => {
    const patterns = listFabricPatterns();
    expect(patterns.length).toBeGreaterThanOrEqual(10);

    const res = await runFabricPattern("summarize_hinglish", "Local AI runs fast on 16GB RAM.", {
      invokeLlm: async (sys, input) => `[${sys.slice(0, 20)}] -> ${input}`,
    });

    expect(res.ok).toBe(true);
    expect(res.output).toContain("Local AI runs fast");

    const missing = await runFabricPattern("nonexistent_skill", "hello");
    expect(missing.ok).toBe(false);
  });
});
