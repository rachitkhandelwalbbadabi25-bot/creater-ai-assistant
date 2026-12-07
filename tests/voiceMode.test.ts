import { describe, expect, test } from "bun:test";
import { formatForSpeech } from "../src/voice/output.js";
import { VoiceSessionController, isVoiceExitCommand, isNoiseOrHallucination } from "../src/voice/voiceSession.js";

describe("Voice Mode v2 — Speech Formatting & Conversational Execution", () => {
  test("formatForSpeech strips markdown, code blocks, URLs, and emojis cleanly", () => {
    const raw = [
      "## ✅ Kaam Done!",
      "**YouTube** par gaana chala diya hai. [Check link](https://youtube.com/watch?v=123)",
      "```ts\nconsole.log('hi');\n```",
      "Aur details: https://example.com/abc",
    ].join("\n");

    const spoken = formatForSpeech(raw);
    expect(spoken).not.toContain("**");
    expect(spoken).not.toContain("##");
    expect(spoken).not.toContain("https://");
    expect(spoken).not.toContain("console.log");
    expect(spoken).toContain("YouTube par gaana chala diya hai.");
    expect(spoken).toContain("Check link");
    expect(spoken).toContain("Code screen par dikha diya hai.");
  });

  test("formatForSpeech truncates very long responses at sentence boundary", () => {
    const longText = "Pehla sentence complete hai. ".repeat(30);
    const spoken = formatForSpeech(longText, 120);
    expect(spoken.length).toBeLessThanOrEqual(125);
    expect(spoken.endsWith(".")).toBe(true);
  });

  test("isVoiceExitCommand recognizes Hinglish and English stop phrases", () => {
    expect(isVoiceExitCommand("stop voice")).toBe(true);
    expect(isVoiceExitCommand("voice off")).toBe(true);
    expect(isVoiceExitCommand("band kar voice")).toBe(true);
    expect(isVoiceExitCommand("chup")).toBe(true);
    expect(isVoiceExitCommand("bye creater")).toBe(true);
    expect(isVoiceExitCommand("youtube par lofi chalao")).toBe(false);
  });

  test("VoiceSessionController executes command, speaks reply, and handles follow-up", async () => {
    const executed: string[] = [];
    const spoken: string[] = [];
    const followUps = ["aur weather bhi bata de", ""];

    const controller = new VoiceSessionController({
      executeCommand: async (text) => {
        executed.push(text);
        return `Done: ${text}`;
      },
      speakFn: async (text) => {
        spoken.push(text);
      },
      stopSpeakFn: () => {},
      captureFn: async () => followUps.shift() ?? "",
    });

    // Simulate active session for follow-up window
    (controller as any).active = true;
    (controller as any).mode = "handsfree";

    await controller.handleUtterance("chrome khol aur github check kar");

    expect(executed).toEqual([
      "chrome khol aur github check kar",
      "aur weather bhi bata de",
    ]);
    expect(spoken).toEqual([
      "Done: chrome khol aur github check kar",
      "Done: aur weather bhi bata de",
    ]);
    expect(controller.getState()).toBe("idle");
  });

  test("VoiceSessionController talkOnce runs one command and returns to idle", async () => {
    const executed: string[] = [];
    const spoken: string[] = [];
    const captures = ["open notepad and write hello", ""];

    const controller = new VoiceSessionController({
      executeCommand: async (text) => {
        executed.push(text);
        return "Notepad khol ke hello likh diya bro.";
      },
      speakFn: async (text) => {
        spoken.push(text);
      },
      stopSpeakFn: () => {},
      captureFn: async () => captures.shift() ?? "",
    });

    const reply = await controller.talkOnce();
    expect(reply).toBe("Notepad khol ke hello likh diya bro.");
    expect(executed).toEqual(["open notepad and write hello"]);
    expect(spoken).toEqual(["Notepad khol ke hello likh diya bro."]);
    expect(controller.getState()).toBe("idle");
    expect(controller.isActive()).toBe(false);
  });

  test("VoiceSessionController recovers gracefully when execution throws", async () => {
    const spoken: string[] = [];
    const controller = new VoiceSessionController({
      executeCommand: async () => {
        throw new Error("boom");
      },
      speakFn: async (text) => {
        spoken.push(text);
      },
      stopSpeakFn: () => {},
      captureFn: async () => "",
    });

    const reply = await controller.handleUtterance("kuch bhi", { allowFollowUp: false });
    expect(reply).toContain("error");
    expect(spoken.length).toBe(1);
    expect(controller.getState()).toBe("idle");
  });

  test("isNoiseOrHallucination filters Whisper artifacts and empty noise", () => {
    expect(isNoiseOrHallucination("[BLANK_AUDIO]")).toBe(true);
    expect(isNoiseOrHallucination("(music)")).toBe(true);
    expect(isNoiseOrHallucination("...")).toBe(true);
    expect(isNoiseOrHallucination("a")).toBe(true);
    expect(isNoiseOrHallucination("Thank you.")).toBe(true);
    expect(isNoiseOrHallucination("chrome khol")).toBe(false);
    expect(isNoiseOrHallucination("check cpu usage")).toBe(false);
  });

  test("VoiceSessionController stop() stops active speech and resets state", () => {
    let stopCalled = false;
    const controller = new VoiceSessionController({
      stopSpeakFn: () => {
        stopCalled = true;
      },
    });
    (controller as any).active = true;
    controller.stop();
    expect(stopCalled).toBe(true);
    expect(controller.isActive()).toBe(false);
    expect(controller.getState()).toBe("idle");
  });
});
