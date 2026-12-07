// ════════════════════════════════════════════════════════════════════════════════
// src/voice/output.ts — Text-to-speech (Piper TTS + Windows SAPI fallback)
// ════════════════════════════════════════════════════════════════════════════════

import { env } from "@config/index.js";
import { createLogger } from "@utils/logger.js";
import { spawn, spawnSync, type ChildProcess } from "child_process";

const log = createLogger("voice/output");

let activeProcesses: ChildProcess[] = [];
let speaking = false;
let hasPiperCache: boolean | null = null;

/**
 * Check once whether the `piper` CLI binary is installed on this system.
 */
function isPiperAvailable(): boolean {
  if (hasPiperCache !== null) return hasPiperCache;
  try {
    const cmd = process.platform === "win32" ? "where.exe" : "which";
    const res = spawnSync(cmd, ["piper"], { stdio: "ignore" });
    hasPiperCache = res.status === 0;
  } catch {
    hasPiperCache = false;
  }
  return hasPiperCache;
}

/**
 * Convert a markdown/emoji-rich assistant response into clean, natural spoken text.
 */
export function formatForSpeech(text: string, maxChars = 480): string {
  if (!text) return "";

  let cleaned = text;

  // Replace fenced code blocks with a brief spoken note
  cleaned = cleaned.replace(/```[\s\S]*?```/g, " Code screen par dikha diya hai. ");

  // Convert markdown links [label](url) -> label
  cleaned = cleaned.replace(/\[([^\]]+)\]\((?:https?:\/\/|file:\/\/)[^)]+\)/g, "$1");

  // Remove bare URLs
  cleaned = cleaned.replace(/https?:\/\/\S+/g, "");

  // Remove inline code backticks while keeping content
  cleaned = cleaned.replace(/`([^`]+)`/g, "$1");

  // Remove markdown headings, bold/italic, blockquotes, list bullets, and divider lines
  cleaned = cleaned
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/(\*\*|__|\*|_|~~)/g, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*•]\s+/gm, "")
    .replace(/[═─]{3,}/g, " ");

  // Strip emojis / pictographs / variation selectors so TTS doesn't read symbol names
  cleaned = cleaned.replace(
    /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}]/gu,
    ""
  );

  // Collapse whitespace
  cleaned = cleaned.replace(/\s+/g, " ").trim();

  if (!cleaned) return "";

  if (cleaned.length > maxChars) {
    const slice = cleaned.slice(0, maxChars);
    const lastBreak = Math.max(
      slice.lastIndexOf(". "),
      slice.lastIndexOf("! "),
      slice.lastIndexOf("? "),
      slice.lastIndexOf("। ")
    );
    cleaned =
      lastBreak > maxChars * 0.4
        ? slice.slice(0, lastBreak + 1).trim()
        : `${slice.trim()}... Baaki details screen par hain.`;
  }

  return cleaned;
}

/**
 * Returns true if TTS is currently playing audio.
 */
export function isSpeaking(): boolean {
  return speaking;
}

/**
 * Immediately stop any active TTS playback (used for barge-in or /voice off).
 */
export function stopSpeaking(): void {
  const procs = activeProcesses;
  activeProcesses = [];
  speaking = false;

  for (const proc of procs) {
    try {
      if (!proc.killed) {
        proc.kill("SIGTERM");
      }
    } catch {
      // Ignore already-exited processes
    }
  }
}

function trackProcess(proc: ChildProcess): void {
  activeProcesses.push(proc);
}

function untrackProcess(proc: ChildProcess): void {
  activeProcesses = activeProcesses.filter((p) => p !== proc);
  if (activeProcesses.length === 0) {
    speaking = false;
  }
}

function speakWithPiper(text: string): Promise<void> {
  return new Promise((resolve) => {
    const piper = spawn("piper", ["--model", env.PIPER_VOICE, "--output-raw"], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    const play = spawn(
      "ffplay",
      ["-nodisp", "-autoexit", "-loglevel", "quiet", "-ar", "22050", "-ac", "1", "-f", "s16le", "-"],
      { stdio: ["pipe", "ignore", "ignore"] }
    );

    trackProcess(piper);
    trackProcess(play);

    piper.stdout.pipe(play.stdin);

    const finish = () => {
      untrackProcess(piper);
      untrackProcess(play);
      resolve();
    };

    piper.on("error", (err) => {
      log.warn("Piper TTS error", { error: String(err) });
      finish();
    });
    play.on("error", (err) => {
      log.warn("ffplay error", { error: String(err) });
      finish();
    });
    play.on("close", () => {
      log.info("Speech complete (Piper)");
      finish();
    });

    piper.stdin.write(text);
    piper.stdin.end();
  });
}

function speakWithWindowsSapi(text: string): Promise<void> {
  return new Promise((resolve) => {
    // Pass text via environment variable to avoid any shell/PowerShell escaping issues
    const psScript = [
      "Add-Type -AssemblyName System.Speech",
      "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer",
      "$synth.Rate = 1",
      "$synth.Volume = 100",
      "$synth.Speak($env:CREATER_TTS_TEXT)",
    ].join("; ");

    const encoded = Buffer.from(psScript, "utf16le").toString("base64");
    const ps = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      env: { ...process.env, CREATER_TTS_TEXT: text },
      stdio: ["ignore", "ignore", "ignore"],
      windowsHide: true,
    });

    trackProcess(ps);

    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      untrackProcess(ps);
      resolve();
    };

    const timer = setTimeout(() => {
      log.warn("Windows SAPI TTS timed out after 30s; killing process");
      try {
        if (!ps.killed) ps.kill("SIGTERM");
      } catch {}
      finish();
    }, 30_000);

    ps.on("error", (err) => {
      log.warn("Windows SAPI TTS failed", { error: String(err) });
      finish();
    });
    ps.on("close", () => {
      log.info("Speech complete (Windows SAPI)");
      finish();
    });
  });
}

function speakWithSystemFallback(text: string): Promise<void> {
  if (process.platform === "win32") {
    return speakWithWindowsSapi(text);
  }

  const cmd = process.platform === "darwin" ? "say" : "espeak";
  return new Promise((resolve) => {
    const proc = spawn(cmd, [text], { stdio: "ignore" });
    trackProcess(proc);

    const finish = () => {
      untrackProcess(proc);
      resolve();
    };
    proc.on("error", (err) => {
      log.warn(`Fallback TTS (${cmd}) failed`, { error: String(err) });
      finish();
    });
    proc.on("close", finish);
  });
}

export interface SpeakOptions {
  /** Speak even if env.VOICE_ENABLED is false (e.g. runtime /voice on or /talk). */
  force?: boolean;
  /** Skip markdown/emoji speech formatting. */
  raw?: boolean;
}

/**
 * Speak text aloud using Piper TTS if installed, otherwise Windows SAPI / OS TTS.
 */
export async function speak(text: string, options: SpeakOptions = {}): Promise<void> {
  if (!options.force && !env.VOICE_ENABLED) return;

  const spokenText = options.raw ? text.trim() : formatForSpeech(text);
  if (!spokenText) return;

  // Cancel any previous utterance so responses never talk over each other
  stopSpeaking();
  speaking = true;

  log.info(`Speaking: "${spokenText.slice(0, 70)}${spokenText.length > 70 ? "..." : ""}"`);

  if (isPiperAvailable()) {
    await speakWithPiper(spokenText);
  } else {
    await speakWithSystemFallback(spokenText);
  }
}

/**
 * Play a subtle notification sound / chime.
 */
export async function playChime(): Promise<void> {
  log.info("🔔 [Chime]");
}

/**
 * Speak with a notification sound before the text.
 */
export async function speakWithChime(text: string, options: SpeakOptions = {}): Promise<void> {
  await playChime();
  await speak(text, options);
}
