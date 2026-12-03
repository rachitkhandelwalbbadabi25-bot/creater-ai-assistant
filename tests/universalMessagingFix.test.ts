import { describe, expect, test } from "bun:test";
import { routeFastCommand } from "../src/graph/commandRouter.js";
import {
  desktopHeuristicDecision,
  inferTargetUrl,
  parseStructuredWebGoal,
  type WebActionStep,
} from "../src/mcp/browser/universalWebOperator.js";
import type { DesktopBrowserSurface } from "../src/tools/laptop/desktopControl.js";

describe("Universal Social Messaging Parser & Desktop CUA State Machine", () => {
  test("User exact Hinglish typo prompt parses recipient='krishna' (never 'tu') and full message", () => {
    const prompt = "ok now open instagram and send message tu krishna kase ha tu bhai";
    const fast = routeFastCommand(prompt);
    expect(fast?.kind).toBe("social_message");
    if (fast?.kind === "social_message") {
      expect(fast.platform).toBe("instagram");
      expect(fast.recipient).toBe("krishna");
      expect(fast.message).toBe("kase ha tu bhai");
    }

    const parsed = parseStructuredWebGoal("instagram: send message tu krishna kase ha tu bhai");
    expect(parsed.intent).toBe("message");
    expect(parsed.platform).toBe("instagram");
    expect(parsed.recipient).toBe("krishna");
    expect(parsed.message).toBe("kase ha tu bhai");
  });

  test("Hinglish SOV & English messaging prompts parse cleanly across WhatsApp, LinkedIn, X, Telegram, Discord", () => {
    const wa = routeFastCommand("whatsapp pe mom ko msg kar de main ghar aa raha hu");
    expect(wa).toMatchObject({
      kind: "social_message",
      platform: "whatsapp",
      recipient: "mom",
      message: "main ghar aa raha hu",
    });

    const instaHi = routeFastCommand("instagram pe krishna ko message bhej kase ha tu bhai");
    expect(instaHi).toMatchObject({
      kind: "social_message",
      platform: "instagram",
      recipient: "krishna",
      message: "kase ha tu bhai",
    });

    const li = routeFastCommand("open linkedin and message to ojas -how are you bro");
    expect(li).toMatchObject({
      kind: "social_message",
      platform: "linkedin",
      recipient: "ojas",
      message: "how are you bro",
    });

    const xMsg = routeFastCommand("open twitter and dm rahul kal milte hain bro");
    expect(xMsg).toMatchObject({
      kind: "social_message",
      platform: "twitter",
      recipient: "rahul",
      message: "kal milte hain bro",
    });

    expect(inferTargetUrl("Send message to krishna on instagram: hi")).toBe("https://www.instagram.com/direct/inbox/");
    expect(inferTargetUrl("Send message to rahul on twitter: hi")).toBe("https://x.com/messages");
    expect(inferTargetUrl("Send message to mom on whatsapp: hi")).toBe("https://web.whatsapp.com/");
    expect(inferTargetUrl("Send message to ojas on discord: hi")).toBe("https://discord.com/channels/@me");
  });

  test("Desktop heuristic ignores Instagram left nav rail (Profile icon) and clicks 1-on-1 recipient row", () => {
    const parsed = parseStructuredWebGoal("Send message to krishna on instagram: kase ha tu bhai");
    const surface: DesktopBrowserSurface = {
      success: true,
      title: "Inbox • Chats • Instagram - Google Chrome",
      bounds: { x: 0, y: 0, width: 1280, height: 800 },
      elements: [
        // Left navigation rail (must NEVER be clicked as recipient!)
        { id: "@d1", source: "uia", role: "hyperlink", name: "krishna Profile", text: "Profile", x: 40, y: 520, width: 48, height: 48 },
        // Real 1-on-1 chat row in inbox list
        { id: "@d2", source: "uia", role: "button", name: "krishna_07 · Active 5m ago", text: "krishna_07", x: 240, y: 260, width: 260, height: 64 },
      ],
    };

    const dec = desktopHeuristicDecision(surface, parsed, []);
    expect(dec?.action).toBe("click");
    expect(dec?.element?.id).toBe("@d2");
  });

  test("Profile Page Recovery: if browser lands on recipient profile page, clicks 'Message' button instead of stalling", () => {
    const parsed = parseStructuredWebGoal("Send message to krishna on instagram: kase ha tu bhai");
    const surface: DesktopBrowserSurface = {
      success: true,
      title: "Krishna (@krishna_07) • Instagram photos and videos - Google Chrome",
      bounds: { x: 0, y: 0, width: 1280, height: 800 },
      elements: [
        { id: "@d1", source: "uia", role: "button", name: "Following", text: "Following", x: 540, y: 210, width: 100, height: 34 },
        { id: "@d2", source: "uia", role: "button", name: "Message", text: "Message", x: 660, y: 210, width: 96, height: 34 },
      ],
    };

    const dec = desktopHeuristicDecision(surface, parsed, []);
    expect(dec?.action).toBe("click");
    expect(dec?.element?.id).toBe("@d2");
    expect(dec?.reason.toLowerCase()).toContain("profile");
  });

  test("Once DM chat compose box opens (after profile Message click or recipient click), types and submits message", () => {
    const parsed = parseStructuredWebGoal("Send message to krishna on instagram: kase ha tu bhai");
    const history: WebActionStep[] = [
      {
        step: 1,
        action: "click",
        target: "Message",
        reason: 'Clicking profile "Message" button [@d2] to open DM from profile for "krishna".',
        result: "Clicked (660, 210)",
      },
    ];
    const surface: DesktopBrowserSurface = {
      success: true,
      title: "Instagram • Direct - Google Chrome",
      bounds: { x: 0, y: 0, width: 1280, height: 800 },
      elements: [
        { id: "@d1", source: "uia", role: "text", name: "krishna_07", text: "krishna_07", x: 520, y: 120, width: 150, height: 28 },
        { id: "@d2", source: "uia", role: "textbox", name: "Message", text: "Message...", x: 640, y: 740, width: 520, height: 42 },
      ],
    };

    const dec = desktopHeuristicDecision(surface, parsed, history);
    expect(dec?.action).toBe("click_and_type");
    expect(dec?.element?.id).toBe("@d2");
    expect(dec?.text).toBe("kase ha tu bhai");
    expect(dec?.submit).toBe(true);
  });

  test("REGRESSION: Rejects Instagram Notes/Music bubbles & static 'Send a message to start a chat.' empty-inbox copy", () => {
    const parsed = parseStructuredWebGoal("Send message to krishna on instagram: kase ha tu bhai");
    const surface: DesktopBrowserSurface = {
      success: true,
      title: "Inbox • Chats • Instagram - Google Chrome",
      bounds: { x: 0, y: 0, width: 1280, height: 800 },
      elements: [
        // Real Inbox Search box
        { id: "@d1", source: "uia", role: "edit", name: "Search", text: "Search", x: 240, y: 175, width: 260, height: 36 },
        // Real-world Instagram Music Note bubble from live trace (MUST NOT BE CLICKED!)
        {
          id: "@d2",
          source: "uia",
          role: "button",
          name: 'Alvida Alvida (From "Dar-E-Nijaat")Alvida Alvi…Nabeel Shaukat AliNabeel Shauk…Krishna Punwani',
          text: "Krishna Punwani",
          x: 240,
          y: 255,
          width: 110,
          height: 115,
        },
        // Real-world empty-inbox static right-pane copy (MUST NOT BE TREATED AS composeBox!)
        {
          id: "@d3",
          source: "uia",
          role: "text",
          name: "Send a message to start a chat.",
          text: "Send a message to start a chat.",
          x: 780,
          y: 460,
          width: 240,
          height: 24,
        },
        {
          id: "@d4",
          source: "uia",
          role: "button",
          name: "Send message",
          text: "Send message",
          x: 780,
          y: 510,
          width: 120,
          height: 36,
        },
      ],
    };

    // Must ignore the Note bubble (@d2) AND ignore static text (@d3), and instead search "krishna" in @d1!
    const dec = desktopHeuristicDecision(surface, parsed, []);
    expect(dec?.action).toBe("click_and_type");
    expect(dec?.element?.id).toBe("@d1");
    expect(dec?.text).toBe("krishna");
  });
});
