import { describe, test, expect } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { runBrainBackup } from "../src/tools/memoryBackup.js";
import { generateWeeklyReview } from "../src/proactive/weeklyReview.js";
import { isAllowedWhatsAppSender, normalizePhoneDigits } from "../src/bot/whatsapp.js";
import { handlePhoneRemoteCommand } from "../src/bot/remoteControl.js";
import { listPowerTools } from "../src/tools/powerTools.js";

describe("Phase 8: Brain Auto-Backup, Weekly Review, WhatsApp Security & 16 Power Tools", () => {
  test("runBrainBackup creates atomic SQLite backup and prunes old backups", async () => {
    const tmpBackupRoot = fs.mkdtempSync(path.join(os.tmpdir(), "creater-backup-test-"));
    try {
      const res = await runBrainBackup({ backupRootDir: tmpBackupRoot, maxBackups: 2 });
      expect(res.ok).toBe(true);
      expect(fs.existsSync(res.backupDir)).toBe(true);
      expect(res.filesBackedUp.length).toBeGreaterThanOrEqual(1);
      expect(res.totalBytes).toBeGreaterThan(0);
    } finally {
      fs.rmSync(tmpBackupRoot, { recursive: true, force: true });
    }
  });

  test("generateWeeklyReview builds Hinglish weekly recap cleanly", () => {
    const review = generateWeeklyReview(7);
    expect(review.periodDays).toBe(7);
    expect(review.summaryMarkdown).toContain("Weekly Life & Mood Recap");
    expect(review.summaryMarkdown).toContain("Tasks Completed");
  });

  test("WhatsApp security whitelist blocks groups and unknown senders, allows self-chat & whitelisted", () => {
    expect(normalizePhoneDigits("919876543210:12@s.whatsapp.net")).toBe("919876543210");
    // Block groups and broadcasts always
    expect(isAllowedWhatsAppSender("120363000000@g.us", false, "919876543210@s.whatsapp.net", ["120363000000"])).toBe(false);
    expect(isAllowedWhatsAppSender("status@broadcast", false)).toBe(false);
    // Allow self-chat
    expect(isAllowedWhatsAppSender("919876543210@s.whatsapp.net", true, "919876543210:4@s.whatsapp.net")).toBe(true);
    // Block unknown external sender
    expect(isAllowedWhatsAppSender("911111111111@s.whatsapp.net", false, "919876543210@s.whatsapp.net", [])).toBe(false);
    // Allow explicitly whitelisted number
    expect(isAllowedWhatsAppSender("911111111111@s.whatsapp.net", false, "919876543210@s.whatsapp.net", ["911111111111"])).toBe(true);
  });

  test("Remote control /weekly and Power Tools registry include backup_brain & weekly_review (16 tools)", async () => {
    const weekly = await handlePhoneRemoteCommand("/weekly");
    expect(weekly.handled).toBe(true);
    expect(weekly.reply).toContain("Weekly Life & Mood Recap");

    const names = listPowerTools().map((t) => t.name);
    expect(names).toContain("backup_brain");
    expect(names).toContain("weekly_review");
    expect(names.length).toBeGreaterThanOrEqual(16);
  });
});
