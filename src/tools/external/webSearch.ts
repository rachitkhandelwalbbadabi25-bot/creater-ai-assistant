// ════════════════════════════════════════════════════════════════════════════════
// src/tools/external/webSearch.ts — Fast, resilient web search without CAPTCHA
// Combines DuckDuckGo HTML search and Wikipedia OpenSearch API so autonomous
// research agents reliably retrieve clean facts, snippets, and source URLs.
// ════════════════════════════════════════════════════════════════════════════════

import * as cheerio from "cheerio";
import { createLogger } from "@utils/logger.js";

const log = createLogger("tools/webSearch");

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  source: "duckduckgo" | "wikipedia";
}

export interface WebSearchResponse {
  success: boolean;
  query: string;
  results: WebSearchResultItem[];
  text: string;
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 12000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function isValidHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

async function searchDuckDuckGoHtml(query: string, maxResults: number): Promise<WebSearchResultItem[]> {
  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const res = await fetchWithTimeout(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    if (!res.ok) return [];
    const html = await res.text();
    if (!html || typeof html !== "string") return [];
    const $ = cheerio.load(html);
    const items: WebSearchResultItem[] = [];

    $(".result").each((_, el) => {
      if (items.length >= maxResults) return false;
      if ($(el).hasClass("result--ad")) return;
      const titleEl = $(el).find(".result__a").first();
      const snippetEl = $(el).find(".result__snippet").first();
      const title = decodeHtmlEntities(titleEl.text());
      const rawHref = (titleEl.attr("href") || "").trim();
      const snippet = decodeHtmlEntities(snippetEl.text());

      let cleanUrl = rawHref;
      try {
        if (rawHref.includes("uddg=")) {
          const parsed = new URL(rawHref.startsWith("//") ? `https:${rawHref}` : rawHref);
          cleanUrl = decodeURIComponent(parsed.searchParams.get("uddg") || "");
        } else if (rawHref.startsWith("//")) {
          cleanUrl = `https:${rawHref}`;
        }
      } catch {
        cleanUrl = "";
      }

      if (title && isValidHttpUrl(cleanUrl)) {
        items.push({ title, url: cleanUrl, snippet, source: "duckduckgo" });
      }
    });

    return items;
  } catch (err) {
    log.warn("DuckDuckGo HTML search failed", { error: err instanceof Error ? err.message : String(err) });
    return [];
  }
}

async function searchWikipedia(query: string, maxResults: number): Promise<WebSearchResultItem[]> {
  try {
    const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
      query
    )}&srlimit=${Math.min(maxResults, 4)}&utf8=&format=json`;
    const res = await fetchWithTimeout(url, {
      headers: {
        "User-Agent": "CreaterAI/1.0 (Autonomous Research Agent)",
        Accept: "application/json",
      },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      query?: { search?: Array<{ title?: string; snippet?: string; pageid?: number }> };
    };
    const rows = Array.isArray(data?.query?.search) ? data.query.search : [];
    const items: WebSearchResultItem[] = [];
    for (const row of rows) {
      if (!row || typeof row.title !== "string" || !row.title.trim()) continue;
      const title = decodeHtmlEntities(row.title);
      const wikiUrl = `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/\s+/g, "_"))}`;
      if (!isValidHttpUrl(wikiUrl)) continue;
      items.push({
        title,
        url: wikiUrl,
        snippet: typeof row.snippet === "string" ? decodeHtmlEntities(row.snippet) : "",
        source: "wikipedia" as const,
      });
    }
    return items;
  } catch (err) {
    log.warn("Wikipedia search failed", { error: err instanceof Error ? err.message : String(err) });
    return [];
  }
}

/**
 * Executes a resilient multi-source web search (DuckDuckGo + Wikipedia in parallel)
 * and returns both structured results and clean plain-text context for summarization.
 */
export async function performWebSearch(query: string, maxResults = 6): Promise<WebSearchResponse> {
  const cleanQuery = query.trim();
  if (!cleanQuery) {
    return { success: false, query: cleanQuery, results: [], text: "" };
  }

  const [ddgResults, wikiResults] = await Promise.all([
    searchDuckDuckGoHtml(cleanQuery, maxResults),
    searchWikipedia(cleanQuery, 3),
  ]);

  const seenUrls = new Set<string>();
  const combined: WebSearchResultItem[] = [];
  for (const item of [...ddgResults, ...wikiResults]) {
    const key = item.url.toLowerCase();
    if (seenUrls.has(key)) continue;
    seenUrls.add(key);
    combined.push(item);
    if (combined.length >= maxResults) break;
  }

  const text = combined
    .map((r, i) => `${i + 1}. ${r.title}\n   URL: ${r.url}\n   Summary: ${r.snippet}`)
    .join("\n\n");

  log.info("Web search completed", { query: cleanQuery, resultCount: combined.length });
  return {
    success: combined.length > 0,
    query: cleanQuery,
    results: combined,
    text,
  };
}
