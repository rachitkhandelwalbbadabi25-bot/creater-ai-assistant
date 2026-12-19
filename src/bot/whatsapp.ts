// ════════════════════════════════════════════════════════════════════════════════
// src/bot/whatsapp.ts — Personal WhatsApp Bot via Baileys (Pure TypeScript)
// Connects Creater AI to your personal WhatsApp without a headless browser.
// Security-first: only responds to whitelisted JIDs / self-chat ("Message Yourself")
// so random WhatsApp contacts can NEVER trigger commands on your laptop.
// ════════════════════════════════════════════════════════════════════════════════

import * as fs from "fs";
import * as path from "path";
import { PROJECT_ROOT } from "@config/index.js";
import { handlePhoneRemoteCommand } from "./remoteControl.js";
import { processMessage } from "@graph/supervisor.js";
import { createLogger } from "@utils/logger.js";

const log = createLogger("bot/whatsapp");

export interface WhatsAppBotOptions {
  /** Directory to persist Baileys auth session credentials */
  authDir?: string;
  /** Whitelisted phone numbers (digits only, e.g. ["919876543210"]). Empty = self-chat only. */
  allowedNumbers?: string[];
  /** Custom QR callback (defaults to logging QR string) */
  onQr?: (qr: string) => void;
}

export function normalizePhoneDigits(jidOrNumber: string): string {
  const beforeAt = jidOrNumber.split("@")[0] ?? "";
  const beforeColon = beforeAt.split(":")[0] ?? "";
  return beforeColon.replace(/\D/g, "");
}

/**
 * Security whitelist check:
 * - Always rejects group chats (@g.us) and broadcast statuses
 * - Allows self-chat (own number) or explicitly whitelisted numbers
 */
export function isAllowedWhatsAppSender(
  remoteJid: string,
  fromMe: boolean,
  ownJid?: string,
  allowedNumbers: string[] = []
): boolean {
  if (!remoteJid || remoteJid.endsWith("@g.us") || remoteJid === "status@broadcast") {
    return false;
  }
  const senderDigits = normalizePhoneDigits(remoteJid);
  const ownDigits = ownJid ? normalizePhoneDigits(ownJid) : "";

  if (ownDigits && senderDigits === ownDigits && fromMe) {
    return true;
  }
  if (allowedNumbers.length > 0) {
    const cleanAllowed = allowedNumbers.map((n) => n.replace(/\D/g, "")).filter(Boolean);
    return cleanAllowed.includes(senderDigits);
  }
  return false;
}

let activeSocket: any = null;

/**
 * Starts the personal WhatsApp bot using @whiskeysockets/baileys.
 * Only activates when WHATSAPP_ENABLED=true (or explicitly called with force=true).
 */
export async function startWhatsAppBot(
  options: WhatsAppBotOptions & { force?: boolean } = {}
): Promise<boolean> {
  const enabled = options.force || process.env.WHATSAPP_ENABLED === "true";
  if (!enabled) {
    log.info("WhatsApp bot disabled — set WHATSAPP_ENABLED=true to enable");
    return false;
  }

  const authDir = options.authDir ?? path.join(PROJECT_ROOT, "data", "whatsapp-auth");
  fs.mkdirSync(authDir, { recursive: true });

  const envAllowed = (process.env.ALLOWED_WHATSAPP_NUMBERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const allowedNumbers = options.allowedNumbers ?? envAllowed;

  const baileys = await import("@whiskeysockets/baileys");
  const { state, saveCreds } = await baileys.useMultiFileAuthState(authDir);

  const sock = baileys.default({
    auth: state,
    printQRInTerminal: false,
    browser: ["Creater AI", "Windows", "1.0.0"],
  });
  activeSocket = sock;

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (update: any) => {
    const { connection, qr } = update;
    if (qr) {
      if (options.onQr) {
        options.onQr(qr);
      } else {
        log.info("WhatsApp QR generated — scan in WhatsApp Linked Devices", { qrPreview: qr.slice(0, 24) });
      }
    }
    if (connection === "open") {
      log.info("WhatsApp bot connected and ready!");
    } else if (connection === "close") {
      log.warn("WhatsApp connection closed");
    }
  });

  sock.ev.on("messages.upsert", async ({ messages }: { messages: any[] }) => {
    for (const msg of messages) {
      const remoteJid: string = msg.key?.remoteJid ?? "";
      const fromMe = Boolean(msg.key?.fromMe);
      const ownJid: string = sock.user?.id ?? "";

      if (!isAllowedWhatsAppSender(remoteJid, fromMe, ownJid, allowedNumbers)) {
        continue;
      }

      const text: string =
        msg.message?.conversation ??
        msg.message?.extendedTextMessage?.text ??
        "";
      if (!text.trim() || text.startsWith("🤖 ")) continue; // prevent self-reply loop

      try {
        const remote = await handlePhoneRemoteCommand(text);
        const reply = remote.handled ? remote.reply : await processMessage(text, "telegram");
        await sock.sendMessage(remoteJid, { text: `🤖 ${reply}` });
      } catch (err) {
        log.warn("WhatsApp reply failed", { error: err instanceof Error ? err.message : String(err) });
      }
    }
  });

  return true;
}

export function stopWhatsAppBot(): void {
  if (activeSocket) {
    try {
      activeSocket.end(undefined);
    } catch {
      // ignore
    }
    activeSocket = null;
  }
}
