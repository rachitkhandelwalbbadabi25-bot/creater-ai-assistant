import { describe, expect, test } from "bun:test";
import {
  parseUniversalBrowserTabControl,
  parseYouTubeCommand,
  routeFastCommand,
} from "../src/graph/commandRouter.js";

describe("Universal Browser Tab Control & Anti-Hallucination Routing", () => {
  test("User exact prompt: close playing YouTube video and go to YouTube home page", () => {
    const prompt =
      "sune dekh abhi mera youtube khola ha usse me eak video khuli ha usse tu bro abb bande karke home page pe aja youtube ke bro";
    const parsedYt = parseYouTubeCommand(prompt);
    expect(parsedYt).not.toBeNull();
    expect(parsedYt!.action).toBe("home");
    expect(parsedYt!.query).toBeUndefined();

    const fast = routeFastCommand(prompt);
    expect(fast?.kind).toBe("browser_tab_control");
    if (fast?.kind === "browser_tab_control") {
      expect(fast.operation).toBe("home");
      expect(fast.siteName).toBe("YouTube");
      expect(fast.homeUrl).toBe("https://www.youtube.com");
    }
  });

  test("Works universally for Instagram, LinkedIn, GitHub, Gmail, and arbitrary domains", () => {
    const insta = routeFastCommand("mera instagram khula hai reel band karke home page pe aja bro");
    expect(insta?.kind).toBe("browser_tab_control");
    if (insta?.kind === "browser_tab_control") {
      expect(insta.operation).toBe("home");
      expect(insta.siteName).toBe("Instagram");
      expect(insta.homeUrl).toBe("https://www.instagram.com");
    }

    const linkedin = routeFastCommand("linkedin ke home page pe jao");
    expect(linkedin?.kind).toBe("browser_tab_control");
    if (linkedin?.kind === "browser_tab_control") {
      expect(linkedin.operation).toBe("home");
      expect(linkedin.siteName).toBe("LinkedIn");
      expect(linkedin.homeUrl).toBe("https://www.linkedin.com");
    }

    const githubClose = routeFastCommand("github tab band kar de bro");
    expect(githubClose?.kind).toBe("browser_tab_control");
    if (githubClose?.kind === "browser_tab_control") {
      expect(githubClose.operation).toBe("close_tab");
      expect(githubClose.siteName).toBe("GitHub");
    }

    const customDomain = routeFastCommand("internshala.com page refresh kar de");
    expect(customDomain?.kind).toBe("browser_tab_control");
    if (customDomain?.kind === "browser_tab_control") {
      expect(customDomain.operation).toBe("refresh");
      expect(customDomain.siteName?.toLowerCase()).toBe("internshala");
    }

    const netflixPause = routeFastCommand("netflix video pause kar do");
    expect(netflixPause?.kind).toBe("browser_tab_control");
    if (netflixPause?.kind === "browser_tab_control") {
      expect(netflixPause.operation).toBe("pause");
      expect(netflixPause.siteName).toBe("Netflix");
    }
  });

  test("Generic active browser tab controls work without naming a website", () => {
    expect(routeFastCommand("ye tab band kar de")).toMatchObject({
      kind: "browser_tab_control",
      operation: "close_tab",
    });
    expect(routeFastCommand("is page ko refresh kar de")).toMatchObject({
      kind: "browser_tab_control",
      operation: "refresh",
    });
    expect(routeFastCommand("back ja bro")).toMatchObject({
      kind: "browser_tab_control",
      operation: "back",
    });
    expect(routeFastCommand("next tab pe ja")).toMatchObject({
      kind: "browser_tab_control",
      operation: "next_tab",
    });
    expect(routeFastCommand("previous tab pe ja")).toMatchObject({
      kind: "browser_tab_control",
      operation: "prev_tab",
    });
    expect(routeFastCommand("niche scroll kar")).toMatchObject({
      kind: "browser_tab_control",
      operation: "scroll_down",
    });
    expect(routeFastCommand("video rok de bro")).toMatchObject({
      kind: "browser_tab_control",
      operation: "pause",
    });
  });

  test("Never hijacks normal search, form-fill, play, or full app-close commands", () => {
    const ghSearch = routeFastCommand("open github and search local ai agent");
    expect(ghSearch?.kind).toBe("browser_act");

    const formFill = routeFastCommand(
      "open https://httpbin.org/forms/post and fill the form with name=Rachit, phone=9876543210, email=rachit@creater.ai"
    );
    expect(formFill?.kind).toBe("browser_act");

    const ytPlay = routeFastCommand("play CarryMinati latest video on youtube");
    expect(ytPlay?.kind).toBe("youtube");
    if (ytPlay?.kind === "youtube") {
      expect(ytPlay.action).toBe("play");
      expect(ytPlay.query?.toLowerCase()).toContain("carryminati");
    }

    const ytSearch = parseYouTubeCommand("search local ai agents on youtube");
    expect(ytSearch?.action).toBe("search");

    const closeChromeEn = routeFastCommand("close chrome");
    expect(closeChromeEn?.kind).toBe("close_app");

    expect(parseUniversalBrowserTabControl("chrome band kar de")).toBeNull();

    const memQ = routeFastCommand("mera naam kya hai");
    expect(memQ?.kind).toBe("memory_query");
  });

  test("Long conversational sentence mentioning youtube/instagram without action does NOT hallucinate", () => {
    const casual = "yaar mujhe kal youtube aur instagram ke baare mein ek bada idea aaya tha jo kaafi interesting tha";
    expect(parseYouTubeCommand(casual)).toBeNull();
    expect(parseUniversalBrowserTabControl(casual)).toBeNull();
  });
});
