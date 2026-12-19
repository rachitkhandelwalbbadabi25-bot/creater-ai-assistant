// ════════════════════════════════════════════════════════════════════════════════
// src/tools/browserCopilot.ts — Visible Browser Co-Pilot (#21)
// Opens a visible on-screen Chromium window (Playwright) for research/comparison,
// extracts structured results, formats a clean Markdown table for Chat, and
// ALWAYS closes the browser immediately after to protect 16GB laptop RAM.
// ════════════════════════════════════════════════════════════════════════════════

import * as path from "path";
import * as fs from "fs";
import { PROJECT_ROOT } from "../config/index.js";
import { isCDPAvailable } from "../mcp/browser/browserClient.js";
import { getRamSnapshot } from "../runtime/ramGuard.js";
import { fetchCleanWebPage } from "./webReader.js";
import { reportAgentSpawned, reportAgentFinished } from "../orchestration/agentTelemetry.js";

/**
 * Unwraps DuckDuckGo redirect URLs (`https://duckduckgo.com/l/?uddg=...&rut=...`)
 * into clean, direct destination URLs so chat UI never distorts and links work directly.
 */
export function decodeSearchResultUrl(rawUrl: string): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  try {
    const normalized = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
    const parsed = new URL(normalized);
    if (parsed.hostname.includes("duckduckgo.com") && parsed.pathname.startsWith("/l/")) {
      const uddg = parsed.searchParams.get("uddg");
      if (uddg) {
        return decodeURIComponent(uddg).trim();
      }
    }
    return normalized;
  } catch {
    return trimmed;
  }
}

export function getCreaterChromeProfileDir(): string {
  const dir = path.resolve(PROJECT_ROOT, "data", "creater-chrome-profile");
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

const globalForBrowser = globalThis as unknown as {
  __createrPersistentBrowserCtx?: import("playwright").BrowserContext | null;
};

/**
 * Opens a URL in a logged-in Chrome session:
 * 1) Attaches to user's existing Chrome CDP (port 9222) if running.
 * 2) Reuses an already-open persistent Creater Chrome window if alive (avoids profile lock!).
 * 3) Otherwise launches Chrome with a persistent profile (`data/creater-chrome-profile`)
 *    so logins (LinkedIn, Internshala, etc.) persist across sessions, leaving the window open.
 */
export async function openPageInLoggedInBrowser(
  url: string
): Promise<{
  ok: boolean;
  mode: "cdp" | "persistent_chrome" | "persistent_chromium" | "error";
  page?: import("playwright").Page;
  url: string;
  error?: string;
}> {
  const cleanUrl = decodeSearchResultUrl(url);
  const cdpPort = Number(process.env.CHROME_CDP_PORT) || 9222;
  try {
    const pw = await import("playwright");

    if (await isCDPAvailable(cdpPort)) {
      const browser = await pw.chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, { timeout: 3000 });
      const ctx = browser.contexts()[0] ?? (await browser.newContext());
      const page = await ctx.newPage();
      await page.goto(cleanUrl, { waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
      await page.bringToFront().catch(() => {});
      return { ok: true, mode: "cdp", page, url: cleanUrl };
    }

    // Reuse existing persistent context if still open (prevents profile-lock crash on 2nd open)
    if (globalForBrowser.__createrPersistentBrowserCtx) {
      try {
        const existingPages = globalForBrowser.__createrPersistentBrowserCtx.pages();
        const matchingPage = existingPages.find((p) => !p.isClosed() && p.url().includes(cleanUrl));
        const page = matchingPage ?? (await globalForBrowser.__createrPersistentBrowserCtx.newPage());
        if (!matchingPage) {
          await page.goto(cleanUrl, { waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
        }
        await page.bringToFront().catch(() => {});
        return { ok: true, mode: "persistent_chrome", page, url: cleanUrl };
      } catch {
        globalForBrowser.__createrPersistentBrowserCtx = null;
      }
    }

    const profileDir = getCreaterChromeProfileDir();
    try {
      const ctx = await pw.chromium.launchPersistentContext(profileDir, {
        channel: "chrome",
        headless: false,
        viewport: null,
        args: ["--disable-dev-shm-usage", "--no-first-run"],
      });
      globalForBrowser.__createrPersistentBrowserCtx = ctx;
      ctx.on("close", () => {
        globalForBrowser.__createrPersistentBrowserCtx = null;
      });
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      await page.goto(cleanUrl, { waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
      await page.bringToFront().catch(() => {});
      return { ok: true, mode: "persistent_chrome", page, url: cleanUrl };
    } catch {
      const ctx = await pw.chromium.launchPersistentContext(profileDir, {
        headless: false,
        viewport: null,
        args: ["--disable-dev-shm-usage", "--no-first-run"],
      });
      globalForBrowser.__createrPersistentBrowserCtx = ctx;
      ctx.on("close", () => {
        globalForBrowser.__createrPersistentBrowserCtx = null;
      });
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      await page.goto(cleanUrl, { waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
      await page.bringToFront().catch(() => {});
      return { ok: true, mode: "persistent_chromium", page, url: cleanUrl };
    }
  } catch (err) {
    return {
      ok: false,
      mode: "error",
      url: cleanUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function openUrlInLoggedInBrowser(
  url: string
): Promise<{ ok: boolean; mode: "cdp" | "persistent_chrome" | "persistent_chromium" | "error"; url: string; error?: string }> {
  const res = await openPageInLoggedInBrowser(url);
  return { ok: res.ok, mode: res.mode, url: res.url, ...(res.error ? { error: res.error } : {}) };
}

export interface BrowserCopilotItem {
  title: string;
  url: string;
  snippet: string;
}

export interface BrowserCopilotResult {
  ok: boolean;
  query: string;
  mode: "visible_playwright" | "lightweight_fallback";
  items: BrowserCopilotItem[];
  markdownTable: string;
  durationMs: number;
  error?: string;
}

function buildMarkdownTable(query: string, items: BrowserCopilotItem[]): string {
  if (items.length === 0) {
    return `🌐 **Browser Co-Pilot (${query}):** Koi structured result extract nahi hua.`;
  }
  const rows = items.map((it, idx) => {
    const cleanUrl = decodeSearchResultUrl(it.url);
    const safeTitle = it.title.replace(/\|/g, "-").replace(/[\r\n]+/g, " ").trim().slice(0, 68);
    const safeSnippet = it.snippet.replace(/\|/g, "-").replace(/\s+/g, " ").trim().slice(0, 120);
    return `${idx + 1}. **[${safeTitle}](${cleanUrl})**\n   ${safeSnippet || cleanUrl}`;
  });
  return [
    `🌐 **Browser Co-Pilot Results for "${query}":**`,
    "",
    ...rows,
  ].join("\n");
}

/**
 * Runs a visible on-screen browser search & comparison using Playwright Chromium,
 * with RAM Guard protection and automatic lightweight Defuddle fallback if RAM is critical.
 */
export async function runVisibleBrowserCopilot(
  query: string,
  opts?: { maxResults?: number; dryRun?: boolean; forceLightweight?: boolean }
): Promise<BrowserCopilotResult> {
  const started = Date.now();
  const maxResults = Math.min(8, Math.max(1, opts?.maxResults ?? 5));
  const cleanQuery = query.trim();

  if (opts?.dryRun) {
    const mockItems: BrowserCopilotItem[] = [
      { title: `Top Pick for ${cleanQuery}`, url: "https://duckduckgo.com", snippet: "Dry-run preview item 1" },
      { title: `Value Option for ${cleanQuery}`, url: "https://duckduckgo.com", snippet: "Dry-run preview item 2" },
    ];
    return {
      ok: true,
      query: cleanQuery,
      mode: "lightweight_fallback",
      items: mockItems,
      markdownTable: buildMarkdownTable(cleanQuery, mockItems),
      durationMs: Date.now() - started,
    };
  }

  const agentId = "browserCopilot";
  reportAgentSpawned({
    id: agentId,
    name: "Browser Co-Pilot",
    role: "Visible On-Screen Research",
    kind: "builtin",
    model: "playwright-chromium",
    task: cleanQuery,
  });

  const ram = getRamSnapshot();
  const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanQuery)}`;

  // RAM Guard: if RAM is critical (<1500MB free) or forced lightweight, use zero-browser fetch
  if (opts?.forceLightweight || ram.status === "critical") {
    try {
      const page = await fetchCleanWebPage(searchUrl, { maxChars: 6000 });
      const lines = (page.content || "")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 25)
        .slice(0, maxResults);
      const items: BrowserCopilotItem[] = lines.map((line, i) => ({
        title: `Result #${i + 1}`,
        url: searchUrl,
        snippet: line.slice(0, 140),
      }));
      const table = buildMarkdownTable(cleanQuery, items);
      reportAgentFinished({ id: agentId, ok: true, output: table, durationMs: Date.now() - started });
      return {
        ok: true,
        query: cleanQuery,
        mode: "lightweight_fallback",
        items,
        markdownTable: table,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      reportAgentFinished({ id: agentId, ok: false, error: msg, durationMs: Date.now() - started });
      return {
        ok: false,
        query: cleanQuery,
        mode: "lightweight_fallback",
        items: [],
        markdownTable: `❌ Browser Co-Pilot error: ${msg}`,
        durationMs: Date.now() - started,
        error: msg,
      };
    }
  }

  let browser: { close: () => Promise<void> } | null = null;
  try {
    const pw = await import("playwright");
    const launched = await pw.chromium.launch({
      headless: false, // Visible on-screen as requested by user!
      args: ["--disable-dev-shm-usage", "--no-first-run"],
    });
    browser = launched;
    const context = await launched.newContext({ viewport: { width: 1180, height: 760 } });
    const page = await context.newPage();
    await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 15000 });

    const rawItems = await page.evaluate((limit: number) => {
      const nodes = Array.from(document.querySelectorAll(".result"));
      return nodes.slice(0, limit).map((el) => {
        const a = el.querySelector("a.result__a") as HTMLAnchorElement | null;
        const snip = el.querySelector(".result__snippet");
        return {
          title: a?.textContent?.trim() || "Result",
          url: a?.href || "",
          snippet: snip?.textContent?.trim() || "",
        };
      });
    }, maxResults);

    const items: BrowserCopilotItem[] = rawItems.map((it) => ({
      ...it,
      url: decodeSearchResultUrl(it.url),
    }));

    const table = buildMarkdownTable(cleanQuery, items);
    reportAgentFinished({ id: agentId, ok: true, output: table, durationMs: Date.now() - started });
    return {
      ok: true,
      query: cleanQuery,
      mode: "visible_playwright",
      items,
      markdownTable: table,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    reportAgentFinished({ id: agentId, ok: false, error: msg, durationMs: Date.now() - started });
    return {
      ok: false,
      query: cleanQuery,
      mode: "visible_playwright",
      items: [],
      markdownTable: `❌ Visible Browser Co-Pilot error: ${msg}`,
      durationMs: Date.now() - started,
      error: msg,
    };
  } finally {
    // Always free Chromium RAM immediately!
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}
