// ════════════════════════════════════════════════════════════════════════════════
// src/voice/voiceEmotion.ts — Zero-RAM Acoustic Voice Emotion Analyzer (16kHz PCM)
// Extracts prosodic features (energy, dynamic range, pitch/ZCR proxy, speech tempo)
// directly from captured microphone audio in <2ms on CPU to fuse with text emotion.
// ════════════════════════════════════════════════════════════════════════════════

export type AcousticMood = "excited" | "stressed" | "tired" | "calm" | "neutral";

export interface VoiceEmotionSignal {
  mood: AcousticMood;
  confidence: number;
  metrics: {
    meanRms: number;
    peakRms: number;
    meanZcr: number;
    speechRatio: number;
    durationSec: number;
  };
}

/**
 * Analyzes 16-bit mono PCM samples (16kHz) for emotional tone cues in <2 ms.
 * Zero extra RAM or GPU required — runs purely on CPU.
 */
export function analyzeVoiceEmotion(
  pcm: Int16Array | number[],
  sampleRate = 16000
): VoiceEmotionSignal {
  const totalSamples = pcm.length;
  if (totalSamples < 512) {
    return {
      mood: "neutral",
      confidence: 0.3,
      metrics: { meanRms: 0, peakRms: 0, meanZcr: 0, speechRatio: 0, durationSec: 0 },
    };
  }

  const frameSize = 512;
  const numFrames = Math.floor(totalSamples / frameSize);
  let sumRms = 0;
  let peakRms = 0;
  let sumZcr = 0;
  let activeFrames = 0;

  for (let f = 0; f < numFrames; f++) {
    const offset = f * frameSize;
    let frameSq = 0;
    let zc = 0;

    for (let i = 0; i < frameSize; i++) {
      const s = pcm[offset + i] ?? 0;
      frameSq += s * s;
      if (i > 0) {
        const prev = pcm[offset + i - 1] ?? 0;
        if ((s >= 0 && prev < 0) || (s < 0 && prev >= 0)) {
          zc++;
        }
      }
    }

    const rms = Math.sqrt(frameSq / frameSize);
    const zcr = zc / frameSize;
    sumRms += rms;
    if (rms > peakRms) peakRms = rms;
    sumZcr += zcr;
    if (rms >= 120) activeFrames++;
  }

  const meanRms = sumRms / Math.max(1, numFrames);
  const meanZcr = sumZcr / Math.max(1, numFrames);
  const speechRatio = activeFrames / Math.max(1, numFrames);
  const durationSec = totalSamples / sampleRate;

  let mood: AcousticMood = "neutral";
  let confidence = 0.55;

  // High energy + high vocal tension/pitch -> stressed or excited
  if (meanRms >= 1800 && meanZcr >= 0.14) {
    mood = speechRatio >= 0.72 ? "stressed" : "excited";
    confidence = 0.75;
  } else if (meanRms >= 1400 && peakRms >= 2200) {
    mood = "excited";
    confidence = 0.72;
  } else if (meanRms < 450 && speechRatio < 0.45) {
    mood = "tired";
    confidence = 0.68;
  } else if (meanRms >= 450 && meanRms <= 1200 && meanZcr < 0.11) {
    mood = "calm";
    confidence = 0.65;
  }

  return {
    mood,
    confidence,
    metrics: {
      meanRms: Math.round(meanRms),
      peakRms: Math.round(peakRms),
      meanZcr: Math.round(meanZcr * 1000) / 1000,
      speechRatio: Math.round(speechRatio * 100) / 100,
      durationSec: Math.round(durationSec * 100) / 100,
    },
  };
}
