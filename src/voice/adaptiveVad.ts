// ════════════════════════════════════════════════════════════════════════════════
// src/voice/adaptiveVad.ts — Adaptive Noise-Floor VAD + Keyless Wake-Phrase Engine
// Automatically adapts to laptop fan / AC noise using RMS + Zero-Crossing Rate,
// supports barge-in detection, and extracts commands from "Hey Creater ..." without
// requiring a paid Picovoice API key.
// ════════════════════════════════════════════════════════════════════════════════

export interface VadFrameAnalysis {
  rms: number;
  zcr: number;
  noiseFloor: number;
  dynamicThreshold: number;
  isSpeech: boolean;
  isBargeIn: boolean;
}

export interface AdaptiveVadOptions {
  /** Initial noise floor RMS before calibration (default 45) */
  initialNoiseFloor?: number;
  /** Multiplier above noise floor to trigger speech (default 2.2) */
  speechMultiplier?: number;
  /** Minimum absolute RMS floor so dead silence doesn't false-trigger (default 50) */
  minThreshold?: number;
  /** Barge-in multiplier above noise floor to interrupt TTS (default 3.8) */
  bargeInMultiplier?: number;
}

export class AdaptiveVad {
  private noiseFloor: number;
  private readonly speechMultiplier: number;
  private readonly minThreshold: number;
  private readonly bargeInMultiplier: number;
  private calibrationFrames = 0;

  constructor(options: AdaptiveVadOptions = {}) {
    this.noiseFloor = options.initialNoiseFloor ?? 45;
    this.speechMultiplier = options.speechMultiplier ?? 2.2;
    this.minThreshold = options.minThreshold ?? 50;
    this.bargeInMultiplier = options.bargeInMultiplier ?? 3.8;
  }

  public getNoiseFloor(): number {
    return this.noiseFloor;
  }

  public reset(): void {
    this.calibrationFrames = 0;
  }

  /**
   * Analyze one 16-bit PCM frame (typically 512 samples @ 16kHz = 32ms).
   */
  public analyzeFrame(pcm: Int16Array | number[]): VadFrameAnalysis {
    const len = pcm.length;
    if (len === 0) {
      return {
        rms: 0,
        zcr: 0,
        noiseFloor: this.noiseFloor,
        dynamicThreshold: this.minThreshold,
        isSpeech: false,
        isBargeIn: false,
      };
    }

    let sumSq = 0;
    let zeroCrossings = 0;
    for (let i = 0; i < len; i++) {
      const sample = pcm[i] ?? 0;
      sumSq += sample * sample;
      if (i > 0) {
        const prev = pcm[i - 1] ?? 0;
        if ((sample >= 0 && prev < 0) || (sample < 0 && prev >= 0)) {
          zeroCrossings++;
        }
      }
    }

    const rms = Math.sqrt(sumSq / len);
    const zcr = zeroCrossings / len;

    // Fast calibration during first 10 frames (~320ms), then slow EMA on non-speech frames
    const dynamicThreshold = Math.max(this.minThreshold, this.noiseFloor * this.speechMultiplier);
    const bargeInThreshold = Math.max(this.minThreshold * 2, this.noiseFloor * this.bargeInMultiplier);

    // Human voice typically has ZCR between 0.01 and 0.45 (rejects pure DC rumble or ultrasonic hiss)
    const zcrInVoiceBand = zcr >= 0.005 && zcr <= 0.55;
    const isSpeech = rms >= dynamicThreshold && zcrInVoiceBand;
    const isBargeIn = rms >= bargeInThreshold && zcrInVoiceBand;

    if (this.calibrationFrames < 10) {
      this.noiseFloor = this.calibrationFrames === 0 ? rms : this.noiseFloor * 0.7 + rms * 0.3;
      this.calibrationFrames++;
    } else if (!isSpeech) {
      // Gently track shifting room/fan noise floor
      this.noiseFloor = this.noiseFloor * 0.96 + rms * 0.04;
    }

    return {
      rms: Math.round(rms * 10) / 10,
      zcr: Math.round(zcr * 1000) / 1000,
      noiseFloor: Math.round(this.noiseFloor * 10) / 10,
      dynamicThreshold: Math.round(dynamicThreshold * 10) / 10,
      isSpeech,
      isBargeIn,
    };
  }
}

// ─── Keyless Wake-Phrase Matcher (Hinglish + English) ─────────────────────────────

export interface WakePhraseMatch {
  matched: boolean;
  wakeWord?: string;
  /** Immediate command spoken right after the wake phrase (if any) */
  command: string;
}

const WAKE_PHRASE_RE =
  /^\s*(?:(?:hey|hi|hello|oye|arey|suno|sun|yo|ok|okay|bro)\s+)?(creater|creator|kriyetar|kriyeter)\b[\s,.:!?-]*(.*)$/i;

/**
 * Matches custom Hinglish/English wake phrases like:
 * - "Hey Creater"
 * - "Oye Creater chrome khol de"
 * - "Suno Creator, kal ka plan bata"
 * Works 100% locally without any Picovoice API key.
 */
export function matchWakePhrase(transcript: string): WakePhraseMatch {
  const cleaned = transcript.trim();
  if (!cleaned) return { matched: false, command: "" };

  const match = cleaned.match(WAKE_PHRASE_RE);
  if (!match) {
    return { matched: false, command: cleaned };
  }

  return {
    matched: true,
    wakeWord: match[1]?.toLowerCase() || "creater",
    command: (match[2] ?? "").trim(),
  };
}
