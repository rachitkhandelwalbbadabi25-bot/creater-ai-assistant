// ════════════════════════════════════════════════════════════════════════════════
// src/voice/wakeWord.ts — Wake word detection & VAD speech capture (Porcupine + PvRecorder)
// ════════════════════════════════════════════════════════════════════════════════

import { env } from "@config/index.js";
import { createLogger } from "@utils/logger.js";
import { Porcupine, BuiltinKeyword } from "@picovoice/porcupine-node";
import { PvRecorder } from "@picovoice/pvrecorder-node";
import { EventEmitter } from "events";
import { stopSpeaking } from "./output.js";

const log = createLogger("voice/wakeWord");

export const voiceEvents = new EventEmitter();

let porcupine: Porcupine | null = null;
let recorder: PvRecorder | null = null;
let isInterrupted = false;
let isListening = false;
let isRunning = false;
let isMuted = false;

export interface WakeWordOptions {
  /** Start even if env.VOICE_ENABLED is false (e.g. runtime /voice on). */
  force?: boolean;
}

export interface CaptureOptions {
  /** Maximum recording length in seconds (default 15). */
  maxSeconds?: number;
  /** Seconds of silence after speech before stopping (default 1.8). */
  silenceSeconds?: number;
  /** Seconds to wait for speech to begin before timing out (default 8). */
  noSpeechTimeoutSeconds?: number;
  /** RMS energy threshold for speech detection (default 55). */
  rmsThreshold?: number;
}

function computeRms(pcm: Int16Array | number[]): number {
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) {
    sum += pcm[i] * pcm[i];
  }
  return Math.sqrt(sum / Math.max(1, pcm.length));
}

/**
 * Pause or resume mic processing (e.g. while TTS is speaking so it doesn't self-trigger).
 */
export function setWakeWordMuted(muted: boolean): void {
  isMuted = muted;
}

/**
 * Returns true if the wake word background loop is currently active.
 */
export function isWakeWordRunning(): boolean {
  return isRunning;
}

/**
 * Capture a single spoken utterance using PvRecorder + RMS Voice Activity Detection,
 * then transcribe it with local Whisper STT.
 * Works WITHOUT a Picovoice AccessKey (great for /talk and continuous follow-ups).
 */
export async function captureAndTranscribeSpeech(options: CaptureOptions = {}): Promise<string> {
  const maxSeconds = options.maxSeconds ?? 15;
  const silenceSeconds = options.silenceSeconds ?? 1.8;
  const noSpeechTimeoutSeconds = options.noSpeechTimeoutSeconds ?? 8;
  const rmsThreshold = options.rmsThreshold ?? 55;

  const frameLength = 512;
  const framesPerSecond = 16000 / frameLength;
  const maxFrames = Math.ceil(maxSeconds * framesPerSecond);
  const silenceFramesThreshold = Math.ceil(silenceSeconds * framesPerSecond);
  const noSpeechFramesThreshold = Math.ceil(noSpeechTimeoutSeconds * framesPerSecond);

  let tempRecorder: PvRecorder | null = null;
  try {
    tempRecorder = new PvRecorder(frameLength);
    tempRecorder.start();
    voiceEvents.emit("wake");

    const audioBuffer: number[] = [];
    let speechDetected = false;
    let silenceFrames = 0;
    let totalFrames = 0;

    while (totalFrames < maxFrames) {
      const pcm = await tempRecorder.read();
      totalFrames++;
      const rms = computeRms(pcm);

      if (rms >= rmsThreshold) {
        speechDetected = true;
        silenceFrames = 0;
      } else {
        silenceFrames++;
      }

      if (speechDetected) {
        audioBuffer.push(...pcm);
        if (silenceFrames >= silenceFramesThreshold) {
          break;
        }
      } else if (totalFrames >= noSpeechFramesThreshold) {
        // Timed out waiting for user to start speaking
        break;
      }
    }

    tempRecorder.stop();
    tempRecorder.release();
    tempRecorder = null;

    if (!speechDetected || audioBuffer.length < frameLength * 4) {
      voiceEvents.emit("idle");
      return "";
    }

    voiceEvents.emit("processing_speech");
    const { transcribeAudio } = await import("./stt.js");
    const text = await transcribeAudio(new Int16Array(audioBuffer));
    const trimmed = text.trim();

    if (trimmed.length > 1) {
      voiceEvents.emit("transcribed", trimmed);
      return trimmed;
    }

    voiceEvents.emit("idle");
    return "";
  } catch (error) {
    log.error("captureAndTranscribeSpeech failed", error);
    voiceEvents.emit("idle");
    return "";
  } finally {
    if (tempRecorder) {
      try {
        tempRecorder.stop();
        tempRecorder.release();
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

/**
 * Start listening for the wake word in background.
 * Supports barge-in (stops active TTS when wake word is heard).
 */
export async function startWakeWordDetection(
  onWake: () => void,
  options: WakeWordOptions = {}
): Promise<boolean> {
  if (isRunning) {
    log.info("Wake word detection is already running.");
    return true;
  }

  if (!options.force && !env.VOICE_ENABLED) {
    log.info("Voice Wake Word is disabled in .env");
    return false;
  }

  if (!env.PICOVOICE_ACCESS_KEY) {
    log.warn("PICOVOICE_ACCESS_KEY missing — wake word unavailable, use hands-free/push-to-talk mode.");
    return false;
  }

  try {
    isRunning = true;
    isMuted = false;

    const keywords: string[] = [];
    if (env.PICOVOICE_KEYWORD_PATH && env.PICOVOICE_KEYWORD_PATH.trim() !== "") {
      log.info(`Using custom wake word from: ${env.PICOVOICE_KEYWORD_PATH}`);
      keywords.push(env.PICOVOICE_KEYWORD_PATH);
    } else {
      log.warn("Custom wake word not found! Falling back to built-in keyword 'JARVIS'.");
      keywords.push(BuiltinKeyword.JARVIS);
    }

    porcupine = new Porcupine(env.PICOVOICE_ACCESS_KEY, keywords, [0.6]);
    recorder = new PvRecorder(porcupine.frameLength);
    recorder.start();
    isInterrupted = false;

    const MAX_RECORD_SECONDS = 15;
    const SILENCE_SECONDS_THRESHOLD = 1.8;
    const RMS_THRESHOLD = 55;

    let audioBuffer: number[] = [];
    let silenceFrames = 0;
    const framesPerSecond = 16000 / porcupine.frameLength;
    const maxFrames = MAX_RECORD_SECONDS * framesPerSecond;
    const silenceFramesThreshold = SILENCE_SECONDS_THRESHOLD * framesPerSecond;

    // Run loop asynchronously without blocking the caller
    (async () => {
      try {
        while (!isInterrupted && recorder && porcupine) {
          const pcm = await recorder.read();
          if (isMuted) continue;

          if (!isListening) {
            const keywordIndex = porcupine.process(pcm);
            if (keywordIndex >= 0) {
              log.info("Wake word detected! Switching to Active Listening...");
              stopSpeaking(); // Barge-in if Creater was speaking
              isListening = true;
              audioBuffer = [];
              silenceFrames = 0;
              voiceEvents.emit("wake");
              onWake();
            }
          } else {
            audioBuffer.push(...pcm);
            const rms = computeRms(pcm);

            if (rms < RMS_THRESHOLD) {
              silenceFrames++;
            } else {
              silenceFrames = 0;
            }

            if (
              silenceFrames >= silenceFramesThreshold ||
              audioBuffer.length >= maxFrames * porcupine.frameLength
            ) {
              log.info("Finished listening. Processing audio...");
              isListening = false;
              voiceEvents.emit("processing_speech");

              const pcmData = new Int16Array(audioBuffer);
              import("./stt.js")
                .then(({ transcribeAudio }) => transcribeAudio(pcmData))
                .then((text) => {
                  const trimmed = text.trim();
                  log.info(`Transcription: "${trimmed}"`);
                  if (trimmed.length > 1) {
                    voiceEvents.emit("transcribed", trimmed);
                  } else {
                    voiceEvents.emit("idle");
                  }
                })
                .catch((e) => {
                  log.error("Transcription failed", e);
                  voiceEvents.emit("idle");
                });
            }
          }
        }
      } catch (loopErr) {
        if (!isInterrupted) {
          log.error("Wake Word Loop Error", loopErr);
        }
      } finally {
        stopWakeWordDetection();
      }
    })();

    return true;
  } catch (error) {
    log.error("Wake Word Detection Error", error);
    stopWakeWordDetection();
    return false;
  }
}

/**
 * Stop the background listener and release resources.
 */
export function stopWakeWordDetection(): void {
  isInterrupted = true;
  isRunning = false;
  isListening = false;
  isMuted = false;
  if (recorder) {
    try {
      recorder.stop();
      recorder.release();
    } catch {
      // Ignore cleanup errors
    }
    recorder = null;
  }
  if (porcupine) {
    try {
      porcupine.release();
    } catch {
      // Ignore cleanup errors
    }
    porcupine = null;
  }
  log.info("Wake word detection service stopped.");
}
