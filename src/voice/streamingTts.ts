// ════════════════════════════════════════════════════════════════════════════════
// src/voice/streamingTts.ts — Zero-Lag Sentence-by-Sentence Streaming Hinglish TTS
// Uses Microsoft Edge Neural Indian Voices (`en-IN-PrabhatNeural` / `hi-IN-MadhurNeural`)
// via `msedge-tts` (0 MB local RAM) with prefetching, instant barge-in cancellation,
// and automatic offline fallback to local Piper / Windows SAPI.
// ════════════════════════════════════════════════════════════════════════════════

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn, type ChildProcess } from "child_process";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import { formatForSpeech, speak as fallbackSpeak, stopSpeaking as stopFallback } from "./output.js";
import { createLogger } from "@utils/logger.js";

const log = createLogger("voice/streamingTts");

export interface StreamingTtsOptions {
  /** Override voice name (default auto-selects Indian Hinglish / Hindi neural voice) */
  voice?: string;
  /** Speech rate e.g. "+10%", "+0%" (default "+5%" for snappy conversational feel) */
  rate?: string;
  /** Custom audio player hook (useful for testing) */
  playFileFn?: (filePath: string) => Promise<void>;
  /** Custom synthesizer hook (useful for testing) */
  synthesizeFn?: (sentence: string, voice: string) => Promise<string | null>;
}

const DEVANAGARI_RE = /[\u0900-\u097F]/;

/**
 * Selects the best Indian neural voice automatically:
 * - Devanagari script -> hi-IN-MadhurNeural
 * - Hinglish / Indian English -> en-IN-PrabhatNeural
 */
export function selectIndianVoice(text: string, override?: string): string {
  if (override) return override;
  return DEVANAGARI_RE.test(text) ? "hi-IN-MadhurNeural" : "en-IN-PrabhatNeural";
}

/**
 * Splits a formatted response into short natural sentences so sentence 1 starts
 * speaking immediately while sentence 2 is being synthesized in parallel.
 */
export function splitIntoSpeechSentences(rawText: string, maxChars = 600): string[] {
  const cleaned = formatForSpeech(rawText, maxChars);
  if (!cleaned) return [];

  const parts = cleaned
    .split(/(?<=[.!?।])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  // Merge ultra-short fragments (<18 chars) with neighbor for smooth prosody
  const merged: string[] = [];
  for (const part of parts) {
    if (merged.length > 0 && part.length < 18) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${part}`;
    } else {
      merged.push(part);
    }
  }
  return merged;
}

async function synthesizeEdgeTtsToFile(sentence: string, voice: string): Promise<string | null> {
  try {
    const tts = new MsEdgeTTS();
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const tmpDir = path.join(os.tmpdir(), `creater-tts-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    const { audioFilePath } = await tts.toFile(tmpDir, sentence);
    return audioFilePath;
  } catch (err) {
    log.warn("Edge Neural TTS unavailable — will use offline fallback", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export class StreamingTtsController {
  private activeChild: ChildProcess | null = null;
  private interrupted = false;
  private speaking = false;

  public isSpeaking(): boolean {
    return this.speaking;
  }

  /**
   * Instant barge-in stop: kills active audio playback and cancels remaining sentences.
   */
  public interrupt(): void {
    this.interrupted = true;
    this.speaking = false;
    stopFallback();
    if (this.activeChild && !this.activeChild.killed) {
      try {
        this.activeChild.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    this.activeChild = null;
  }

  private playAudioFileWindows(filePath: string): Promise<void> {
    return new Promise((resolve) => {
      if (this.interrupted) {
        resolve();
        return;
      }

      // Use Windows WPF MediaPlayer via PowerShell (plays MP3 natively with zero external binary)
      const escaped = filePath.replace(/'/g, "''");
      const psScript = [
        "Add-Type -AssemblyName PresentationCore;",
        "$p = New-Object System.Windows.Media.MediaPlayer;",
        `$p.Open([Uri]'${escaped}');`,
        "$p.Play();",
        "Start-Sleep -Milliseconds 150;",
        "while (-not $p.NaturalDuration.HasTimeSpan) { Start-Sleep -Milliseconds 50 };",
        "$ms = [int]$p.NaturalDuration.TimeSpan.TotalMilliseconds;",
        "if ($ms -gt 0) { Start-Sleep -Milliseconds $ms };",
        "$p.Close();",
      ].join(" ");

      const child = spawn("powershell", ["-NoProfile", "-Command", psScript], {
        stdio: "ignore",
        windowsHide: true,
      });
      this.activeChild = child;

      child.on("close", () => {
        if (this.activeChild === child) this.activeChild = null;
        resolve();
      });
      child.on("error", () => {
        if (this.activeChild === child) this.activeChild = null;
        resolve();
      });
    });
  }

  private cleanupTempFile(filePath: string | null): void {
    if (!filePath) return;
    try {
      const dir = path.dirname(filePath);
      if (dir.includes("creater-tts-")) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // non-fatal cleanup
    }
  }

  /**
   * Speaks a response sentence-by-sentence with 1-sentence lookahead prefetching
   * so there is near-zero gap between sentences.
   */
  public async speakStreaming(
    text: string,
    options: StreamingTtsOptions = {}
  ): Promise<{ sentencesSpoken: number; usedEdgeNeural: boolean; interrupted: boolean }> {
    const sentences = splitIntoSpeechSentences(text);
    if (sentences.length === 0) {
      return { sentencesSpoken: 0, usedEdgeNeural: false, interrupted: false };
    }

    this.interrupted = false;
    this.speaking = true;

    const synth = options.synthesizeFn ?? synthesizeEdgeTtsToFile;
    const playFile = options.playFileFn ?? ((fp: string) => this.playAudioFileWindows(fp));

    let sentencesSpoken = 0;
    let usedEdgeNeural = false;

    try {
      // Kick off synthesis of sentence 0 immediately
      let nextSynthPromise: Promise<string | null> | null = synth(
        sentences[0]!,
        selectIndianVoice(sentences[0]!, options.voice)
      );

      for (let i = 0; i < sentences.length; i++) {
        if (this.interrupted) break;

        const currentSentence = sentences[i]!;
        const currentAudioPromise = nextSynthPromise;

        // Prefetch sentence i + 1 in parallel while we play sentence i
        if (i + 1 < sentences.length) {
          const nextSentence = sentences[i + 1]!;
          nextSynthPromise = synth(nextSentence, selectIndianVoice(nextSentence, options.voice));
        } else {
          nextSynthPromise = null;
        }

        const audioFile = currentAudioPromise ? await currentAudioPromise : null;
        if (this.interrupted) {
          this.cleanupTempFile(audioFile);
          break;
        }

        if (audioFile) {
          usedEdgeNeural = true;
          await playFile(audioFile);
          this.cleanupTempFile(audioFile);
        } else {
          // Offline / network-free fallback to Piper or Windows SAPI
          await fallbackSpeak(currentSentence, { force: true });
        }

        if (!this.interrupted) {
          sentencesSpoken++;
        }
      }
    } finally {
      this.speaking = false;
    }

    return {
      sentencesSpoken,
      usedEdgeNeural,
      interrupted: this.interrupted,
    };
  }
}

export const streamingTts = new StreamingTtsController();
