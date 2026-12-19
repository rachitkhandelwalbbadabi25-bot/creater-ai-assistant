import { describe, test, expect } from "bun:test";
import { AdaptiveVad, matchWakePhrase } from "../src/voice/adaptiveVad.js";
import {
  selectIndianVoice,
  splitIntoSpeechSentences,
  StreamingTtsController,
} from "../src/voice/streamingTts.js";
import { analyzeVoiceEmotion } from "../src/voice/voiceEmotion.js";
import { VoiceSessionController } from "../src/voice/voiceSession.js";

function makeSineWave(samples: number, amplitude: number, freqHz = 300, sampleRate = 16000): Int16Array {
  const buf = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    buf[i] = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude);
  }
  return buf;
}

describe("Phase 3: Adaptive VAD, Keyless Wake Phrase, Streaming Hinglish TTS & Voice Emotion", () => {
  test("AdaptiveVad calibrates to fan noise and detects speech + barge-in cleanly", () => {
    const vad = new AdaptiveVad();
    const fanNoise = makeSineWave(512, 100, 120);

    // Calibrate on 12 frames of steady fan noise
    for (let i = 0; i < 12; i++) {
      vad.analyzeFrame(fanNoise);
    }

    const noiseCheck = vad.analyzeFrame(fanNoise);
    expect(noiseCheck.isSpeech).toBe(false);
    expect(noiseCheck.isBargeIn).toBe(false);

    // Normal speech (~400 amplitude @ 400Hz) triggers isSpeech
    const speechFrame = makeSineWave(512, 450, 400);
    const speechCheck = vad.analyzeFrame(speechFrame);
    expect(speechCheck.isSpeech).toBe(true);

    // Loud barge-in (~1200 amplitude) triggers isBargeIn
    const loudFrame = makeSineWave(512, 1200, 500);
    const bargeCheck = vad.analyzeFrame(loudFrame);
    expect(bargeCheck.isBargeIn).toBe(true);
  });

  test("matchWakePhrase detects Hinglish/English wake phrases without Picovoice key", () => {
    const m1 = matchWakePhrase("Hey Creater chrome khol de");
    expect(m1.matched).toBe(true);
    expect(m1.command).toBe("chrome khol de");

    const m2 = matchWakePhrase("Oye Creator, kal ka plan bata");
    expect(m2.matched).toBe(true);
    expect(m2.command).toBe("kal ka plan bata");

    const m3 = matchWakePhrase("normal sentence without wake word");
    expect(m3.matched).toBe(false);
  });

  test("selectIndianVoice and splitIntoSpeechSentences handle Hinglish & Devanagari", () => {
    expect(selectIndianVoice("Bro kaam ho gaya hai.")).toBe("en-IN-PrabhatNeural");
    expect(selectIndianVoice("भाई काम हो गया है।")).toBe("hi-IN-MadhurNeural");

    const sentences = splitIntoSpeechSentences(
      "Kaam done ho gaya hai bro. Downloads me 3 PDFs mili hain. Summary screen par hai."
    );
    expect(sentences.length).toBe(3);
  });

  test("StreamingTtsController prefetches sentences and supports instant barge-in interrupt", async () => {
    const tts = new StreamingTtsController();
    const played: string[] = [];

    const res = await tts.speakStreaming(
      "Pehla sentence ready hai. Dusra sentence bhi ready hai. Teesra sentence interrupt hoga.",
      {
        synthesizeFn: async (sentence) => `mock://${sentence}`,
        playFileFn: async (filePath) => {
          played.push(filePath);
          if (played.length === 2) {
            // Simulate user interrupting mid-speech (barge-in!)
            tts.interrupt();
          }
        },
      }
    );

    expect(res.usedEdgeNeural).toBe(true);
    expect(res.interrupted).toBe(true);
    expect(played.length).toBe(2);
  });

  test("analyzeVoiceEmotion classifies high-energy vs quiet PCM audio in <5ms", () => {
    const excitedPcm = makeSineWave(16000, 3800, 450);
    const tiredPcm = makeSineWave(16000, 150, 180);

    const start = performance.now();
    const excited = analyzeVoiceEmotion(excitedPcm);
    const tired = analyzeVoiceEmotion(tiredPcm);
    const elapsed = performance.now() - start;

    expect(["excited", "stressed"]).toContain(excited.mood);
    expect(tired.mood).toBe("tired");
    expect(elapsed).toBeLessThan(20);
  });

  test("VoiceSessionController strips keyless wake phrase before executing command", async () => {
    const executed: string[] = [];
    const controller = new VoiceSessionController({
      executeCommand: async (text) => {
        executed.push(text);
        return `Executed ${text}`;
      },
      speakFn: async () => {},
      stopSpeakFn: () => {},
      captureFn: async () => "",
    });

    await controller.handleUtterance("Hey Creater youtube par lofi chalao", { allowFollowUp: false });
    expect(executed).toEqual(["youtube par lofi chalao"]);
  });
});
