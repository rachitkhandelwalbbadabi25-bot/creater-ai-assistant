import { describe, it, expect, afterEach } from "bun:test";
import {
  classifyClosedChoiceIntent,
  executeClosedChoiceIntent,
} from "../src/runtime/intent/closedChoiceRouter.js";
import { detectComplexity } from "../src/orchestration/complexityDetector.js";
import { routeRequest } from "../src/llm/router.js";
import {
  clearTaskContext,
  setActiveTarget,
  setRecentOptions,
} from "../src/conversation/taskContextStore.js";
import {
  getPendingActionApproval,
  clearPendingActionApproval,
} from "../src/conversation/pendingIntentStore.js";

describe("OpenHuman-Style Closed-Choice Intent Router", () => {
  const TEST_SESSION = "closed-choice-test-session";

  afterEach(() => {
    clearTaskContext("web", TEST_SESSION);
    clearPendingActionApproval("web", TEST_SESSION);
  });

  it("classifies natural Hinglish/typo browser apply request into browser_open_or_apply and opens activeTarget", async () => {
    setRecentOptions(
      "web",
      "ai internships",
      [
        { title: "Internshala AI Internships", url: "https://internshala.com/internships/ai/" },
        { title: "LinkedIn AI Interns", url: "https://in.linkedin.com/jobs/ai-intern-jobs" },
      ],
      TEST_SESSION
    );

    const opened: string[] = [];
    const res = await executeClosedChoiceIntent(
      "bro please on the bahave of me open it and apply for it",
      "web",
      TEST_SESSION,
      {
        chatFn: async () =>
          JSON.stringify({
            action: "browser_open_or_apply",
            confidence: 0.92,
            wantsApply: true,
          }),
        openUrlFn: async (url) => {
          opened.push(url);
          return { ok: true, mode: "persistent_chrome", url };
        },
      }
    );

    expect(res.handled).toBe(true);
    expect(res.action).toBe("browser_open_or_apply");
    expect(opened).toEqual(["https://internshala.com/internships/ai/"]);
    expect(res.reply).toContain("Chrome me open kar diya hai");
  });

  it("classifies numbered option selection with active RecentOptions and opens exact option", async () => {
    setRecentOptions(
      "web",
      "ai internships",
      [
        { title: "Option One", url: "https://example.com/1" },
        { title: "Option Two", url: "https://example.com/2" },
        { title: "Option Three", url: "https://example.com/3" },
      ],
      TEST_SESSION
    );

    const opened: string[] = [];
    const res = await executeClosedChoiceIntent("teesra wala pasand aaya khol de", "web", TEST_SESSION, {
      chatFn: async () =>
        JSON.stringify({
          action: "open_option",
          confidence: 0.95,
          optionIndex: 3,
        }),
      openUrlFn: async (url) => {
        opened.push(url);
        return { ok: true, mode: "persistent_chrome", url };
      },
    });

    expect(res.handled).toBe(true);
    expect(res.action).toBe("open_option");
    expect(opened).toEqual(["https://example.com/3"]);
    expect(res.reply).toContain("Option #3");
  });

  it("classifies YouTube comment with active video into pending HITL approval instead of lecturing", async () => {
    setActiveTarget(
      "web",
      {
        targetType: "youtube_video",
        id: "abc123xyz",
        title: "PODCAST OF THE DECADE | CARRYMINATI",
        url: "https://www.youtube.com/watch?v=abc123xyz",
      },
      TEST_SESSION
    );

    const res = await executeClosedChoiceIntent("bhai ispe likh de big fan bro", "web", TEST_SESSION, {
      chatFn: async () =>
        JSON.stringify({
          action: "youtube_action",
          confidence: 0.9,
          youtubeSubAction: "comment",
          commentText: "big fan bro",
        }),
    });

    expect(res.handled).toBe(true);
    expect(res.action).toBe("youtube_action");
    expect(res.reply).toContain('Prepared comment "big fan bro"');
    const pending = getPendingActionApproval("web", TEST_SESSION);
    expect(pending?.actionType).toBe("youtube.comment");
    expect(pending?.params.commentText).toBe("big fan bro");
  });

  it("returns handled=false for genuine chat or low confidence, preserving normal conversationAgent", async () => {
    const decision = await classifyClosedChoiceIntent("how does photosynthesis work?", "web", TEST_SESSION, {
      chatFn: async () => JSON.stringify({ action: "chat", confidence: 0.96 }),
    });
    expect(decision.action).toBe("chat");

    const res = await executeClosedChoiceIntent("how does photosynthesis work?", "web", TEST_SESSION, {
      chatFn: async () => JSON.stringify({ action: "chat", confidence: 0.96 }),
    });
    expect(res.handled).toBe(false);
  });

  it("recovers gracefully to chat if classifier times out or returns malformed JSON", async () => {
    const decision = await classifyClosedChoiceIntent("tell me something interesting", "web", TEST_SESSION, {
      chatFn: async () => "not-json-at-all",
    });
    expect(decision.action).toBe("chat");
  });

  it("detectComplexity does NOT force 21+ word casual Hinglish chat into multi-agent runAgentBus", () => {
    const casual = detectComplexity(
      "bro yaar mujhe samajh nahi aa raha ki ye aise kyu kar raha hai aur isko kaise theek karein batao mujhe abhi"
    );
    expect(casual.mode).toBe("legacy");

    const realTask = detectComplexity(
      "research the official documentation for OpenClaw and save a detailed report into benchmark/out.md"
    );
    expect(realTask.mode).toBe("multi-agent");
  });

  it("routeRequest maps continuation, brainstorming, planning, and technical_discussion to conversationAgent", async () => {
    for (const prompt of ["aur bata", "continue", "brainstorm a new idea", "fix this code bug"]) {
      const res = await routeRequest(prompt);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value.agent).toBe("conversationAgent");
      }
    }
  });

  it("classifyClosedChoiceIntent invokes classifier for short Hinglish action cues like 'khol de'", async () => {
    let called = false;
    const decision = await classifyClosedChoiceIntent("khol de", "web", "fresh-hinglish-session", {
      chatFn: async () => {
        called = true;
        return JSON.stringify({ action: "browser_open_or_apply", confidence: 0.88 });
      },
    });
    expect(called).toBe(true);
    expect(decision.action).toBe("browser_open_or_apply");
  });

  it("handles compound youtube play_and_comment via structured JSON without regexes", async () => {
    let playedQuery = "";
    const res = await executeClosedChoiceIntent(
      "open new video of mc square on youtube and comment on that video - i love that song",
      "web",
      "yt-compound-session",
      {
        chatFn: async () =>
          JSON.stringify({
            action: "youtube_action",
            confidence: 0.96,
            youtubeSubAction: "play_and_comment",
            query: "new video of mc square",
            commentText: "i love that song",
          }),
        youtubeFn: async (q) => {
          playedQuery = q;
          return `Playing "${q}" on YouTube.`;
        },
      }
    );
    expect(res.handled).toBe(true);
    expect(playedQuery).toBe("new video of mc square");
    expect(res.reply).toContain('Prepared comment "i love that song"');
    const pending = getPendingActionApproval("web", "yt-compound-session");
    expect(pending?.actionType).toBe("youtube.comment");
    expect(pending?.params.commentText).toBe("i love that song");
  });
});
