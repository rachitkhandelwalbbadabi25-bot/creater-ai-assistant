import { describe, it, expect, afterEach } from "bun:test";
import { decodeSearchResultUrl } from "../src/tools/browserCopilot.js";
import { parseYouTubeCommand } from "../src/graph/commandRouter.js";
import { parseOptionSelection, tryHandlePowerTool } from "../src/graph/powerToolBridge.js";
import { setRecentOptions, clearTaskContext, getTaskContext } from "../src/conversation/taskContextStore.js";

describe("Browser Co-Pilot Clean URLs & Zero-Hallucination Follow-Up Context", () => {
  const TEST_SESSION = "test-copilot-followup-session";

  afterEach(() => {
    clearTaskContext("web", TEST_SESSION);
  });

  it("decodeSearchResultUrl unwraps DuckDuckGo redirect URLs into clean direct links", () => {
    const ddg =
      "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fin.linkedin.com%2Fjobs%2Fartificial%2Dintelligence%2Dintern%2Djobs&rut=dd40853f6b10970c";
    expect(decodeSearchResultUrl(ddg)).toBe(
      "https://in.linkedin.com/jobs/artificial-intelligence-intern-jobs"
    );
    expect(decodeSearchResultUrl("https://internshala.com/internships/ai-internship/")).toBe(
      "https://internshala.com/internships/ai-internship/"
    );
  });

  it("parseOptionSelection deterministically parses natural English & Hinglish option references", () => {
    expect(parseOptionSelection("i like this 3 one option", 6)).toEqual({ index: 3, intent: "open" });
    expect(parseOptionSelection("option 2", 6)).toEqual({ index: 2, intent: "open" });
    expect(parseOptionSelection("3rd wale pe apply kar", 6)).toEqual({ index: 3, intent: "apply" });
    expect(parseOptionSelection("teesra wala khol", 6)).toEqual({ index: 3, intent: "open" });
    expect(parseOptionSelection("option 1 ke baare me bata", 6)).toEqual({ index: 1, intent: "details" });
    expect(parseOptionSelection("search for python internships", 6)).toBeNull();
  });

  it("tryHandlePowerTool resolves 'i like this 3 one option' deterministically without hallucination", async () => {
    setRecentOptions(
      "web",
      "internship for ai intern on internshala linkedin",
      [
        { title: "Internshala AI Internships", url: "https://internshala.com/internships/ai/", snippet: "174 openings" },
        { title: "LinkedIn AI Jobs", url: "https://in.linkedin.com/jobs/ai-internship-jobs", snippet: "608 jobs" },
        { title: "LinkedIn AI Intern Roles", url: "https://in.linkedin.com/jobs/ai-intern-jobs", snippet: "389 open roles" },
      ],
      TEST_SESSION
    );

    const openedUrls: string[] = [];
    const res = await tryHandlePowerTool("i like this 3 one option", "web", TEST_SESSION, {
      openUrlFn: async (url) => {
        openedUrls.push(url);
        return { ok: true, mode: "persistent_chrome", url };
      },
    });

    expect(res.handled).toBe(true);
    expect(res.toolName).toBe("copilot_option_open");
    expect(openedUrls).toEqual(["https://in.linkedin.com/jobs/ai-intern-jobs"]);
    expect(res.reply).toContain("Option #3");
    expect(res.reply).toContain("LinkedIn AI Intern Roles");
    expect(res.reply).toContain("https://in.linkedin.com/jobs/ai-intern-jobs");
    expect(getTaskContext("web", TEST_SESSION)?.activeTarget?.url).toBe(
      "https://in.linkedin.com/jobs/ai-intern-jobs"
    );
  });

  it("tryHandlePowerTool returns exact stored option details on 'option 1 ke baare me bata'", async () => {
    setRecentOptions(
      "web",
      "ai internships",
      [
        { title: "Internshala AI Internships", url: "https://internshala.com/internships/ai/", snippet: "174 verified openings" },
        { title: "LinkedIn AI Jobs", url: "https://in.linkedin.com/jobs/ai-internship-jobs", snippet: "608 jobs" },
      ],
      TEST_SESSION
    );

    const res = await tryHandlePowerTool("option 1 ke baare me bata", "web", TEST_SESSION);
    expect(res.handled).toBe(true);
    expect(res.toolName).toBe("copilot_option_details");
    expect(res.reply).toContain("Internshala AI Internships");
    expect(res.reply).toContain("https://internshala.com/internships/ai/");
    expect(res.reply).toContain("174 verified openings");
  });

  it("tryHandlePowerTool opens activeTarget in Chrome on 'on the behalf of me you do it bro like open it in chrome and apply for it'", async () => {
    setRecentOptions(
      "web",
      "ai internships",
      [
        { title: "Internshala AI Internships", url: "https://internshala.com/internships/ai/", snippet: "174 verified openings" },
        { title: "LinkedIn AI Intern Roles", url: "https://in.linkedin.com/jobs/ai-intern-jobs", snippet: "389 open roles" },
      ],
      TEST_SESSION
    );

    const openedUrls: string[] = [];
    const res = await tryHandlePowerTool(
      "on the behalf of me you do it bro like open it in chrome and apply for it",
      "web",
      TEST_SESSION,
      {
        openUrlFn: async (url) => {
          openedUrls.push(url);
          return { ok: true, mode: "persistent_chrome", url };
        },
      }
    );

    expect(res.handled).toBe(true);
    expect(res.toolName).toBe("copilot_active_target_open");
    expect(openedUrls).toEqual(["https://internshala.com/internships/ai/"]);
    expect(res.reply).toContain("Chrome me open kar diya hai");
    expect(res.reply).toContain("https://internshala.com/internships/ai/");

    for (const phrase of [
      "bro you have to do it on the bahave of me on chrome now",
      "ok do it now",
      "yes do it",
    ]) {
      const follow = await tryHandlePowerTool(phrase, "web", TEST_SESSION, {
        openUrlFn: async (url) => ({ ok: true, mode: "persistent_chrome", url }),
      });
      expect(follow.handled).toBe(true);
      expect(follow.toolName).toBe("copilot_active_target_open");
    }
  });

  it("parseYouTubeCommand cleanly parses 'and do the comment - ...' and 'now comment on that video ...'", () => {
    const cmd1 = parseYouTubeCommand(
      "open youtube and search latest video of carryminati and do the comment - big fan bro of you"
    );
    expect(cmd1?.query?.toLowerCase()).toBe("latest video of carryminati");
    expect(cmd1?.comment).toBe("big fan bro of you");

    const cmd2 = parseYouTubeCommand("now comment on that video big fan bro");
    expect(cmd2?.action).toBe("comment");
    expect(cmd2?.comment).toBe("big fan");

    const cmd3 = parseYouTubeCommand("now do comment on that video big fan bro");
    expect(cmd3?.action).toBe("comment");
    expect(cmd3?.query).toBeUndefined();
    expect(cmd3?.comment).toBe("big fan");
  });

  it("tryHandlePowerTool does NOT hijack multi-step research+save or YouTube song commands", async () => {
    const r1 = await tryHandlePowerTool(
      "Research the official documentation for OpenClaw and n8n. Save the report to benchmark/test1_research.md. Reopen and verify it.",
      "web",
      TEST_SESSION
    );
    expect(r1.handled).toBe(false);

    const r2 = await tryHandlePowerTool("play lofi song on youtube", "web", TEST_SESSION);
    expect(r2.handled).toBe(false);
  });
});
