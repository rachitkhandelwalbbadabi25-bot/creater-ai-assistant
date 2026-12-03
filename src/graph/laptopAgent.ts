// ════════════════════════════════════════════════════════════════════════════════
// src/graph/laptopAgent.ts — Handles system control, shell, browser, file operations
// ════════════════════════════════════════════════════════════════════════════════

import type { GraphState } from "./state.js";
import { chat, type ChatMessage } from "@llm/client.js";
import { SYSTEM_PROMPT, buildToolSelectionPrompt } from "@llm/prompts.js";
import { GenerationPresets, Models } from "@config/models.js";
import { DEFAULT_NUM_CTX } from "@llm/constants.js";
import { getNumPredict } from "@llm/tokenBudget.js";
import { TOOL_REGISTRY, requiresConfirmation } from "@config/tools.js";
import { env } from "@config/index.js";
import { addMessage, getChannelChatHistory } from "@memory/shortTerm.js";
import { createLogger } from "@utils/logger.js";
import { formatErrorForUser } from "@utils/errorHandler.js";
import { openApp, openUrl, openFileOrPath, openUrlInBrowser } from "@tools/laptop/launcher.js";
import { IS_RUNTIME_DEBUG } from "@utils/perf.js";
import { IntentEnum } from "../runtime/semantic/semanticTypes.js";
import { extractQuery } from "../runtime/semantic/queryExtractor.js";
import { RuntimeCommand } from "../runtime/runtimeCommand.js";
import { verifyStreamClean } from "../validation/streamDiagnostics.js";
import { isScreenshotActionCommand } from "./commandRouter.js";

const log = createLogger("graph/laptopAgent");
const REGEX = {
  openAndSearch: /^open\s+(.+?)\s+and\s+search\s+(.+)$/i,
  searchOnProvider: /^search\s+(?:for\s+)?(.+?)\s+on\s+(google|youtube)$/i,
  globalBrowser: /\b(?:on|in|using)\s+(chrome|edge|firefox)\b/i,
  directOpenBrowser: /^open\s+(.+?)\s+(?:on|in|using)\s+(chrome|edge|firefox)$/i,
  youtubeSearch: /^search\s+(.+)\s+on\s+youtube$/i,
  playYouTube: /^play\s+(.+)\s+on\s+youtube$/i,
  youtubeDirect: /^youtube\s+(.+)$/i,
  openGoogle: /^open\s+(.+)\s+on\s+google$/i,
  googleDirect: /^google\s+(.+)$/i,
  searchGeneric: /^search\s+(.+)$/i,
};
interface DeterministicSearchRoute {
  browser?: "chrome" | "edge" | "firefox";
  provider: "google" | "youtube" | "github" | "amazon" | "wikipedia";
  query: string;
  url: string;
}

function buildSearchUrl(provider: "google" | "youtube" | "github" | "amazon" | "wikipedia", query: string): string {
  switch (provider) {
    case "youtube":
      return `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
    case "github":
      return `https://github.com/search?q=${encodeURIComponent(query)}`;
    case "amazon":
      return `https://www.amazon.in/s?k=${encodeURIComponent(query)}`;
    case "wikipedia":
      return `https://en.wikipedia.org/wiki/Special:Search?search=${encodeURIComponent(query)}`;
    default:
      return `https://www.google.com/search?q=${encodeURIComponent(query)}`;
  }
}

function parseDeterministicSearchCommand(input: string): DeterministicSearchRoute | null {
  const normalized = input.trim().toLowerCase();

  const openAndSearchMatch = REGEX.openAndSearch.exec(normalized);
  if (openAndSearchMatch) {
    const target = openAndSearchMatch[1]?.trim();
    const query = openAndSearchMatch[2]?.trim();
    if (!target || !query) {
      return null;
    }

    if (target === "youtube") {
      return { provider: "youtube", query, url: buildSearchUrl("youtube", query) };
    }

    if (target === "google") {
      return { provider: "google", query, url: buildSearchUrl("google", query) };
    }

    if (target === "chrome" || target === "edge" || target === "firefox") {
      return { browser: target, provider: "google", query, url: buildSearchUrl("google", query) };
    }
  }

  const searchOnProviderMatch = REGEX.searchOnProvider.exec(normalized);
  if (searchOnProviderMatch) {
    const query = searchOnProviderMatch[1]?.trim();
    const provider = searchOnProviderMatch[2]?.trim() as "google" | "youtube" | undefined;
    if (!query || !provider) {
      return null;
    }

    return { provider, query, url: buildSearchUrl(provider, query) };
  }

  return null;
}

const siteNames: Record<string, string> = {
  gmail: "Gmail",
  youtube: "YouTube",
  github: "GitHub",
  chatgpt: "ChatGPT",
  linkedin: "LinkedIn",
  twitter: "Twitter",
  x: "X",
};

const getSiteDisplayName = (site: string): string => {
  return siteNames[site.toLowerCase()] || (site.charAt(0).toUpperCase() + site.slice(1));
};

async function executeDeterministicSearch(state: GraphState): Promise<string | null> {
  let route = parseDeterministicSearchCommand(state.currentInput);
  if (!route && state.intent === IntentEnum.BROWSER_SEARCH) {
    // Fallback deterministic detection using provider detection and query cleaning
    const provider = detectSearchProvider(state.currentInput);
    const query = cleanSearchQuery(state.currentInput);
    if (query) {
      route = { provider, query, url: buildSearchUrl(provider, query) };
    }
  }

  if (!route) {
    return null;
  }

  const providerName = route.provider === "youtube" ? "YouTube" : "Google";
  let feedback = "";
  if (route.browser) {
    const browserName = route.browser.charAt(0).toUpperCase() + route.browser.slice(1);
    feedback = `Searching ${providerName} for "${route.query}" in ${browserName}...`;
  } else {
    feedback = `Searching ${providerName} for "${route.query}"...`;
  }

  // Stream feedback immediately
  state.onToken?.(feedback);

  // Debug logging for provider detection
  log.info("PROVIDER DETECTION", { command: state.currentInput, provider: route.provider, query: route.query });
  log.info("DETERMINISTIC SEARCH WORKFLOW DETECTED", {
    browser: route.browser ?? "default",
    provider: route.provider,
  });
  log.info("Semantic retrieval skipped", { query: route.query });
  log.info("EMBEDDING BYPASS ACTIVE", { query: route.query });
  log.info("SEARCH URL GENERATED", { url: route.url });
  log.info("EXECUTION SEARCH BYPASS ACTIVE");

  try {
    if (route.browser) {
      await openUrlInBrowser(route.browser, route.url);
    } else {
      await openUrl(route.url);
    }
    return feedback;
  } catch (err) {
    log.warn("Deterministic search failed, running fallback recovery...", { error: String(err) });
    try {
      const fallbackBaseUrl = route.provider === "youtube" ? "https://www.youtube.com" : "https://www.google.com";
      if (route.browser) {
        await openUrlInBrowser(route.browser, fallbackBaseUrl);
        await openUrlInBrowser(route.browser, route.url);
      } else {
        await openUrl(fallbackBaseUrl);
        await openUrl(route.url);
      }
      return `Primary search tool failed. Recovered using fallback: searching ${providerName} for "${route.query}"...`;
    } catch (fallbackErr) {
      const formattedError = formatErrorForUser(fallbackErr);
      state.onToken?.(formattedError);
      throw new Error(formattedError);
    }
  }
}

function normalizeDirectOpenTarget(input: string): string {
  return input
    .toLowerCase()
    // Strip polite prefixes
    .replace(/\b(please|kindly|can you|could you)\b/g, "")
    // Strip action verbs
    .replace(/\b(open|launch|start)\b/g, "")
    // Strip browser specifiers — must be removed BEFORE target extraction
    .replace(/\b(?:on|in|using)\s+(?:chrome|edge|firefox)\b/gi, "")
    .trim();
}

// New helper: Detect which search provider is intended based on keywords
function detectSearchProvider(command: string): "youtube" | "github" | "amazon" | "wikipedia" | "google" {
  const lower = command.toLowerCase();
  if (lower.includes("youtube") || lower.includes("on youtube") || lower.includes("in youtube")) {
    return "youtube";
  }
  if (lower.includes("github") || lower.includes("on github")) {
    return "github";
  }
  if (lower.includes("amazon") || lower.includes("on amazon")) {
    return "amazon";
  }
  if (lower.includes("wikipedia") || lower.includes("on wikipedia")) {
    return "wikipedia";
  }
  return "google";
}

// New helper: Clean the raw command into a search query string
function cleanSearchQuery(command: string): string {
  return command
    .replace(/^open\s+/i, "")
    .replace(/^search\s+/i, "")
    .replace(/\s+on youtube$/i, "")
    .replace(/\s+in youtube$/i, "")
    .replace(/\s+on github$/i, "")
    .replace(/\s+on amazon$/i, "")
    .replace(/\s+on wikipedia$/i, "")
    .replace(/\s+youtube$/i, "")
    .replace(/\s+github$/i, "")
    .replace(/\s+amazon$/i, "")
    .replace(/\s+wikipedia$/i, "")
    .trim();
}

export const directMappings: Record<string, string> = {
  gmail: "https://mail.google.com",
  youtube: "https://www.youtube.com",
  github: "https://github.com",
  chatgpt: "https://chat.openai.com",
  linkedin: "https://www.linkedin.com",
  twitter: "https://twitter.com",
  x: "https://twitter.com",
};

async function tryDirectLaunch(state: GraphState): Promise<string | null> {
  const deterministicSearchResult = await executeDeterministicSearch(state);
  if (deterministicSearchResult) {
    return deterministicSearchResult;
  }

  const normalized = state.currentInput.trim().toLowerCase();

  // TASK 2: normalizeDirectOpenTarget strips browser specifiers before target extraction
  const target = normalizeDirectOpenTarget(state.currentInput).split(/\s+/)[0] ?? "";

  if (IS_RUNTIME_DEBUG) {
    log.info("NORMALIZED TARGET", { normalized, target });
  }



  const appDisplayNames: Record<string, string> = {
    chrome: "Google Chrome",
    "google Chrome": "Google Chrome",
    edge: "Microsoft Edge",
    "microsoft edge": "Microsoft Edge",
    firefox: "Firefox",
    notepad: "Notepad",
    calculator: "Calculator",
    calc: "Calculator",
    paint: "Paint",
    mspaint: "Paint",
    vscode: "VS Code",
    "vs code": "VS Code",
    "visual studio code": "VS Code",
    explorer: "File Explorer",
    "file explorer": "File Explorer",
  };

  // TASK 4: Browser-specific opening
  // Detect browser from original input BEFORE URL resolution
  const browserMatch = REGEX.directOpenBrowser.exec(normalized);
  if (browserMatch) {
    const site = browserMatch[1].trim();
    const browser = browserMatch[2].toLowerCase();

    if (IS_RUNTIME_DEBUG) {
      log.info("BROWSER TARGET DETECTED", { site, browser });
    }

    // TASK 3: Check directMappings FIRST, fallback only if no mapping exists
    const mappedUrl = directMappings[site];
    const finalUrl = mappedUrl ? mappedUrl : `https://${site}`;

    if (IS_RUNTIME_DEBUG) {
      if (mappedUrl) {
        log.info("DIRECT MAPPING MATCHED", { target: site, mappedUrl: finalUrl });
      }
    }

    const siteName = getSiteDisplayName(site);
    const browserName = browser.charAt(0).toUpperCase() + browser.slice(1);
    const feedback = `Opening ${siteName} in ${browserName}...`;
    state.onToken?.(feedback);

    try {
      await openUrlInBrowser(browser, finalUrl);
      await verifyStreamClean();
      return feedback;
    } catch (err) {
      const formattedError = formatErrorForUser(err);
      state.onToken?.(formattedError);
      throw new Error(formattedError);
    }
  }

  // TASK 3: No browser — check directMappings FIRST, fallback only if no mapping
  const mappedUrl = directMappings[target];
  const finalUrl = mappedUrl ? mappedUrl : `https://${target}`;

  if (mappedUrl) {
    if (IS_RUNTIME_DEBUG) {
      log.info("DIRECT MAPPING MATCHED", { target, mappedUrl: finalUrl });
    }

    const siteName = getSiteDisplayName(target);
    const feedback = `Opening ${siteName}...`;
    state.onToken?.(feedback);

    try {
      await openUrl(finalUrl);
      await verifyStreamClean();
      return feedback;
    } catch (err) {
      const formattedError = formatErrorForUser(err);
      state.onToken?.(formattedError);
      throw new Error(formattedError);
    }
  }

  // Additional deterministic shortcuts
  if (target === "browser" || target === "web browser") {
    const feedback = "Opening Web Browser...";
    state.onToken?.(feedback);
    try {
      await openUrl("https://www.google.com");
      return feedback;
    } catch (err) {
      const formattedError = formatErrorForUser(err);
      state.onToken?.(formattedError);
      throw new Error(formattedError);
    }
  }

  if (target === "downloads" || target === "download") {
    const feedback = "Opening Downloads folder...";
    state.onToken?.(feedback);
    try {
      const targetPath = process.env.USERPROFILE ? `${process.env.USERPROFILE}\\Downloads` : "C:\\Users\\dell\\Downloads";
      await openFileOrPath(targetPath);
      return feedback;
    } catch (err) {
      const formattedError = formatErrorForUser(err);
      state.onToken?.(formattedError);
      throw new Error(formattedError);
    }
  }

  const appTargets = new Set([
    "chrome",
    "google chrome",
    "edge",
    "microsoft edge",
    "firefox",
    "notepad",
    "calculator",
    "calc",
    "paint",
    "mspaint",
    "vscode",
    "vs code",
    "visual studio code",
    "explorer",
    "file explorer",
  ]);

  if (appTargets.has(target)) {
    const appName = appDisplayNames[target] || (target.charAt(0).toUpperCase() + target.slice(1));
    const feedback = `Opening ${appName}...`;
    state.onToken?.(feedback);
    try {
      await openApp(target);
      return feedback;
    } catch (err) {
      const formattedError = formatErrorForUser(err);
      state.onToken?.(formattedError);
      throw new Error(formattedError);
    }
  }

  return null;
}

const LAUNCHABLE_WRITE_APPS = new Set([
  "notepad",
  "notepad++",
  "word",
  "wordpad",
  "vscode",
  "obsidian",
  "notion",
  "sublime",
]);

const SINGLE_DOC_NEW_TAB_APPS = new Set(["notepad", "wordpad", "word"]);

function resolveWriteAppWindowHint(app: string): string {
  switch (app) {
    case "vscode":
      return "Visual Studio Code";
    case "word":
      return "Word";
    case "wordpad":
      return "WordPad";
    case "notepad":
    case "notes":
      return "Notepad";
    case "notepad++":
      return "Notepad++";
    case "sticky notes":
      return "Sticky Notes";
    case "sublime":
      return "Sublime Text";
    case "obsidian":
      return "Obsidian";
    case "notion":
      return "Notion";
    default:
      return app;
  }
}

function isBlankEditorWindow(app: string, title?: string): boolean {
  if (!title) return false;
  const normalizedTitle = title.trim().toLowerCase();
  if (app === "notepad" || app === "notes") {
    const stripped = normalizedTitle.replace(/\s*-\s*notepad$/i, "").trim();
    return stripped === "" || stripped === "notepad" || stripped === "untitled" || stripped === "*untitled";
  }
  return normalizedTitle.startsWith("document1") || normalizedTitle.startsWith("untitled");
}

function cleanGeneratedEditorText(rawText: string): string {
  let cleaned = rawText.trim();
  // Strip accidental single-line chat preamble before quoted/multiline content
  cleaned = cleaned.replace(
    /^(?:sure|okay|alright|here(?:'s| is))[^\n]{0,90}?(?:notepad|word|wordpad|vscode|obsidian|notion|write|response)[^:\n]*:\s*\n+/i,
    ""
  ).trim();
  // Strip wrapping code fences or outer quotes around the entire note
  const fencedMatch = cleaned.match(/^```(?:\w+)?\s*([\s\S]*?)\s*```$/);
  if (fencedMatch && fencedMatch[1]) {
    cleaned = fencedMatch[1].trim();
  }
  const outerQuoteMatch = cleaned.match(/^["“]([\s\S]+)["”]$/);
  if (outerQuoteMatch && outerQuoteMatch[1]) {
    cleaned = outerQuoteMatch[1].trim();
  }
  return cleaned;
}

async function generateContentForDesktopApp(prompt: string, state: GraphState, targetApp = "notepad"): Promise<string> {
  const isCapabilityQuery =
    /\b(what\s+(?:things\s+)?(?:can\s+you|you\s+can)\s+do|capabilities?|features?|skills?|apni\s+capabilit\w*|kya\s+(?:kya\s+)?kar\s+sakt\w*|tum\s+kya\s+kar)/i.test(
      prompt
    );

  const capabilityContext = isCapabilityQuery
    ? `\n\nCreater AI's verified live capabilities on this system:\n- Conversational assistance & reasoning in English, Hindi, and Hinglish\n- Persistent short-term & long-term memory (remembering and recalling facts)\n- Desktop app & UI control (open/close Chrome, Notepad, Word, WordPad, VS Code, Calculator; inspect active screen/windows; mouse clicks, writing/pasting directly into desktop editors; screenshots; volume control)\n- Live Chrome browser automation (open websites, search Google/YouTube/Internshala/GitHub/Amazon, play YouTube videos, LinkedIn & Instagram navigation and messaging)\n- File/folder access (Downloads, Documents, Desktop, local paths) & background reminders`
    : "";

  const appLabel = resolveWriteAppWindowHint(targetApp);
  const isHtmlRequest = /\b(html|webpage|web\s*page|website\s*page)\b/i.test(prompt);
  const formattingRule = isHtmlRequest
    ? `Output ONLY valid, complete, standalone HTML code starting with <!DOCTYPE html> and ending with </html>. Do NOT wrap in markdown code fences (\`\`\`), and do NOT include step-by-step instructions like "1. Open Notepad".`
    : targetApp === "vscode" || targetApp === "notepad++" || targetApp === "sublime"
      ? `Output clean plain text or source code ready to paste directly inside ${appLabel}. Avoid unnecessary conversational chatter.`
      : `Use clean line breaks and '-' bullet points where helpful so it pastes cleanly inside ${appLabel}.`;

  const systemContent =
    `You are Creater AI, created by Rachit Khandelwal. Generate clean content ready to paste directly inside ${appLabel}.` +
    `\nCRITICAL: Output ONLY the final content itself. Do NOT say "Sure, I will open ${appLabel} and write:" or add conversational meta-commentary or surrounding quotes.` +
    `\nMatch the user's language (English, Hindi, or Hinglish). ${formattingRule}` +
    capabilityContext;

  const generated = await chat({
    model: state.selectedModel || Models.PRIMARY,
    messages: [
      { role: "system", content: systemContent },
      { role: "user", content: prompt },
    ],
    options: {
      ...GenerationPresets.precise,
      num_ctx: DEFAULT_NUM_CTX,
      num_predict: 420,
    },
  });

  return cleanGeneratedEditorText(generated);
}

async function ensureAppReadyAndWrite(
  targetApp: string,
  content: string,
  preferNewTabIfBusy = true
): Promise<{ success: boolean; title?: string; error?: string; partialSuccess?: boolean; verified?: boolean; typedChars?: number; warning?: string }> {
  const { focusDesktopWindow, writeToDesktopApp } = await import("../tools/laptop/desktopControl.js");
  const windowHint = resolveWriteAppWindowHint(targetApp);
  const launchTarget = targetApp === "notes" ? "notepad" : targetApp;

  const existing = await focusDesktopWindow(windowHint).catch(() => ({
    success: false,
    found: false,
    title: undefined as string | undefined,
  }));
  const shouldOpenNewIfBusy = preferNewTabIfBusy && SINGLE_DOC_NEW_TAB_APPS.has(targetApp);
  const canReuseOpenWindow =
    existing.found && (!shouldOpenNewIfBusy || isBlankEditorWindow(targetApp, existing.title));

  if (!canReuseOpenWindow && LAUNCHABLE_WRITE_APPS.has(launchTarget)) {
    await openApp(launchTarget);
    for (let attempt = 0; attempt < 7; attempt++) {
      await new Promise((r) => setTimeout(r, 380));
      const focused = await focusDesktopWindow(windowHint).catch(() => ({
        success: false,
        found: false,
        title: undefined as string | undefined,
      }));
      if (focused.found && (!shouldOpenNewIfBusy || isBlankEditorWindow(targetApp, focused.title) || attempt >= 4)) {
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 350));
  } else if (existing.found) {
    await new Promise((r) => setTimeout(r, 150));
  }

  return writeToDesktopApp(windowHint, content);
}

export async function laptopAgentNode(state: GraphState): Promise<GraphState> {
  const startTimestamp = Date.now();
  log.info(`LaptopAgent: intent=${state.intent}`);
  log.info("Received command", { command: state.currentInput });

  // Execution bypass: if running in deterministic execution mode, skip LLM and perform direct actions
  if (state.currentStep === "executing") {
    try {
      log.info("EXECUTION BYPASS ACTIVE - deterministic mode");
      log.info("DETERMINISTIC EXECUTION STARTED");
      if (state.intent === IntentEnum.BROWSER_SEARCH) {
        log.info("EXECUTION SEARCH BYPASS ACTIVE");
      }

      if (state.intent === IntentEnum.CONVERSATION || state.intent === "chat") {
        const { dispatchTool } = await import("../tools/dispatcher.js");
        const chatResult = await dispatchTool(RuntimeCommand.CHAT, { input: state.currentInput }) as { success?: boolean; response?: string };
        const response = chatResult?.response?.trim() || "I'm here.";
        addMessage("assistant", response, state.channel);
        return { ...state, response, currentStep: "done" };
      }

      // Fast Command Check (prefer original un-normalized user input to preserve casing/punctuation)
      const { routeFastCommand } = await import("./commandRouter.js");
      const lastUserMsg = [...(state.messages || [])].reverse().find((m) => m.role === "user")?.content;
      const fastCommand = (lastUserMsg ? routeFastCommand(lastUserMsg) : null) ?? routeFastCommand(state.currentInput);
      if (fastCommand) {
        const { dispatchTool } = await import("../tools/dispatcher.js");
        log.info("LaptopAgent executing fast command", { fastCommand });

        if (fastCommand.kind === "open_url") {
          const feedback = `Opening ${fastCommand.url}...`;
          state.onToken?.(feedback);
          await openUrl(fastCommand.url);
          addMessage("assistant", feedback, state.channel);
          return { ...state, response: feedback, currentStep: "done" };
        }

        if (fastCommand.kind === "open_urls") {
          const opened: string[] = [];
          for (const u of fastCommand.urls) {
            await openUrl(u);
            opened.push(u);
          }
          const feedback = `Opened ${opened.length} browser tabs:\n${opened.map((u) => `• ${u}`).join("\n")}`;
          state.onToken?.(feedback);
          addMessage("assistant", feedback, state.channel);
          return { ...state, response: feedback, currentStep: "done" };
        }

        if (fastCommand.kind === "reminder") {
          let toolId = "reminder.create";
          let params: Record<string, unknown> = {
            title: fastCommand.title,
            timeInput: fastCommand.timeInput,
            channel: state.channel,
          };
          if (fastCommand.action === "list") {
            toolId = "reminder.list";
            params = { channel: state.channel };
          } else if (fastCommand.action === "query") {
            toolId = "reminder.query";
            params = { queryType: fastCommand.queryType || "latest", channel: state.channel };
          } else if (fastCommand.action === "cancel") {
            toolId = "reminder.cancel";
            params = { query: fastCommand.query || "", channel: state.channel };
          }

          const res = (await dispatchTool(toolId, params)) as { success?: boolean; message?: string; error?: string };
          const responseMsg = res.message || (res.success ? "Action completed." : `Failed: ${res.error}`);
          state.onToken?.(responseMsg);
          addMessage("assistant", responseMsg, state.channel);
          return { ...state, response: responseMsg, currentStep: "done" };
        }

        if (fastCommand.kind === "youtube") {
          const { decomposeTask } = await import("../orchestration/universalPlan.js");
          const { getTaskContext, setActiveTarget } = await import("../conversation/taskContextStore.js");
          const { setPendingActionApproval } = await import("../conversation/pendingIntentStore.js");

          const sessionCtx = getTaskContext(state.channel, state.sessionId);
          const plan = decomposeTask(fastCommand.raw, { activeTarget: sessionCtx?.activeTarget });
          const query = fastCommand.query;
          const action = fastCommand.action || "play";
          const mediaSubtype = fastCommand.mediaSubtype || "video";

          // ── Direct Control of User's Existing Chrome YouTube Tab (home / pause / close_tab) ──
          // Never spawns a second browser or searches YouTube for a random video!
          if (action === "home" || action === "pause" || action === "close_tab") {
            const { executeDesktopBatch, focusDesktopWindow } = await import("../tools/laptop/desktopControl.js");
            const focused = await focusDesktopWindow("chrome", "YouTube").catch(() => ({
              success: false,
              found: false,
            }));

            if (!focused?.found) {
              const noTabMsg =
                action === "home"
                  ? "Tumhare Chrome mein abhi koi active YouTube tab nahi mila — agar chaho toh main YouTube home open kar doon."
                  : "Tumhare Chrome mein abhi koi active YouTube tab open nahi dikha.";
              state.onToken?.(noTabMsg);
              addMessage("assistant", noTabMsg, state.channel, { sessionId: state.sessionId });
              return { ...state, response: noTabMsg, currentStep: "done" };
            }

            if (action === "home") {
              await executeDesktopBatch(
                [
                  { action: "sleep", params: { SleepMs: 120 } },
                  { action: "key", params: { Key: "^l" } },
                  { action: "sleep", params: { SleepMs: 100 } },
                  { action: "type", params: { Text: "https://www.youtube.com" } },
                  { action: "sleep", params: { SleepMs: 80 } },
                  { action: "key", params: { Key: "{ENTER}" } },
                ],
                "youtube-go-home"
              );
              const doneMsg = "✅ Video band karke tumhare usi Chrome YouTube tab ko YouTube Home Page (`https://www.youtube.com`) pe le aaya hoon!";
              state.onToken?.(doneMsg);
              addMessage("assistant", doneMsg, state.channel, { sessionId: state.sessionId });
              return { ...state, response: doneMsg, currentStep: "done" };
            }

            if (action === "pause") {
              await executeDesktopBatch(
                [
                  { action: "sleep", params: { SleepMs: 100 } },
                  { action: "key", params: { Key: "k" } },
                ],
                "youtube-pause"
              );
              const doneMsg = "⏸️ Tumhare Chrome YouTube tab ka video pause kar diya hai.";
              state.onToken?.(doneMsg);
              addMessage("assistant", doneMsg, state.channel, { sessionId: state.sessionId });
              return { ...state, response: doneMsg, currentStep: "done" };
            }

            // close_tab
            await executeDesktopBatch(
              [
                { action: "sleep", params: { SleepMs: 100 } },
                { action: "key", params: { Key: "^w" } },
              ],
              "youtube-close-tab"
            );
            const doneMsg = "✅ Tumhara YouTube video tab close kar diya hai.";
            state.onToken?.(doneMsg);
            addMessage("assistant", doneMsg, state.channel, { sessionId: state.sessionId });
            return { ...state, response: doneMsg, currentStep: "done" };
          }

          // Standalone comment on active target (e.g. "Comment Carry bhai big fan on this video")
          if (action === "comment" && !query) {
            const activeTarget = sessionCtx?.activeTarget;
            if (!activeTarget || (!activeTarget.url && !activeTarget.title)) {
              const askMsg = "Which video would you like me to comment on? Please specify the video or play it first.";
              state.onToken?.(askMsg);
              addMessage("assistant", askMsg, state.channel);
              return { ...state, response: askMsg, currentStep: "done" };
            }
            const commentText = fastCommand.comment || "";
            if (!commentText) {
              const askMsg = `What comment should I post on "${activeTarget.title || activeTarget.url}"?`;
              state.onToken?.(askMsg);
              addMessage("assistant", askMsg, state.channel);
              return { ...state, response: askMsg, currentStep: "done" };
            }

            setPendingActionApproval(
              state.channel,
              {
                intent: "ACTION_APPROVAL",
                actionType: "youtube.comment",
                platform: "youtube",
                target: activeTarget.url || activeTarget.title || "youtube",
                targetUrl: activeTarget.url,
                targetTitle: activeTarget.title,
                params: { commentText, mediaSubtype },
                approvalState: "pending",
                expiresAt: Date.now() + 5 * 60 * 1000,
                createdAt: Date.now(),
              },
              state.sessionId
            );

            const approvalMsg = `⏸️ Prepared comment "${commentText}" on "${activeTarget.title || activeTarget.url}". Reply "yes" or "approve" to publish, or "cancel" to abort.`;
            state.onToken?.(approvalMsg);
            addMessage("assistant", approvalMsg, state.channel, { sessionId: state.sessionId });
            return {
              ...state,
              response: approvalMsg,
              requiresConfirmation: true,
              pendingConfirmation: {
                toolId: "youtube.comment",
                params: { commentText, targetUrl: activeTarget.url },
                reason: "Public YouTube comment requires explicit user approval.",
              },
              currentStep: "done",
            };
          }

          // Human-in-the-loop safety gate: ALWAYS pause for approval before posting ANY YouTube comment
          if (fastCommand.comment) {
            const targetLabel = query || sessionCtx?.activeTarget?.title || sessionCtx?.activeTarget?.url || "YouTube video";
            setPendingActionApproval(
              state.channel,
              {
                intent: "ACTION_APPROVAL",
                actionType: "youtube.comment",
                platform: "youtube",
                target: targetLabel,
                targetTitle: targetLabel,
                params: { commentText: fastCommand.comment, mediaSubtype },
                approvalState: "pending",
                expiresAt: Date.now() + 5 * 60 * 1000,
                createdAt: Date.now(),
              },
              state.sessionId
            );
            const approvalMsg = `⏸️ I'm ready to post the comment "${fastCommand.comment}" on YouTube for "${targetLabel}". Reply "yes" or "approve" to publish, or "cancel" to abort.`;
            state.onToken?.(approvalMsg);
            addMessage("assistant", approvalMsg, state.channel, { sessionId: state.sessionId });
            return {
              ...state,
              response: approvalMsg,
              requiresConfirmation: true,
              pendingConfirmation: {
                toolId: "youtube.comment",
                params: { query: targetLabel, commentText: fastCommand.comment, mediaSubtype },
                reason: "Public YouTube comment requires explicit user approval.",
              },
              currentStep: "done",
            };
          }

          if (!query) {
            const feedback = "Opening YouTube...";
            state.onToken?.(feedback);
            await openUrl("https://www.youtube.com");
            addMessage("assistant", feedback, state.channel);
            return { ...state, response: feedback, currentStep: "done" };
          }

          try {
            const commentNote = fastCommand.comment ? ` and preparing comment "${fastCommand.comment}"` : "";
            state.onToken?.(`🎵 Resolving "${query}" (${mediaSubtype.replace(/_/g, " ")}) on YouTube${commentNote}...\n`);
            const result = (await dispatchTool("computer.play_youtube", {
              query,
              action: action === "comment" ? "play" : action,
              selection: fastCommand.selection || "first",
              mediaSubtype,
              ...(fastCommand.comment ? { comment: fastCommand.comment } : {}),
            })) as string | { message?: string };
            const responseMsg = typeof result === "string" ? result : result.message || `Completed YouTube ${action} for "${query}".`;

            // Persist target context for follow-ups ("comment on this video")
            const titleMatch = responseMsg.match(/Playing "([^"]+)" on YouTube/);
            if (titleMatch && titleMatch[1]) {
              setActiveTarget(
                state.channel,
                {
                  targetType: "youtube_video",
                  title: titleMatch[1],
                  channelName: query,
                  verified: true,
                },
                state.sessionId
              );
            }

            // If comment is awaiting approval, register it in pendingIntentStore
            if (fastCommand.comment && /AWAITING_APPROVAL/i.test(responseMsg)) {
              setPendingActionApproval(state.channel, {
                intent: "ACTION_APPROVAL",
                actionType: "youtube.comment",
                platform: "youtube",
                target: titleMatch?.[1] || query,
                targetTitle: titleMatch?.[1] || query,
                params: { commentText: fastCommand.comment, mediaSubtype, planId: plan.planId },
                approvalState: "pending",
                expiresAt: Date.now() + 5 * 60 * 1000,
                createdAt: Date.now(),
              });
            }

            state.onToken?.(responseMsg);
            addMessage("assistant", responseMsg, state.channel);
            return { ...state, response: responseMsg, currentStep: "done" };
          } catch (err) {
            const errorMsg = err instanceof Error ? err.message : `Failed to ${action} video on YouTube.`;
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "open_path" || fastCommand.kind === "open_downloads") {
          let folderName = "folder";
          const targetPath = fastCommand.path;
          const lowerPath = targetPath.toLowerCase();
          if (lowerPath.includes("screenshots")) folderName = "Screenshots folder";
          else if (lowerPath.includes("documents")) folderName = "Documents folder";
          else if (lowerPath.includes("desktop")) folderName = "Desktop folder";
          else if (lowerPath.includes("pictures")) folderName = "Pictures folder";
          else if (lowerPath.includes("music")) folderName = "Music folder";
          else if (lowerPath.includes("videos") || lowerPath.includes("movies")) folderName = "Videos folder";
          else if (lowerPath.includes("downloads")) folderName = "Downloads folder";
          else folderName = targetPath;

          const feedback = `Opening ${folderName}...`;
          state.onToken?.(feedback);
          try {
            await openFileOrPath(targetPath);
            addMessage("assistant", feedback, state.channel);
            return { ...state, response: feedback, currentStep: "done" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "open_app") {
          const appDisplayNames: Record<string, string> = {
            chrome: "Google Chrome",
            edge: "Microsoft Edge",
            firefox: "Firefox",
            notepad: "Notepad",
            calculator: "Calculator",
            calc: "Calculator",
            paint: "Paint",
            mspaint: "Paint",
            vscode: "VS Code",
            explorer: "File Explorer",
          };
          const appName = appDisplayNames[fastCommand.app.toLowerCase()] || (fastCommand.app.charAt(0).toUpperCase() + fastCommand.app.slice(1));
          const feedback = `Opening ${appName}...`;
          state.onToken?.(feedback);
          try {
            await openApp(fastCommand.app);
            addMessage("assistant", feedback, state.channel);
            return { ...state, response: feedback, currentStep: "done" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "browser_home") {
          const feedback = "Opening Web Browser...";
          state.onToken?.(feedback);
          try {
            await openUrl("https://www.google.com");
            addMessage("assistant", feedback, state.channel);
            return { ...state, response: feedback, currentStep: "done" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "close_app") {
          try {
            const res = (await dispatchTool("system.close_app", { app: fastCommand.app })) as { message?: string } | string;
            const responseMsg = typeof res === "string" ? res : res.message || `Closed ${fastCommand.app}.`;
            state.onToken?.(responseMsg);
            addMessage("assistant", responseMsg, state.channel);
            return { ...state, response: responseMsg, currentStep: "done" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "volume") {
          try {
            const res = (await dispatchTool("system.volume", {
              direction: fastCommand.direction,
              value: fastCommand.value,
            })) as { message?: string } | string;
            const responseMsg = typeof res === "string" ? res : res.message || `Volume adjusted (${fastCommand.direction}).`;
            state.onToken?.(responseMsg);
            addMessage("assistant", responseMsg, state.channel);
            return { ...state, response: responseMsg, currentStep: "done" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "screenshot") {
          try {
            const res = (await dispatchTool("system.screenshot", {})) as { message?: string; filePath?: string };
            const responseMsg = res.message || `Screenshot captured successfully.`;
            state.onToken?.(responseMsg);
            addMessage("assistant", responseMsg, state.channel);
            return { ...state, response: responseMsg, currentStep: "done" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "active_window") {
          try {
            type WindowBounds = { width: number; height: number; x: number; y: number };
            type ActiveWindowPayload = {
              title?: string;
              process?: string;
              openApps?: string[];
              bounds?: WindowBounds;
              [key: string]: unknown;
            };
            const res = (await dispatchTool("cua.active_window", {})) as {
              data?: ActiveWindowPayload;
              [key: string]: unknown;
            };
            const data: ActiveWindowPayload = (res && res.data) ? res.data : (res || {});
            const title = data.title || "";
            const process = data.process || "";
            const openApps: string[] = Array.isArray(data.openApps) ? data.openApps : [];
            const bounds = data.bounds;

            const lines: string[] = ["🖥️ **Screen Inspection:**"];
            if (title) {
              const boundsText = bounds && bounds.width > 0 ? ` (${bounds.width}x${bounds.height} at x=${bounds.x}, y=${bounds.y})` : "";
              lines.push(`• **Active Window**: **${title}**${process ? ` (\`${process}\`)` : ""}${boundsText}`);
            } else if (process) {
              lines.push(`• **Active Window**: **${process}**`);
            } else if (openApps.length > 0) {
              lines.push(`• **Active Workspace**: Desktop (Interactive Session with ${openApps.length} open apps)`);
            } else {
              lines.push(`• **Active Workspace**: Desktop (Interactive Session)`);
            }

            if (openApps.length > 0) {
              lines.push(`• **Detected Open Applications**: ${openApps.slice(0, 8).map((a: string) => `\`${a}\``).join(", ")}`);
            }

            // Also capture screenshot for visual verification
            try {
              const ssRes = (await dispatchTool("system.screenshot", {})) as { filePath?: string } | null | undefined;
              if (ssRes?.filePath) {
                const pathMod = await import("path");
                lines.push(`• **Visual Snapshot**: Captured \`${pathMod.basename(ssRes.filePath)}\``);
              }
            } catch {
              /* optional screenshot capture */
            }

            const responseMsg = lines.join("\n");
            state.onToken?.(responseMsg);
            addMessage("assistant", responseMsg, state.channel);
            return { ...state, response: responseMsg, currentStep: "done" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "cua_click") {
          try {
            const res = (await dispatchTool("cua.click", { x: fastCommand.x, y: fastCommand.y })) as {
              data?: Record<string, unknown>;
              success?: boolean;
              error?: string;
              [key: string]: unknown;
            };
            const responseMsg = res?.success
              ? `🖱️ Mouse clicked successfully at (${fastCommand.x}, ${fastCommand.y}).`
              : `Failed to click: ${res?.error || "Unknown error"}`;
            state.onToken?.(responseMsg);
            addMessage("assistant", responseMsg, state.channel);
            return { ...state, response: responseMsg, currentStep: "done" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "cua_type") {
          try {
            if (fastCommand.targetApp) {
              const writeRes = await ensureAppReadyAndWrite(fastCommand.targetApp, fastCommand.text, false);
              const responseMsg = writeRes?.success
                ? `⌨️ Typed "${fastCommand.text}" into **${writeRes.title || fastCommand.targetApp}**.`
                : `Failed to type into ${fastCommand.targetApp}: ${writeRes?.error || "Window not found"}`;
              state.onToken?.(responseMsg);
              addMessage("assistant", responseMsg, state.channel);
              return { ...state, response: responseMsg, currentStep: writeRes?.success ? "done" : "error" };
            }
            const res = (await dispatchTool("cua.type", { text: fastCommand.text })) as {
              data?: Record<string, unknown>;
              success?: boolean;
              error?: string;
              [key: string]: unknown;
            };
            const responseMsg = res?.success
              ? `⌨️ Typed "${fastCommand.text}" into the active desktop window.`
              : `Failed to type: ${res?.error || "Unknown error"}`;
            state.onToken?.(responseMsg);
            addMessage("assistant", responseMsg, state.channel);
            return { ...state, response: responseMsg, currentStep: "done" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "app_compose") {
          const appLabel = fastCommand.app.charAt(0).toUpperCase() + fastCommand.app.slice(1);
          try {
            let contentToWrite = "";

            if (fastCommand.mode === "literal") {
              contentToWrite = fastCommand.text || "";
            } else if (fastCommand.mode === "from_history") {
              const recentHistory = getChannelChatHistory(state.channel, 6);
              const prevAssistant = [...recentHistory]
                .reverse()
                .find(
                  (m) =>
                    m.role === "assistant" &&
                    m.content.trim().length >= 8 &&
                    !/^(?:Opening |⚠️|🖱️|Failed |No saved)/i.test(m.content.trim())
                );
              if (prevAssistant) {
                contentToWrite = cleanGeneratedEditorText(prevAssistant.content);
              } else {
                const msg = `⚠️ I couldn't find a previous answer to write. Tell me what you want me to write in ${appLabel}!`;
                state.onToken?.(msg);
                addMessage("assistant", msg, state.channel);
                return { ...state, response: msg, currentStep: "done" };
              }
            } else {
              const genPrompt = fastCommand.prompt || fastCommand.raw;
              state.onToken?.(`📝 Generating content and opening ${appLabel}...\n`);
              contentToWrite = await generateContentForDesktopApp(genPrompt, state, fastCommand.app);
            }

            if (!contentToWrite.trim()) {
              const errMsg = `Failed to prepare text to write in ${appLabel}.`;
              state.onToken?.(errMsg);
              addMessage("assistant", errMsg, state.channel);
              return { ...state, response: errMsg, currentStep: "error" };
            }

            if (fastCommand.mode !== "generate") {
              state.onToken?.(`📝 Opening ${appLabel} and writing...\n`);
            }

            const writeRes = await ensureAppReadyAndWrite(fastCommand.app, contentToWrite, true);
            if (writeRes?.success || (writeRes?.typedChars ?? 0) > 0) {
              const { setActiveTarget } = await import("../conversation/taskContextStore.js");
              setActiveTarget(
                state.channel,
                {
                  targetType: "app",
                  app: fastCommand.app,
                  title: writeRes.title || appLabel,
                  verified: writeRes.verified !== false && !writeRes.partialSuccess,
                  metadata: { lastContent: contentToWrite },
                },
                state.sessionId
              );

              // Auto-save if user requested "... and save it (as ...)" in the same command
              if (fastCommand.saveAs || fastCommand.autoSave) {
                const pathMod = await import("path");
                const osMod = await import("os");
                const { saveDesktopAppDocument, verifySavedDesktopFile } = await import("../tools/laptop/desktopControl.js");
                const { writeFileContent } = await import("../tools/laptop/fileSystem.js");

                const isHtml =
                  /<!doctype\s+html|<html\b/i.test(contentToWrite) ||
                  /\b(html|webpage|web\s*page)\b/i.test(fastCommand.prompt || fastCommand.raw);
                const defaultExt = isHtml ? ".html" : ".txt";
                const rawName = (fastCommand.saveAs || (isHtml ? "creater_capabilities.html" : "creater_note.txt")).trim();
                const fileName = /\.[a-z0-9]{1,6}$/i.test(rawName) ? rawName : `${rawName}${defaultExt}`;
                const targetPath = pathMod.isAbsolute(rawName)
                  ? rawName
                  : pathMod.join(osMod.homedir(), "Documents", fileName);
                const windowHint = resolveWriteAppWindowHint(fastCommand.app);

                const saveRes = await saveDesktopAppDocument({
                  targetApp: windowHint,
                  filePath: targetPath,
                  expectedContent: contentToWrite,
                  overwrite: true,
                });
                let diskVerify = verifySavedDesktopFile(targetPath, contentToWrite);

                if (!diskVerify.verified) {
                  try {
                    await writeFileContent(targetPath, contentToWrite, false);
                    diskVerify = verifySavedDesktopFile(targetPath, contentToWrite);
                  } catch {
                    // keep original saveRes diagnostics
                  }
                }

                if (diskVerify.verified) {
                  setActiveTarget(
                    state.channel,
                    { targetType: "file", app: fastCommand.app, filePath: targetPath, title: fileName, verified: true },
                    state.sessionId
                  );
                  const savedMsg = `✅ Opened **${writeRes.title || appLabel}**, wrote the content directly there, and saved it as **${fileName}** (\`${targetPath}\`) with disk verification.`;
                  state.onToken?.(savedMsg);
                  addMessage("assistant", savedMsg, state.channel, { sessionId: state.sessionId });
                  return { ...state, response: savedMsg, currentStep: "done" };
                }

                const partialSaveMsg = `⚠️ Opened **${writeRes.title || appLabel}** and wrote the content, but could not verify saving to \`${targetPath}\` (${saveRes.error || diskVerify.error || "save verification failed"}).`;
                state.onToken?.(partialSaveMsg);
                addMessage("assistant", partialSaveMsg, state.channel, { sessionId: state.sessionId });
                return { ...state, response: partialSaveMsg, currentStep: "error" };
              }

              const responseMsg =
                writeRes.partialSuccess || writeRes.verified === false
                  ? `⚠️ Wrote content to **${writeRes.title || appLabel}**, but strict readback verification had a mismatch (${writeRes.warning || "partial match"}):\n\n${contentToWrite}`
                  : `✅ Opened **${writeRes.title || appLabel}** and wrote it directly there:\n\n${contentToWrite}`;
              state.onToken?.(responseMsg);
              addMessage("assistant", responseMsg, state.channel, { sessionId: state.sessionId });
              return { ...state, response: responseMsg, currentStep: "done" };
            }

            const failMsg = `⚠️ Could not focus ${appLabel} to write directly (${writeRes?.error || "window unavailable"}).\n\nHere is the generated content:\n\n${contentToWrite}`;
            state.onToken?.(failMsg);
            addMessage("assistant", failMsg, state.channel);
            return { ...state, response: failMsg, currentStep: "error" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "app_save") {
          try {
            const pathMod = await import("path");
            const osMod = await import("os");
            const { getTaskContext, setActiveTarget } = await import("../conversation/taskContextStore.js");
            const { saveDesktopAppDocument, verifySavedDesktopFile } = await import("../tools/laptop/desktopControl.js");

            const sessionCtx = getTaskContext(state.channel, state.sessionId);
            const targetApp = fastCommand.app || sessionCtx?.activeTarget?.app || "notepad";
            const windowHint = resolveWriteAppWindowHint(targetApp);
            const rawName = fastCommand.fileName.trim();
            const fileName = /\.[a-z0-9]{1,6}$/i.test(rawName) ? rawName : `${rawName}.txt`;
            const targetPath = pathMod.isAbsolute(rawName)
              ? rawName
              : pathMod.join(osMod.homedir(), "Documents", fileName);
            const expectedContent =
              typeof sessionCtx?.activeTarget?.metadata?.lastContent === "string"
                ? sessionCtx.activeTarget.metadata.lastContent
                : undefined;

            const saveRes = await saveDesktopAppDocument({
              targetApp: windowHint,
              filePath: targetPath,
              expectedContent,
              overwrite: true,
            });
            const diskVerify = verifySavedDesktopFile(targetPath, expectedContent);

            if (saveRes.success && diskVerify.verified) {
              setActiveTarget(
                state.channel,
                { targetType: "file", app: targetApp, filePath: targetPath, title: fileName, verified: true },
                state.sessionId
              );
              const okMsg = `✅ Saved **${windowHint}** file to \`${targetPath}\` and verified its contents on disk.`;
              state.onToken?.(okMsg);
              addMessage("assistant", okMsg, state.channel);
              return { ...state, response: okMsg, currentStep: "done" };
            }

            const failMsg = `❌ Could not save **${windowHint}** to \`${targetPath}\`: ${saveRes.error || diskVerify.error || "save verification failed"}`;
            state.onToken?.(failMsg);
            addMessage("assistant", failMsg, state.channel);
            return { ...state, response: failMsg, currentStep: "error" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "mcp_list") {
          try {
            type McpServerSummary = { name: string; version: string; toolCount: number; tools: string[] };
            const res = (await dispatchTool("mcp.list_servers", {})) as {
              data?: { count?: number; servers?: McpServerSummary[] };
              count?: number;
              servers?: McpServerSummary[];
            };
            const data = (res && res.data) ? res.data : (res || {});
            const servers = data?.servers?.map((s: McpServerSummary) => `• **${s.name}** (v${s.version}) - ${s.toolCount} tools: \`[${s.tools.join(', ')}]\``).join('\n') || "No registered servers";
            const responseMsg = `📦 **Registered MCP Servers (${data?.count || data?.servers?.length || 0})**:\n\n${servers}`;
            state.onToken?.(responseMsg);
            addMessage("assistant", responseMsg, state.channel);
            return { ...state, response: responseMsg, currentStep: "done" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "memory_store") {
          try {
            const { storeFact, getFact } = await import("../memory/longTerm.js");
            storeFact(fastCommand.category, fastCommand.key, fastCommand.value, 1.0, "user_explicit");
            const stored = getFact(fastCommand.category, fastCommand.key);
            if (stored) {
              const responseMsg = `I've saved that to my long-term memory: ${fastCommand.key} = "${fastCommand.value}".`;
              state.onToken?.(responseMsg);
              addMessage("assistant", responseMsg, state.channel);
              return { ...state, response: responseMsg, currentStep: "done" };
            }
            throw new Error("Failed to verify SQLite fact persistence");
          } catch {
            const errorMsg = "I couldn't save that to long-term memory.";
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "memory_list") {
          try {
            const { buildUserProfile } = await import("../memory/longTerm.js");
            const profile = buildUserProfile();
            const responseMsg = `Here is what I remember about you:\n\n${profile}`;
            state.onToken?.(responseMsg);
            addMessage("assistant", responseMsg, state.channel);
            return { ...state, response: responseMsg, currentStep: "done" };
          } catch {
            const errorMsg = "I couldn't retrieve your memory profile.";
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "memory_query") {
          try {
            const { getAllFacts, searchFacts } = await import("../memory/longTerm.js");
            const rawTarget = fastCommand.query.toLowerCase().trim();
            // 1. Direct search by query text
            let matching = searchFacts(rawTarget);
            // 2. Tokenized search across all facts
            if (matching.length === 0) {
              const all = getAllFacts();
              const tokens = rawTarget
                .split(/\s+/)
                .filter((t) => t.length > 2 && !["what", "tell", "about", "your", "name", "meri", "mera", "favorite", "fav", "kya", "hai"].includes(t));

              matching = all.filter((f) => {
                const combined = `${f.key} ${f.value}`.toLowerCase();
                return tokens.length > 0 && tokens.every((token) => combined.includes(token));
              });

              if (matching.length === 0 && tokens.length > 0) {
                matching = all.filter((f) => {
                  const combined = `${f.key} ${f.value}`.toLowerCase();
                  return tokens.some((token) => combined.includes(token));
                });
              }
            }

            if (matching.length > 0) {
              const fact = matching[0];
              const responseMsg = `According to my memory: ${fact.value}.`;
              state.onToken?.(responseMsg);
              addMessage("assistant", responseMsg, state.channel);
              return { ...state, response: responseMsg, currentStep: "done" };
            } else {
              const responseMsg = `I checked my memory, but I couldn't find any saved facts matching "${fastCommand.query}".`;
              state.onToken?.(responseMsg);
              addMessage("assistant", responseMsg, state.channel);
              return { ...state, response: responseMsg, currentStep: "done" };
            }
          } catch {
            const errorMsg = "I couldn't retrieve that from memory.";
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "browser_tab_control") {
          try {
            const { executeDesktopBatch, focusDesktopBrowserTab } = await import("../tools/laptop/desktopControl.js");
            const { operation, siteName, homeUrl } = fastCommand;

            const focused = await focusDesktopBrowserTab(siteName, "chrome").catch(() => ({
              success: false,
              found: false,
              tabMatched: false,
            }));

            if (!focused?.found || (siteName && focused.tabMatched === false)) {
              const targetDesc = siteName ? `browser mein "${siteName}" ka koi open tab` : "koi open browser window";
              const noTabMsg = `Tumhare laptop pe abhi ${targetDesc} nahi mila — isliye maine koi doosra tab touch nahi kiya.`;
              state.onToken?.(noTabMsg);
              addMessage("assistant", noTabMsg, state.channel, { sessionId: state.sessionId });
              return { ...state, response: noTabMsg, currentStep: "done" };
            }

            let doneMsg = "";
            if (operation === "home") {
              if (homeUrl) {
                await executeDesktopBatch(
                  [
                    { action: "sleep", params: { SleepMs: 110 } },
                    { action: "key", params: { Key: "^l" } },
                    { action: "sleep", params: { SleepMs: 90 } },
                    { action: "type", params: { Text: homeUrl } },
                    { action: "sleep", params: { SleepMs: 70 } },
                    { action: "key", params: { Key: "{ENTER}" } },
                  ],
                  `browser-home-${siteName || "tab"}`
                );
                doneMsg = `✅ ${siteName || "Website"} ke usi Chrome tab ko seedha Home Page (\`${homeUrl}\`) pe le aaya hoon!`;
              } else {
                // Generic active tab without named site: Alt+Home goes to browser home or Alt+Left goes back
                await executeDesktopBatch(
                  [
                    { action: "sleep", params: { SleepMs: 100 } },
                    { action: "key", params: { Key: "%{HOME}" } },
                  ],
                  "browser-home-generic"
                );
                doneMsg = "✅ Active Chrome tab ko Home Page pe le gaya hoon.";
              }
            } else if (operation === "close_tab") {
              await executeDesktopBatch(
                [
                  { action: "sleep", params: { SleepMs: 100 } },
                  { action: "key", params: { Key: "^w" } },
                ],
                "browser-close-tab"
              );
              doneMsg = `✅ ${siteName ? `"${siteName}"` : "Active"} Chrome tab close kar diya hai.`;
            } else if (operation === "back") {
              await executeDesktopBatch(
                [
                  { action: "sleep", params: { SleepMs: 100 } },
                  { action: "key", params: { Key: "%{LEFT}" } },
                ],
                "browser-back"
              );
              doneMsg = `⬅️ ${siteName ? `"${siteName}"` : "Active"} Chrome tab pe back chala gaya hoon.`;
            } else if (operation === "forward") {
              await executeDesktopBatch(
                [
                  { action: "sleep", params: { SleepMs: 100 } },
                  { action: "key", params: { Key: "%{RIGHT}" } },
                ],
                "browser-forward"
              );
              doneMsg = `➡️ ${siteName ? `"${siteName}"` : "Active"} Chrome tab pe forward chala gaya hoon.`;
            } else if (operation === "refresh") {
              await executeDesktopBatch(
                [
                  { action: "sleep", params: { SleepMs: 100 } },
                  { action: "key", params: { Key: "^r" } },
                ],
                "browser-refresh"
              );
              doneMsg = `🔄 ${siteName ? `"${siteName}"` : "Active"} Chrome tab refresh kar diya hai.`;
            } else if (operation === "next_tab") {
              await executeDesktopBatch(
                [
                  { action: "sleep", params: { SleepMs: 100 } },
                  { action: "key", params: { Key: "^{TAB}" } },
                ],
                "browser-next-tab"
              );
              doneMsg = "➡️ Next Chrome tab pe switch kar diya hai.";
            } else if (operation === "prev_tab") {
              await executeDesktopBatch(
                [
                  { action: "sleep", params: { SleepMs: 100 } },
                  { action: "key", params: { Key: "^+{TAB}" } },
                ],
                "browser-prev-tab"
              );
              doneMsg = "⬅️ Previous Chrome tab pe switch kar diya hai.";
            } else if (operation === "scroll_down") {
              await executeDesktopBatch(
                [
                  { action: "sleep", params: { SleepMs: 80 } },
                  { action: "key", params: { Key: "{PGDN}" } },
                ],
                "browser-scroll-down"
              );
              doneMsg = "⬇️ Page niche scroll kar diya hai.";
            } else if (operation === "scroll_up") {
              await executeDesktopBatch(
                [
                  { action: "sleep", params: { SleepMs: 80 } },
                  { action: "key", params: { Key: "{PGUP}" } },
                ],
                "browser-scroll-up"
              );
              doneMsg = "⬆️ Page upar scroll kar diya hai.";
            } else if (operation === "pause") {
              const pauseKey = siteName?.toLowerCase() === "youtube" ? "k" : " ";
              await executeDesktopBatch(
                [
                  { action: "sleep", params: { SleepMs: 100 } },
                  { action: "key", params: { Key: pauseKey } },
                ],
                "browser-pause"
              );
              doneMsg = `⏸️ ${siteName ? `"${siteName}"` : "Active tab"} pe media pause/toggle kar diya hai.`;
            }

            state.onToken?.(doneMsg);
            addMessage("assistant", doneMsg, state.channel, { sessionId: state.sessionId });
            return { ...state, response: doneMsg, currentStep: "done" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel, { sessionId: state.sessionId });
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "system_info") {
          try {
            const t0 = Date.now();
            const info = (await dispatchTool("system.info", {})) as Record<string, unknown>;
            const summary =
              typeof info === "string"
                ? info
                : `💻 **System Status** (${Date.now() - t0}ms):\n${JSON.stringify(info, null, 2)}`;
            state.onToken?.(summary);
            addMessage("assistant", summary, state.channel);
            return { ...state, response: summary, currentStep: "done" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "git_status") {
          try {
            const t0 = Date.now();
            const cwd = process.cwd();
            const repoPath =
              fastCommand.repoPath ||
              (/[\\/]src[\\/]web$/i.test(cwd) ? cwd.replace(/[\\/]src[\\/]web$/i, "") : cwd);
            const gitRes = (await dispatchTool("git.status", { repo_path: repoPath })) as Record<string, unknown>;
            const summary =
              typeof gitRes === "string"
                ? gitRes
                : `🌿 **Git Status** (\`${repoPath}\`, ${Date.now() - t0}ms):\n${JSON.stringify(gitRes, null, 2)}`;
            state.onToken?.(summary);
            addMessage("assistant", summary, state.channel);
            return { ...state, response: summary, currentStep: "done" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "list_files") {
          try {
            const t0 = Date.now();
            const cwd = process.cwd();
            const targetPath =
              fastCommand.path ||
              (/[\\/]src[\\/]web$/i.test(cwd) ? cwd.replace(/[\\/]src[\\/]web$/i, "") : cwd);
            const listRes = (await dispatchTool("fs.list_directory", { path: targetPath })) as Record<string, unknown>;
            const summary =
              typeof listRes === "string"
                ? listRes
                : `📁 **Files in \`${targetPath}\`** (${Date.now() - t0}ms):\n${JSON.stringify(listRes, null, 2)}`;
            state.onToken?.(summary);
            addMessage("assistant", summary, state.channel);
            return { ...state, response: summary, currentStep: "done" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "multi_dag") {
          try {
            const t0 = Date.now();
            const { tryDeterministicDagPlan } = await import("../workflow/dagPlanner.js");
            const { resourceLanes } = await import("../runtime/resourceLanes.js");
            const dagPlan = tryDeterministicDagPlan(fastCommand.raw);
            if (dagPlan && dagPlan.workflowParams.steps.length > 0) {
              const cwd = process.cwd();
              const repoRoot = /[\\/]src[\\/]web$/i.test(cwd) ? cwd.replace(/[\\/]src[\\/]web$/i, "") : cwd;
              const steps = dagPlan.workflowParams.steps;
              const resultsById = new Map<string, { name: string; toolId: string; output: string; ms: number }>();
              const pending = new Set(steps.map((s) => s.id!));

              state.onToken?.(
                `⚡ Running ${steps.length} tasks via Parallel DAG (${dagPlan.parallelRoots} parallel root(s))...\n`
              );

              // Topological wave execution: all ready steps in a wave run in TRUE PARALLEL!
              while (pending.size > 0) {
                const ready = steps.filter(
                  (s) =>
                    pending.has(s.id!) &&
                    (s.dependsOn ?? []).every((dep) => !pending.has(dep))
                );
                if (ready.length === 0) break;

                await Promise.all(
                  ready.map(async (step) => {
                    const st0 = Date.now();
                    const toolId = step.input.toolId || "system.info";
                    const rawParams = { ...(step.input.params || {}) } as Record<string, unknown>;
                    delete rawParams.__lane;
                    if (toolId === "git.status" && !rawParams.repo_path) rawParams.repo_path = repoRoot;
                    if (toolId === "fs.list_directory" && (!rawParams.path || rawParams.path === ".")) {
                      rawParams.path = repoRoot;
                    }
                    // Interpolate {{steps.<id>.output}} for dependent summary steps
                    if (typeof rawParams.content === "string") {
                      rawParams.content = rawParams.content.replace(
                        /\{\{steps\.([a-zA-Z0-9_-]+)\.output\}\}/g,
                        (_, sid) => resultsById.get(sid)?.output ?? ""
                      );
                    }
                    const out = await resourceLanes.nativeIo.run(() => dispatchTool(toolId, rawParams));
                    const outStr =
                      typeof out === "string"
                        ? out
                        : JSON.stringify(out, null, 2).slice(0, 1200);
                    resultsById.set(step.id!, {
                      name: step.name,
                      toolId,
                      output: outStr,
                      ms: Date.now() - st0,
                    });
                    pending.delete(step.id!);
                  })
                );
              }

              const totalMs = Date.now() - t0;
              const lines = Array.from(resultsById.entries()).map(
                ([id, r]) => `### ✅ ${id}: ${r.name} (\`${r.toolId}\`, ${r.ms}ms)\n${r.output.slice(0, 600)}`
              );
              const responseMsg = `🚀 **Parallel Multi-Task Completed in ${totalMs}ms** (0 LLM calls):\n\n${lines.join("\n\n")}`;
              state.onToken?.(responseMsg);
              addMessage("assistant", responseMsg, state.channel);
              return { ...state, response: responseMsg, currentStep: "done" };
            }
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }

        if (fastCommand.kind === "social_message" || fastCommand.kind === "browser_act") {
          try {
            const goal =
              fastCommand.kind === "social_message"
                ? `Send message to ${fastCommand.recipient} on ${fastCommand.platform}: ${fastCommand.message}`
                : fastCommand.goal || fastCommand.raw;

            const startUrl = fastCommand.kind === "browser_act" ? fastCommand.targetUrl : undefined;

            // Parse inline key=value pairs for 0-LLM deterministic form autofill (clean single-token keys)
            const formData: Record<string, string> = {};
            const kvRe = /\b([a-zA-Z][a-zA-Z0-9_]{1,20})\s*=\s*["']?([^,"';\n]+)["']?/g;
            let kv: RegExpExecArray | null;
            while ((kv = kvRe.exec(goal)) !== null) {
              const k = kv[1]!.trim().toLowerCase();
              const v = kv[2]!.trim();
              if (k && v && !["http", "https", "goal", "url"].includes(k)) {
                formData[k] = v;
              }
            }

            state.onToken?.(`🌐 Launching Universal Web Operator for goal: "${goal}"...\n`);
            const res = (await dispatchTool("browser.autonomous_act", {
              goal,
              ...(startUrl ? { startUrl } : {}),
              ...(Object.keys(formData).length > 0 ? { formData } : {}),
            })) as { status?: string; requiresApproval?: boolean; summary?: string; details?: string } | undefined;

            if (res?.status === "AWAITING_APPROVAL" || res?.requiresApproval) {
              const { setPendingActionApproval } = await import("../conversation/pendingIntentStore.js");
              setPendingActionApproval(
                state.channel,
                {
                  intent: "ACTION_APPROVAL",
                  actionType: "browser.autonomous_act",
                  platform: startUrl || "browser",
                  target: goal,
                  targetUrl: startUrl,
                  params: {
                    goal,
                    ...(startUrl ? { startUrl } : {}),
                    ...(Object.keys(formData).length > 0 ? { formData } : {}),
                  },
                  approvalState: "pending",
                  createdAt: Date.now(),
                  expiresAt: Date.now() + 5 * 60 * 1000,
                },
                state.sessionId
              );
            }

            const responseMsg =
              res?.summary || res?.details || `Processed autonomous action for "${goal}".`;
            state.onToken?.(responseMsg);
            addMessage("assistant", responseMsg, state.channel);
            return { ...state, response: responseMsg, currentStep: "done" };
          } catch (err) {
            const errorMsg = formatErrorForUser(err);
            state.onToken?.(errorMsg);
            addMessage("assistant", errorMsg, state.channel);
            return { ...state, response: errorMsg, currentStep: "error" };
          }
        }
      }

      const executionResults: Array<{ tool: string; result: unknown }> = [];
      const directResponse = await tryDirectLaunch(state);

      if (directResponse) {
        log.info("DIRECT LAUNCH EXECUTED");
        log.info("TOOL EXECUTION COMPLETE", { tool: "directLaunch", result: directResponse });
        if (IS_RUNTIME_DEBUG) {
          log.info("EXECUTION COMPLETED", {
            intent: state.intent,
            source: state.executionSource,
            executionMs: Date.now() - startTimestamp,
          });
        }
        addMessage("assistant", directResponse, state.channel);
        return { ...state, response: directResponse, currentStep: "done" };
      }

      const rawUserPrompt = lastUserMsg || state.currentInput;
      const isCompoundOrFileOrSummary =
        /\b(?:and\s+(?:save|write|summarize|summarise|create|store|list|check)|into\s+[\w./\\-]+|to\s+[\w./\\-]+\.[a-z0-9]{1,6}|then\s+|summary\b|bullet\b|research\b)\b/i.test(
          rawUserPrompt
        ) ||
        /\b(?:read|write|create|save|show|list|check)\b.*(?:\.\.[\\/]|(?:^|\s)[\w.-]+[\\/][\w.-]+\.[a-z0-9]{1,6}\b|\b\.env\b)/i.test(
          rawUserPrompt
        );

      if (state.intent === IntentEnum.BROWSER_SEARCH && !isCompoundOrFileOrSummary) {
        const extraction = extractQuery(state.currentInput);
        const query = extraction?.query?.trim();
        if (query) {
          const { dispatchTool } = await import("../tools/dispatcher.js");
          try {
            const searchResult = await dispatchTool(RuntimeCommand.WEB_SEARCH, { query }) as { success?: boolean; response?: string };
            if (searchResult && searchResult.success !== false) {
              const response = searchResult.response?.trim() || `Searching Google for "${query}"...`;
              addMessage("assistant", response, state.channel);
              return { ...state, response, currentStep: "done" };
            }
            throw new Error(searchResult?.response || "Search tool returned failure");
          } catch (err) {
            log.warn("WEB_SEARCH dispatch failed, running fallback recovery...", { error: String(err) });
            try {
              const fallbackUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
              await openUrl("https://www.google.com");
              await openUrl(fallbackUrl);
              const recoveryMsg = `Primary search tool failed. Recovered using fallback: searching Google for "${query}"...`;
              addMessage("assistant", recoveryMsg, state.channel);
              return { ...state, response: recoveryMsg, currentStep: "done" };
            } catch (fallbackErr) {
              const formattedError = `Failed to execute search. ${formatErrorForUser(fallbackErr)}`;
              addMessage("assistant", formattedError, state.channel);
              return { ...state, response: formattedError, currentStep: "error" };
            }
          }
        }

        const invalidSearchMessage = "I couldn't extract a valid search query from that request.";
        addMessage("assistant", invalidSearchMessage, state.channel);
        return { ...state, response: invalidSearchMessage, currentStep: "error" };
      }

      const normalized = state.currentInput.toLowerCase();
      const globalBrowserMatchResolver = REGEX.globalBrowser.exec(normalized);
      const detectedBrowser = globalBrowserMatchResolver?.[1]?.toLowerCase();
      if (detectedBrowser) {
        log.info("BROWSER CONTEXT DETECTED (resolver)", { detectedBrowser });
      }
      const toolsToExecute: Array<{ id: string; params: Record<string, unknown> }> = [];

      // Parse commands for downloads/gmail/youtube/chrome/notepad/calculator
      if (normalized.includes("open downloads") || normalized.includes("launch downloads")) {
        const targetPath = process.env.USERPROFILE ? `${process.env.USERPROFILE}\\Downloads` : "C:\\Users\\dell\\Downloads";
        toolsToExecute.push({ id: "system.open_path", params: { path: targetPath } });
      } else if (normalized.includes("open gmail") || normalized.includes("launch gmail")) {
        toolsToExecute.push({
          id: "browser.navigate",
          params: { url: "https://mail.google.com", ...(detectedBrowser ? { browser: detectedBrowser } : {}) }
        });
      } else if (normalized.includes("open youtube") || normalized.includes("launch youtube")) {
        toolsToExecute.push({
          id: "browser.navigate",
          params: { url: "https://www.youtube.com", ...(detectedBrowser ? { browser: detectedBrowser } : {}) }
        });
      } else if (normalized.includes("open chrome") || normalized.includes("launch chrome")) {
        toolsToExecute.push({ id: "system.open_app", params: { app: "chrome" } });
      } else if (normalized.includes("open notepad") || normalized.includes("launch notepad")) {
        toolsToExecute.push({ id: "system.open_app", params: { app: "notepad" } });
      } else if (normalized.includes("open calculator") || normalized.includes("launch calculator") || normalized.includes("open calc")) {
        toolsToExecute.push({ id: "system.open_app", params: { app: "calculator" } });
      } else if (isScreenshotActionCommand(state.currentInput)) {
        toolsToExecute.push({ id: "system.screenshot", params: {} });
      }

      if (toolsToExecute.length > 0) {
        const { dispatchTool } = await import("../tools/dispatcher.js");
        let lastFeedback = "";
        for (const toolCall of toolsToExecute) {
          log.info("Executing tool", { id: toolCall.id, params: toolCall.params });

          let feedback = "Executing action...";
          if (toolCall.id === "system.open_path") {
            feedback = "Opening Downloads folder...";
          } else if (toolCall.id === "browser.navigate") {
            const url = (toolCall.params.url as string) || "";
            const siteName = url.includes("gmail") ? "Gmail" : url.includes("youtube") ? "YouTube" : "Website";
            const browserName = toolCall.params.browser ? (toolCall.params.browser as string).charAt(0).toUpperCase() + (toolCall.params.browser as string).slice(1) : "";
            feedback = browserName ? `Opening ${siteName} in ${browserName}...` : `Opening ${siteName}...`;
          } else if (toolCall.id === "system.open_app") {
            const app = (toolCall.params.app as string) || "";
            const appName = app.toLowerCase() === "chrome" ? "Google Chrome" : app.toLowerCase() === "notepad" ? "Notepad" : app.toLowerCase() === "calculator" ? "Calculator" : app.charAt(0).toUpperCase() + app.slice(1);
            feedback = `Opening ${appName}...`;
          } else if (toolCall.id === "system.screenshot") {
            feedback = "Screenshot captured successfully.";
          }

          lastFeedback = feedback;
          state.onToken?.(feedback);

          try {
            const result = await dispatchTool(toolCall.id, toolCall.params);
            executionResults.push({ tool: toolCall.id, result });
            log.info("TOOL EXECUTION COMPLETE", { tool: toolCall.id, result });
          } catch (err) {
            const formattedError = formatErrorForUser(err);
            state.onToken?.(formattedError);
            throw new Error(formattedError);
          }
        }
        log.info("DIRECT LAUNCH EXECUTED");
        const successMsg = lastFeedback || "Task completed";
        if (IS_RUNTIME_DEBUG) {
          log.info("EXECUTION COMPLETED", {
            intent: state.intent,
            source: state.executionSource,
            executionMs: Date.now() - startTimestamp,
          });
        }
        addMessage("assistant", successMsg, state.channel);
        return { ...state, response: successMsg, currentStep: "done" };
      }

      // Before giving up, try Universal Execution Engine decomposition (handles file ops, web research, system info, etc.)
      try {
        const { decomposeTask } = await import("../orchestration/universalPlan.js");
        const { executeUniversalPlan } = await import("../orchestration/universalExecutor.js");
        const { getTaskContext } = await import("../conversation/taskContextStore.js");
        const activeTarget = getTaskContext(state.channel, state.sessionId)?.activeTarget;
        const decomposed = decomposeTask(rawUserPrompt, { activeTarget });
        const hasConcreteAction =
          decomposed.actions.length > 0 && !decomposed.actions.every((a) => a.type === "task.execute_step");
        if (hasConcreteAction) {
          const execRes = await executeUniversalPlan(decomposed, {
            channel: state.channel,
            sessionId: state.sessionId,
          });
          state.onToken?.(execRes.summary);
          addMessage("assistant", execRes.summary, state.channel, { sessionId: state.sessionId });
          return { ...state, response: execRes.summary, currentStep: execRes.success ? "done" : "error" };
        }
      } catch (planErr) {
        log.warn("Universal plan fallback in laptopAgent failed", {
          error: planErr instanceof Error ? planErr.message : String(planErr),
        });
      }

      // Delegate to unified n8n-style ToolsAgent (native Ollama tools + clarification + recovery) instead of dead-ending
      const { runToolsAgent } = await import("../agents/toolsAgent.js");
      log.info("Delegating unmatched execution request to ToolsAgent", { rawUserPrompt });
      const toolsRes = await runToolsAgent({
        input: rawUserPrompt,
        channel: state.channel,
        sessionId: state.sessionId,
        model: state.selectedModel,
        onToken: state.onToken,
      });
      if (IS_RUNTIME_DEBUG) {
        log.info("EXECUTION COMPLETED (ToolsAgent)", {
          intent: state.intent,
          iterations: toolsRes.iterations,
          toolsUsed: toolsRes.toolsUsed.length,
          executionMs: Date.now() - startTimestamp,
        });
      }
      return {
        ...state,
        response: toolsRes.response,
        currentStep: toolsRes.success || toolsRes.awaitingApproval ? "done" : "error",
      };
    } catch (err) {
      if (IS_RUNTIME_DEBUG) {
        log.info("EXECUTION FAILURE DETECTED", {
          intent: state.intent,
          source: state.executionSource,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      const errMsg = formatErrorForUser(err);
      addMessage("assistant", errMsg, state.channel);
      return { ...state, response: errMsg, currentStep: "error" };
    }
  }

  // Get relevant tools for this intent
  const toolNames = TOOL_REGISTRY
    .filter(t => {
      if (state.intent === "system_control") return t.category === "system" || t.category === "browser";
      if (state.intent === "browser_action" || state.intent === IntentEnum.BROWSER_SEARCH) return t.category === "browser" || t.category === "system";
      if (state.intent === "file_operation") return t.category === "filesystem";
      return true;
    })
    .map(t => `${t.id}: ${t.description}`);

  // Ask LLM to select tools and generate response
  const messages: ChatMessage[] = [
    {
      role: "system",
      content: `${SYSTEM_PROMPT}\n\n${buildToolSelectionPrompt(toolNames)}\n\n${state.contextBlock}`,
    },
    { role: "user", content: state.currentInput },
  ];

  const response = await chat({
    model: state.selectedModel,
    messages,
    options: { ...GenerationPresets.precise, num_ctx: DEFAULT_NUM_CTX, num_predict: getNumPredict(state.intent) },
  });

  // Check for tool calls and execute if safe
  const executionResults: Array<{ tool: string; result: unknown }> = [];
  try {
    let parsed: { tools: Array<{ id: string; params: Record<string, unknown> }>; reasoning: string } = { tools: [], reasoning: "" };
    try {
      const jsonMatch = response.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          parsed = JSON.parse(jsonMatch[0]);
        } catch {
          // Try to extract tools array manually if JSON is malformed
          const toolsMatch = response.match(/"tools"\s*:\s*(\[[\s\S]*?\])/);
          const reasoningMatch = response.match(/"reasoning"\s*:\s*"([^"]*)"/);
          if (toolsMatch) {
            try {
              parsed.tools = JSON.parse(toolsMatch[1]);
            } catch {
              parsed.tools = [];
            }
          }
          if (reasoningMatch) {
            parsed.reasoning = reasoningMatch[1];
          }
        }
      }
    } catch {
      parsed = { tools: [], reasoning: "" };
    }

    if (parsed.tools) {
      parsed.tools = parsed.tools.filter(
        (t): t is { id: string; params: Record<string, unknown> } => {
          const item = t as Record<string, unknown> | null;
          return !!item && typeof item === "object" && typeof item.id === "string";
        }
      );
    }

    log.info("Parsed tools:", { tools: parsed.tools });

    if (parsed.tools?.length > 0) {
      for (const toolCall of parsed.tools) {
        log.info("Executing tool", { id: toolCall.id, params: toolCall.params });
        const toolDef = TOOL_REGISTRY.find(t => t.id === toolCall.id);
        if (!toolDef) {
          throw new Error(`No tool definition found for ${toolCall.id}`);
        }

        // Safety Check
        const needsConfirm = requiresConfirmation(toolDef, env.SAFETY_MODE as "strict" | "moderate" | "permissive");

        if (needsConfirm) {
          return {
            ...state,
            requiresConfirmation: true,
            pendingConfirmation: {
              toolId: toolCall.id,
              params: toolCall.params,
              reason: `Tool "${toolDef.name}" requires your confirmation (${toolDef.permission} permission).`,
            },
            response: `🔒 ${toolDef.name} ke liye permission chahiye. Kya run karun?\n> \`${toolCall.id}\` with params: ${JSON.stringify(toolCall.params)}`,
            currentStep: "responding",
          };
        }

        // Execute safe tools
        const result = await import("../tools/dispatcher.js").then(m => m.dispatchTool(toolCall.id, toolCall.params));
        executionResults.push({ tool: toolCall.id, result });
      }

      // If we executed tools, generate a new response based on results
      if (executionResults.length > 0) {
        const allLaunchesCompleted = executionResults.every((entry) => {
          const result = entry.result as Record<string, unknown> | null;
          return !!result && result.success === true && result.message === "Task completed";
        });

        if (allLaunchesCompleted) {
          addMessage("assistant", "Task completed", state.channel);
          return { ...state, response: "Task completed", currentStep: "done" };
        }

        const friendlyMessages: ChatMessage[] = [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: state.currentInput },
          { role: "assistant", content: `I executed these tools: ${JSON.stringify(executionResults)}` },
          { role: "user", content: "Now give a short friendly response in the same language the user used. Confirm success only for tools whose result shows success=true. Do not say Task completed unless the result message is exactly Task completed." }
        ];

        const friendlyResponse = await chat({
          model: state.selectedModel,
          messages: friendlyMessages,
          options: { ...GenerationPresets.conversational, num_ctx: DEFAULT_NUM_CTX, num_predict: getNumPredict(state.intent) },
        });

        addMessage("assistant", friendlyResponse, state.channel);
        return { ...state, response: friendlyResponse, currentStep: "done" };
      }
    }
  } catch (err) {
    log.error("Tool selection or execution failed", err, { command: state.currentInput });
    const userMessage = formatErrorForUser(err);
    addMessage("assistant", userMessage, state.channel);
    return { ...state, response: userMessage, currentStep: "error" };
  }

  const { enforceActionExecutionGuard } = await import("../validation/actionExecutionGuard.js");
  const guardResult = enforceActionExecutionGuard(state.intent, executionResults, response);

  addMessage("user", state.currentInput, state.channel, { intent: state.intent });
  addMessage("assistant", guardResult.guardedResponse, state.channel);

  return {
    ...state,
    response: guardResult.guardedResponse,
    currentStep: guardResult.allowed ? "done" : "error",
  };
}
