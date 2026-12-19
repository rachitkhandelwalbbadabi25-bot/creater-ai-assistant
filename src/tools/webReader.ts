// ════════════════════════════════════════════════════════════════════════════════
// src/tools/webReader.ts — Clean LLM-Ready Web Content Extractor (Defuddle + Cheerio)
// Extracts clean article/documentation content without ads, navbars, or popups,
// saving ~80% prompt tokens on CPU local LLMs. Works both standalone (fetch) and
// on HTML captured from visible Playwright browser sessions.
// ════════════════════════════════════════════════════════════════════════════════

import * as cheerio from "cheerio";
import { createLogger } from "@utils/logger.js";

const log = createLogger("tools/webReader");

export interface CleanWebPage {
  url: string;
  title: string;
  author?: string;
  description?: string;
  content: string;
  wordCount: number;
  truncated: boolean;
  extractor: "defuddle" | "cheerio-fallback";
  durationMs: number;
}

export interface WebReadOptions {
  /** Max characters to return so 4K/8K local LLM context never overflows (default 12000) */
  maxChars?: number;
  /** HTTP timeout in ms (default 12000) */
  timeoutMs?: number;
}

function stripHtmlToCleanText(html: string): string {
  const $ = cheerio.load(html);
  $("script, style, noscript, svg, nav, footer, header, aside, iframe, form").remove();
  const main = $("article, main, [role='main']").first();
  const root = main.length > 0 ? main : $("body");
  return root
    .text()
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Extracts clean article/page text from raw HTML using Defuddle (when DOM/node
 * adapter succeeds) with an instant, zero-dependency Cheerio fallback.
 */
export async function extractCleanContentFromHtml(
  html: string,
  url = "https://example.local",
  options: WebReadOptions = {}
): Promise<CleanWebPage> {
  const start = performance.now();
  const maxChars = Math.max(500, options.maxChars ?? 12_000);

  let title = "";
  let author: string | undefined;
  let description: string | undefined;
  let content = "";
  let extractor: "defuddle" | "cheerio-fallback" = "cheerio-fallback";

  // 1. Try Defuddle node entrypoint (strips clutter & converts cleanly to Markdown)
  try {
    const defuddleMod = (await import("defuddle/node")) as {
      Defuddle?: (htmlInput: string, pageUrl?: string, opts?: Record<string, unknown>) => Promise<{
        title?: string;
        author?: string;
        description?: string;
        content?: string;
      }>;
    };
    if (typeof defuddleMod.Defuddle === "function") {
      const parsed = await defuddleMod.Defuddle(html, url, { markdown: true });
      if (parsed?.content && parsed.content.trim().length > 40) {
        title = parsed.title?.trim() ?? "";
        author = parsed.author?.trim() || undefined;
        description = parsed.description?.trim() || undefined;
        content = parsed.content.trim();
        extractor = "defuddle";
      }
    }
  } catch (err) {
    log.debug("Defuddle node parse fell back to Cheerio", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // 2. Fallback: clean Cheerio extraction
  if (!content) {
    const $ = cheerio.load(html);
    title = title || $("title").first().text().trim() || $("h1").first().text().trim();
    description =
      description ||
      $('meta[name="description"]').attr("content")?.trim() ||
      $('meta[property="og:description"]').attr("content")?.trim() ||
      undefined;
    content = stripHtmlToCleanText(html);
    extractor = "cheerio-fallback";
  }

  const truncated = content.length > maxChars;
  const finalContent = truncated ? `${content.slice(0, maxChars).trim()}\n\n...[truncated]` : content;
  const wordCount = finalContent ? finalContent.split(/\s+/).filter(Boolean).length : 0;

  return {
    url,
    title: title || url,
    author,
    description,
    content: finalContent,
    wordCount,
    truncated,
    extractor,
    durationMs: Math.round(performance.now() - start),
  };
}

/**
 * Fetches a URL directly (zero browser RAM!) and extracts clean LLM-ready content.
 */
export async function fetchCleanWebPage(
  url: string,
  options: WebReadOptions = {}
): Promise<CleanWebPage> {
  const timeoutMs = options.timeoutMs ?? 12_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${url}`);
    }
    const html = await res.text();
    return await extractCleanContentFromHtml(html, url, options);
  } finally {
    clearTimeout(timer);
  }
}
