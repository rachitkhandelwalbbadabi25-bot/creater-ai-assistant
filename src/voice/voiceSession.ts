// ════════════════════════════════════════════════════════════════════════════════
// src/voice/voiceSession.ts — Conversational + Agentic Voice Session Coordinator
// ════════════════════════════════════════════════════════════════════════════════

import { createLogger } from "@utils/logger.js";
import { speak, stopSpeaking, isSpeaking } from "./output.js";
import { streamingTts } from "./streamingTts.js";
import { matchWakePhrase } from "./adaptiveVad.js";
import {
  voiceEvents,
  startWakeWordDetection,
  stopWakeWordDetection,
  setWakeWordMuted,
  captureAndTranscribeSpeech,
  type CaptureOptions,
} from "./wakeWord.js";

const log = createLogger("voice/session");

export type VoiceSessionState =
  | "idle"
  | "wake_listening"
  | "listening"
  | "processing"
  | "thinking"
  | "speaking";

export interface VoiceSessionDeps {
  executeCommand?: (text: string, sessionId?: string) => Promise<string>;
  speakFn?: (text: string) => Promise<void>;
  stopSpeakFn?: () => void;
  captureFn?: (options?: CaptureOptions) => Promise<string>;
}

const VOICE_EXIT_PATTERNS = [
  /^(?:stop|exit|quit|close|band\s+karo?|off\s+karo?)\s+(?:voice|voice\s+mode|listening)$/i,
  /^voice\s+(?:off|band|stop)$/i,
  /^(?:chup|bas\s+kar|ok\s+bye|bye\s+creater)$/i,
];

export function isVoiceExitCommand(text: string): boolean {
  const trimmed = text.trim();
  return VOICE_EXIT_PATTERNS.some((re) => re.test(trimmed));
}

const WHISPER_HALLUCINATION_RE =
  /^(?:\[.*?\]|\(.*?\)|thanks?\s+for\s+watching!?|thank\s+you\.?|you\.?|\.+)$/i;

export function isNoiseOrHallucination(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 2) return true;
  if (WHISPER_HALLUCINATION_RE.test(trimmed)) return true;
  // Require at least 2 alphanumeric characters
  const alnumCount = (trimmed.match(/[a-zA-Z0-9\u0900-\u097F]/g) || []).length;
  return alnumCount < 2;
}

async function defaultExecuteCommand(text: string, sessionId?: string): Promise<string> {
  const { processMessage } = await import("@graph/supervisor.js");
  return processMessage(text, "voice", sessionId);
}

export class VoiceSessionController {
  private active = false;
  private mode: "idle" | "wake" | "handsfree" = "idle";
  private state: VoiceSessionState = "idle";
  private sessionId = `voice-${Date.now()}`;
  private deps: Required<VoiceSessionDeps>;
  private transcribedHandler: ((text: string) => void) | null = null;
  private processingTurn = false;

  constructor(deps: VoiceSessionDeps = {}) {
    this.deps = {
      executeCommand: deps.executeCommand ?? defaultExecuteCommand,
      speakFn:
        deps.speakFn ??
        (async (text: string) => {
          await streamingTts.speakStreaming(text);
        }),
      stopSpeakFn:
        deps.stopSpeakFn ??
        (() => {
          streamingTts.interrupt();
          stopSpeaking();
        }),
      captureFn: deps.captureFn ?? captureAndTranscribeSpeech,
    };
  }

  getState(): VoiceSessionState {
    return this.state;
  }

  getMode(): "idle" | "wake" | "handsfree" {
    return this.mode;
  }

  isActive(): boolean {
    return this.active;
  }

  private setState(next: VoiceSessionState): void {
    this.state = next;
    voiceEvents.emit("state", next);
  }

  /**
   * Handle a single transcribed voice command end-to-end:
   * 1. Check if user wants to exit voice mode.
   * 2. Execute the full command via processMessage(..., "voice") — supports all tools/CUA/workflows.
   * 3. Speak the response aloud.
   */
  async handleUtterance(text: string, options: { allowFollowUp?: boolean } = {}): Promise<string> {
    let cleaned = text.trim();
    if (!cleaned || isNoiseOrHallucination(cleaned)) {
      this.setState(this.mode === "wake" && this.active ? "wake_listening" : "idle");
      return "";
    }

    // Strip leading keyless wake phrase (e.g. "Hey Creater chrome khol de" -> "chrome khol de")
    const wakeMatch = matchWakePhrase(cleaned);
    if (wakeMatch.matched && wakeMatch.command.length >= 2) {
      cleaned = wakeMatch.command;
    }

    if (this.processingTurn) {
      log.warn("Already processing a voice turn; ignoring overlapping utterance.");
      return "";
    }

    this.processingTurn = true;
    try {
      voiceEvents.emit("user_transcript", cleaned);

      if (isVoiceExitCommand(cleaned)) {
        const bye = "Theek hai bro, voice mode band kar diya.";
        voiceEvents.emit("assistant_reply", bye);
        this.setState("speaking");
        await this.deps.speakFn(bye);
        this.stop();
        return bye;
      }

      this.setState("thinking");
      setWakeWordMuted(true);

      const response = await this.deps.executeCommand(cleaned, this.sessionId);
      const replyText = response?.trim() || "Ho gaya bro, kuch aur chahiye?";

      voiceEvents.emit("assistant_reply", replyText);

      this.setState("speaking");
      await this.deps.speakFn(replyText);

      // Continuous conversational follow-up window (no wake word needed for next turn)
      if (this.active && options.allowFollowUp !== false) {
        await this.runFollowUpWindow();
      } else {
        this.setState(this.mode === "wake" && this.active ? "wake_listening" : "idle");
      }

      return replyText;
    } catch (error) {
      log.error("Voice utterance execution failed", error);
      const errMsg = "Sorry bro, kuch error aa gaya. Ek baar phir bolo.";
      voiceEvents.emit("assistant_reply", errMsg);
      this.setState("speaking");
      await this.deps.speakFn(errMsg);
      this.setState(this.mode === "wake" && this.active ? "wake_listening" : "idle");
      return errMsg;
    } finally {
      setWakeWordMuted(false);
      this.processingTurn = false;
    }
  }

  private async runFollowUpWindow(): Promise<void> {
    // Keep listening for natural follow-up without repeating the wake word
    while (this.active) {
      this.setState("listening");
      const followUp = await this.deps.captureFn({
        maxSeconds: 15,
        silenceSeconds: 1.6,
        noSpeechTimeoutSeconds: 7,
      });

      if (!this.active) break;

      if (!followUp || isNoiseOrHallucination(followUp)) {
        // Silence or noise timeout — drop back to wake listening (or exit handsfree wait)
        this.setState(this.mode === "wake" ? "wake_listening" : "idle");
        break;
      }

      const cleaned = followUp.trim();
      voiceEvents.emit("user_transcript", cleaned);

      if (isVoiceExitCommand(cleaned)) {
        const bye = "Theek hai bro, voice mode band kar diya.";
        voiceEvents.emit("assistant_reply", bye);
        this.setState("speaking");
        await this.deps.speakFn(bye);
        this.stop();
        break;
      }

      this.setState("thinking");
      const response = await this.deps.executeCommand(cleaned, this.sessionId);
      const replyText = response?.trim() || "Done bro!";
      voiceEvents.emit("assistant_reply", replyText);

      this.setState("speaking");
      await this.deps.speakFn(replyText);
    }
  }

  /**
   * Start Voice Mode:
   * Uses Picovoice wake word if PICOVOICE_ACCESS_KEY is configured;
   * otherwise starts a hands-free continuous listening loop immediately.
   */
  async start(): Promise<{ mode: "wake" | "handsfree"; message: string }> {
    if (this.active) {
      return {
        mode: this.mode === "wake" ? "wake" : "handsfree",
        message: "Voice mode already active hai.",
      };
    }

    this.active = true;
    this.sessionId = `voice-${Date.now()}`;

    const wakeStarted = await startWakeWordDetection(() => {
      if (isSpeaking()) {
        this.deps.stopSpeakFn();
      }
      this.setState("listening");
    }, { force: true });

    if (wakeStarted) {
      this.mode = "wake";
      this.setState("wake_listening");

      this.transcribedHandler = (text: string) => {
        if (!this.active) return;
        void this.handleUtterance(text, { allowFollowUp: true });
      };
      voiceEvents.on("transcribed", this.transcribedHandler);

      return {
        mode: "wake",
        message: "🎙️ Voice mode ON (Wake word + continuous conversation). Bolo 'Jarvis' ya 'Hey Creater'!",
      };
    }

    // Fallback: Hands-free continuous VAD loop without Picovoice key
    this.mode = "handsfree";
    void this.runHandsFreeLoop();

    return {
      mode: "handsfree",
      message: "🎙️ Hands-free Voice Mode ON (continuous listening, no wake word key needed). Seedha bolo!",
    };
  }

  private async runHandsFreeLoop(): Promise<void> {
    await this.deps.speakFn("Haan bro, main sun raha hoon. Bolo kya karna hai?");

    while (this.active && this.mode === "handsfree") {
      this.setState("listening");
      const text = await this.deps.captureFn({
        maxSeconds: 15,
        silenceSeconds: 1.8,
        noSpeechTimeoutSeconds: 10,
      });

      if (!this.active || this.mode !== "handsfree") break;

      if (text && text.trim().length > 1) {
        await this.handleUtterance(text, { allowFollowUp: false });
      }
    }

    this.setState("idle");
  }

  /**
   * One-shot Push-to-Talk (/talk): listens for one command, executes it, speaks reply,
   * and keeps a follow-up window open while user keeps talking.
   */
  async talkOnce(): Promise<string> {
    if (isSpeaking()) {
      this.deps.stopSpeakFn();
    }

    const wasActive = this.active;
    if (!wasActive) {
      this.active = true;
      this.mode = "handsfree";
    }

    try {
      this.setState("listening");
      const text = await this.deps.captureFn({
        maxSeconds: 15,
        silenceSeconds: 1.8,
        noSpeechTimeoutSeconds: 8,
      });

      if (!text || text.trim().length <= 1) {
        this.setState("idle");
        return "";
      }

      return await this.handleUtterance(text, { allowFollowUp: true });
    } finally {
      if (!wasActive) {
        this.active = false;
        this.mode = "idle";
        this.setState("idle");
      }
    }
  }

  /**
   * Stop all voice activity and any active TTS playback immediately.
   */
  stop(): void {
    this.active = false;
    this.mode = "idle";
    this.processingTurn = false;
    this.deps.stopSpeakFn();
    stopWakeWordDetection();

    if (this.transcribedHandler) {
      voiceEvents.off("transcribed", this.transcribedHandler);
      this.transcribedHandler = null;
    }

    this.setState("idle");
    voiceEvents.emit("idle");
    log.info("Voice session stopped.");
  }
}

export const voiceSession = new VoiceSessionController();
