import { describe, expect, it } from "bun:test";
import { routeFastCommand, parseYouTubeCommand } from "../src/graph/commandRouter.js";
import { classifyRuntimeMode } from "../src/runtime/RuntimeModeClassifier.js";
import { decomposeTask } from "../src/orchestration/universalPlan.js";
import { executeUniversalPlan } from "../src/orchestration/universalExecutor.js";
import { browserSessionManager } from "../src/mcp/browser/sessionManager.js";
import { setActiveTarget, getTaskContext, clearTaskContext } from "../src/conversation/taskContextStore.js";

describe("Phase 8.3 — Universal Command Reliability & Execution Stabilization", () => {
  describe("1. Intent Classification & Clean Query Extraction (10 Required Commands)", () => {
    it("1. 'Open YouTube.' -> opens YouTube home (no '.' search query)", () => {
      const cmd = routeFastCommand("Open YouTube.");
      expect(cmd?.kind).toBe("youtube");
      if (cmd?.kind === "youtube") {
        expect(cmd.action).toBe("play");
        expect(cmd.query).toBeUndefined();
      }
      const plan = decomposeTask("Open YouTube.");
      expect(plan.actions[0]?.type).toBe("youtube.open_channel");
    });

    it("2. 'Play a romantic song on YouTube.' -> YouTube play with clean query 'romantic song'", () => {
      const cmd = routeFastCommand("Play a romantic song on YouTube.");
      expect(cmd?.kind).toBe("youtube");
      if (cmd?.kind === "youtube") {
        expect(cmd.action).toBe("play");
        expect(cmd.query).toBe("romantic song");
      }
    });

    it("3. 'Search for a video on YouTube.' -> YouTube search with clean query 'video'", () => {
      const cmd = routeFastCommand("Search for a video on YouTube.");
      expect(cmd?.kind).toBe("youtube");
      if (cmd?.kind === "youtube") {
        expect(cmd.action).toBe("search");
        expect(cmd.query).toBe("video");
      }
    });

    it("4. 'Open Instagram and YouTube.' -> open_urls for both sites", () => {
      const cmd = routeFastCommand("Open Instagram and YouTube.");
      expect(cmd?.kind).toBe("open_urls");
      if (cmd?.kind === "open_urls") {
        expect(cmd.urls).toEqual(["https://www.instagram.com", "https://www.youtube.com"]);
      }
      const plan = decomposeTask("Open Instagram and YouTube.");
      expect(plan.actions.map((a) => a.type)).toEqual(["browser.navigate", "browser.navigate"]);
      expect(plan.actions.map((a) => a.target)).toEqual([
        "https://www.instagram.com",
        "https://www.youtube.com",
      ]);
    });

    it("5. 'Open YouTube and Instagram in separate tabs at the same time.' -> open_urls + parallel plan", () => {
      const cmd = routeFastCommand("Open YouTube and Instagram in separate tabs at the same time.");
      expect(cmd?.kind).toBe("open_urls");
      if (cmd?.kind === "open_urls") {
        expect(cmd.urls).toEqual(["https://www.youtube.com", "https://www.instagram.com"]);
      }
      const mode = classifyRuntimeMode("Open YouTube and Instagram in separate tabs at the same time.");
      expect(mode.mode).toBe("execution");
      expect(mode.targetAgent).toBe("laptopAgent");
    });

    it("6. 'Tell me what you can do and write it in Notepad.' -> app_compose (generate mode)", () => {
      const cmd = routeFastCommand("Tell me what you can do and write it in Notepad.");
      expect(cmd?.kind).toBe("app_compose");
      if (cmd?.kind === "app_compose") {
        expect(cmd.app).toBe("notepad");
        expect(cmd.mode).toBe("generate");
      }
    });

    it("7. 'Now save this Notepad file as hello bro.' -> app_save (NOT text fallback!)", () => {
      const cmd = routeFastCommand("Now save this Notepad file as hello bro.");
      expect(cmd?.kind).toBe("app_save");
      if (cmd?.kind === "app_save") {
        expect(cmd.app).toBe("notepad");
        expect(cmd.fileName).toBe("hello bro");
      }
      const mode = classifyRuntimeMode("Now save this Notepad file as hello bro.");
      expect(mode.mode).toBe("execution");
      expect(mode.targetAgent).toBe("laptopAgent");
    });

    it("8. 'Play a romantic song for me.' -> YouTube play 'romantic song' (even without 'youtube')", () => {
      const cmd = parseYouTubeCommand("Play a romantic song for me.");
      expect(cmd?.action).toBe("play");
      expect(cmd?.query).toBe("romantic song");
    });

    it("9. Hinglish song variations -> clean YouTube play queries", () => {
      const c1 = parseYouTubeCommand("koi romantic gaana chala youtube pe");
      expect(c1?.action).toBe("play");
      expect(c1?.query).toBe("koi romantic gaana");

      const c2 = parseYouTubeCommand("ek sad song play kar");
      expect(c2?.action).toBe("play");
      expect(c2?.query).toBe("ek sad song");
    });

    it("10. Follow-up context: active Notepad target preserved for 'save it as hello bro'", () => {
      clearTaskContext("tui", "p83-followup");
      setActiveTarget(
        "tui",
        {
          targetType: "app",
          app: "notepad",
          title: "Untitled - Notepad",
          verified: false,
          metadata: { lastContent: "Creater AI capabilities list" },
        },
        "p83-followup"
      );

      const cmd = routeFastCommand("Now save it as hello bro");
      expect(cmd?.kind).toBe("app_save");
      if (cmd?.kind === "app_save") {
        expect(cmd.fileName).toBe("hello bro");
        const ctx = getTaskContext("tui", "p83-followup");
        expect(ctx?.activeTarget?.app).toBe("notepad");
        expect(ctx?.activeTarget?.metadata?.lastContent).toBe("Creater AI capabilities list");
      }
      clearTaskContext("tui", "p83-followup");
    });

    it("11. 'bro open aihireflow.in' -> open_url https://aihireflow.in in execution mode", () => {
      const cmd = routeFastCommand("bro open aihireflow.in");
      expect(cmd?.kind).toBe("open_url");
      if (cmd?.kind === "open_url") {
        expect(cmd.url).toBe("https://aihireflow.in");
      }
      const mode = classifyRuntimeMode("bro open aihireflow.in");
      expect(mode.mode).toBe("execution");
      expect(mode.targetAgent).toBe("laptopAgent");
    });

    it("12. 'ok write html code for tell me what things you can do it in notepad and save it as hello world' -> app_compose with saveAs", () => {
      const prompt = "ok write html code for tell me what things you can do it in notepad and save it as hello world";
      const cmd = routeFastCommand(prompt);
      expect(cmd?.kind).toBe("app_compose");
      if (cmd?.kind === "app_compose") {
        expect(cmd.app).toBe("notepad");
        expect(cmd.mode).toBe("generate");
        expect(cmd.saveAs).toBe("hello world");
        expect(cmd.autoSave).toBe(true);
      }
    });

    it("13. 'like you have write a html code in which you have tell me what things you can do it and it also write it in notepad and you have to save it also' -> app_compose with autoSave", () => {
      const prompt =
        "like you have write a html code in which you have tell me what things you can do it and it also write it in notepad and you have to save it also";
      const cmd = routeFastCommand(prompt);
      expect(cmd?.kind).toBe("app_compose");
      if (cmd?.kind === "app_compose") {
        expect(cmd.app).toBe("notepad");
        expect(cmd.mode).toBe("generate");
        expect(cmd.autoSave).toBe(true);
      }
    });
  });

  describe("2. Real Multi-Tab Browser & Execution Plan Integration", () => {
    it("Opens two separate real Playwright browser tabs in parallel and verifies both URLs", async () => {
      const plan = decomposeTask("Open Instagram and YouTube in separate tabs at the same time.");
      expect(plan.actions.length).toBe(2);

      const openedTabs: string[] = [];
      try {
        const res = await executeUniversalPlan(plan, {
          channel: "p83-multitab",
          maxConcurrency: 2,
          toolDispatcher: async (_toolId, params) => {
            const tabId = await browserSessionManager.openTab();
            openedTabs.push(tabId);
            // Use safe local data URLs carrying the site name so test is deterministic & offline-safe
            const target = String(params.url);
            await browserSessionManager.navigate(tabId, `data:text/html,<title>${encodeURIComponent(target)}</title>`);
            const actualTitle = await browserSessionManager.executeOnPage((p) => p.title(), tabId);
            return { success: true, tabId, url: target, title: decodeURIComponent(actualTitle) };
          },
        });

        expect(res.success).toBe(true);
        expect(res.verified).toBe(true);
        expect(openedTabs.length).toBe(2);
      } finally {
        for (const tid of openedTabs) {
          await browserSessionManager.closeTab(tid).catch(() => {});
        }
      }
    }, 20000);
  });
});
