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
  source: "duckduckgo" | "wikipedia" | "github" | "docs";
  excerpt?: string;
  httpStatus?: number;
}

export interface WebSearchResponse {
  success: boolean;
  query: string;
  results: WebSearchResultItem[];
  text: string;
}

const DEFAULT_USER_AGENT = "CreaterAI/1.0 (Autonomous Research Agent)";
const DOCS_OR_REPO_QUERY_RE =
  /\b(docs?|documentation|github|repo|repository|open[- ]?source|framework|agent|sdk|api|cli|library|package|workflow|automation|tool|plugin|engine|runtime)\b/i;

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 8000): Promise<Response> {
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

function normalizeHttpsUrl(rawUrl: string): string | null {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (!parsed.hostname.includes(".")) return null;
    return parsed.toString();
  } catch {
    return null;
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

function buildGitHubSearchQuery(rawQuery: string): string {
  const cleaned = rawQuery
    .replace(/\b(official|documentation|docs|compare|comparison|versus|vs|architecture|how it works|overview|guide)\b/gi, " ")
    .replace(/[^\w\s./-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || rawQuery.trim()).slice(0, 100);
}

async function searchDuckDuckGoHtml(query: string, maxResults: number): Promise<WebSearchResultItem[]> {
  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "en-US,en;q=0.9",
        },
      },
      6000
    );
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
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          "User-Agent": DEFAULT_USER_AGENT,
          Accept: "application/json",
        },
      },
      5000
    );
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

async function searchGitHubRepositories(query: string, perPage = 3): Promise<WebSearchResultItem[]> {
  try {
    const ghQuery = buildGitHubSearchQuery(query);
    if (!ghQuery) return [];
    const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(ghQuery)}&per_page=${Math.min(
      Math.max(1, perPage),
      3
    )}`;
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          "User-Agent": DEFAULT_USER_AGENT,
          Accept: "application/vnd.github+json",
        },
      },
      5000
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      items?: Array<{
        full_name?: string;
        html_url?: string;
        description?: string | null;
        homepage?: string | null;
        stargazers_count?: number;
        topics?: string[];
      }>;
    };
    const repos = Array.isArray(data?.items) ? data.items : [];
    const results: WebSearchResultItem[] = [];

    for (const repo of repos) {
      if (!repo?.html_url || !isValidHttpUrl(repo.html_url)) continue;
      const title = repo.full_name || repo.html_url;
      const desc = (repo.description || "").trim();
      const stars = typeof repo.stargazers_count === "number" ? ` (★ ${repo.stargazers_count})` : "";
      const snippet = desc ? `${desc}${stars}` : `GitHub repository ${title}${stars}`;

      results.push({
        title,
        url: repo.html_url,
        snippet,
        source: "github",
      });

      if (repo.homepage) {
        const homepageUrl = normalizeHttpsUrl(repo.homepage);
        if (homepageUrl && homepageUrl.toLowerCase() !== repo.html_url.toLowerCase()) {
          results.push({
            title: `${title} — Official Documentation / Homepage`,
            url: homepageUrl,
            snippet: desc || `Official homepage/documentation for ${title}`,
            source: "docs",
          });
        }
      }
    }

    return results;
  } catch (err) {
    log.warn("GitHub repository search failed", { error: err instanceof Error ? err.message : String(err) });
    return [];
  }
}

async function fetchCleanPageExcerpt(
  url: string,
  timeoutMs = 5000
): Promise<{ ok: boolean; status: number; excerpt: string }> {
  try {
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          "User-Agent": DEFAULT_USER_AGENT,
          Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
          "Accept-Language": "en-US,en;q=0.9",
        },
        redirect: "follow",
      },
      timeoutMs
    );

    if (res.status !== 200) {
      return { ok: false, status: res.status, excerpt: "" };
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    if (contentType && !contentType.includes("text/html") && !contentType.includes("text/plain") && !contentType.includes("xhtml")) {
      return { ok: false, status: res.status, excerpt: "" };
    }

    const rawBody = await res.text();
    if (!rawBody || typeof rawBody !== "string") {
      return { ok: true, status: res.status, excerpt: "" };
    }

    if (contentType.includes("text/plain")) {
      return {
        ok: true,
        status: res.status,
        excerpt: rawBody.replace(/\s+/g, " ").trim().slice(0, 1000),
      };
    }

    const $ = cheerio.load(rawBody);
    $("script, style, noscript, svg, nav, footer, aside, iframe").remove();

    const mainText =
      $("main").first().text() ||
      $("article").first().text() ||
      $('[role="main"]').first().text() ||
      $("body").text();

    const clean = mainText.replace(/\s+/g, " ").trim().slice(0, 1000);
    return { ok: true, status: res.status, excerpt: clean };
  } catch {
    return { ok: false, status: 0, excerpt: "" };
  }
}

function authorityRank(item: WebSearchResultItem): number {
  const lowerUrl = item.url.toLowerCase();
  if (item.source === "docs" || lowerUrl.includes("docs.") || lowerUrl.includes("/docs") || lowerUrl.includes("gitbook.io")) {
    return 0;
  }
  if (item.source === "github" || lowerUrl.includes("github.com/")) {
    return 1;
  }
  if (item.source === "duckduckgo") {
    return 2;
  }
  return 3;
}

const ENTITY_CLAUSE_NOISE_RE =
  /\b(?:how|what|why|when|where|which|their|they|work|works|handle|handles|coordinate|recover|verify|save|create|build|write|report|summary|comparison|compare|versus|multi-step|tasks|errors|results|sources|links|official|documentation|docs|pages|tabs)\b/i;

/**
 * Detects multi-entity documentation/comparison queries (e.g., "official documentation for X, Y, and Z"
 * or "compare A, B, C, and D") and splits them into up to 4 focused sub-queries so GitHub Search API
 * and web search do not AND unrelated entity names together into 0 results.
 */
export function extractMultiEntitySubQueries(rawQuery: string): string[] {
  const trimmed = rawQuery.trim();
  if (!trimmed) return [];

  const hasListDelimiter =
    trimmed.includes(",") ||
    /\b(?:vs\.?|versus)\b/i.test(trimmed) ||
    (/\b(?:compare|comparison|between|documentation\s+for|docs\s+for|official\s+docs?\s+(?:for|of))\b/i.test(trimmed) &&
      /\band\b/i.test(trimmed));
  if (!hasListDelimiter) return [];

  // Isolate the entity-bearing span when framed by "for/of/between/comparing ... (on/about/in/how...)"
  let span = trimmed;
  const framedMatch = trimmed.match(
    /(?:documentation\s+(?:for|of)|docs?\s+(?:for|of)|compar(?:e|ing|ison\s+of)|between|research|overview\s+of|guide\s+(?:for|to))\s+(.+?)(?:\s+(?:on\s+how|about\s+how|how\s+they|architecture|workflow|patterns?|features?|tools?|and\s+save|and\s+write|in\s+separate|using\s+at\s+least|[.;!?])|$)/i
  );
  if (framedMatch?.[1]) {
    span = framedMatch[1].trim();
  } else {
    span = span
      .replace(/^(?:official\s+)?(?:documentation|docs)\s+(?:for|of)\s+/i, "")
      .replace(/^(?:compare|comparing|research|find|search)\s+/i, "")
      .replace(/\s+(?:official\s+)?(?:docs?|documentation|architecture|comparison|overview|guide)$/i, "")
      .trim();
  }

  const rawParts = span
    .split(/\s*,\s*(?:and\s+)?|\s+(?:and|vs\.?|versus)\s+/i)
    .map((p) =>
      p
        .replace(/^["'`(]+|["'`.)]+$/g, "")
        .replace(/^(?:the|both)\s+/i, "")
        .replace(/\s+(?:official\s+)?(?:docs?|documentation)$/i, "")
        .trim()
    )
    .filter(Boolean);

  const entities: string[] = [];
  const seen = new Set<string>();
  for (const part of rawParts) {
    const words = part.split(/\s+/).filter(Boolean);
    if (words.length < 1 || words.length > 4) continue;
    if (part.length < 2 || part.length > 40) continue;
    if (words.every((w) => ENTITY_CLAUSE_NOISE_RE.test(w))) continue;
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    entities.push(part);
  }

  if (entities.length < 2 || entities.length > 5) {
    return [];
  }

  const wantsDocsSuffix = /\b(?:docs?|documentation)\b/i.test(trimmed);
  return entities.slice(0, 4).map((entity) => (wantsDocsSuffix ? `${entity} official documentation` : entity));
}

async function collectSearchCandidates(cleanQuery: string, maxResults: number): Promise<WebSearchResultItem[]> {
  const queryWantsAuthoritativeDocs = DOCS_OR_REPO_QUERY_RE.test(cleanQuery);

  const [ddgResults, wikiResults, initialGithubResults] = await Promise.all([
    searchDuckDuckGoHtml(cleanQuery, maxResults),
    searchWikipedia(cleanQuery, 3),
    queryWantsAuthoritativeDocs ? searchGitHubRepositories(cleanQuery, 3) : Promise.resolve([]),
  ]);

  const ddgAvgSnippetLen =
    ddgResults.length > 0
      ? ddgResults.reduce((acc, r) => acc + (r.snippet?.length || 0), 0) / ddgResults.length
      : 0;
  const ddgIsSparse = ddgResults.length < 3 || ddgAvgSnippetLen < 60;

  let githubResults = initialGithubResults;
  if (!queryWantsAuthoritativeDocs && ddgIsSparse) {
    githubResults = await searchGitHubRepositories(cleanQuery, 3);
  }

  const seenUrls = new Set<string>();
  const mergedPool: WebSearchResultItem[] = [];
  for (const item of [...githubResults, ...ddgResults, ...wikiResults]) {
    const key = item.url.replace(/\/+$/, "").toLowerCase();
    if (seenUrls.has(key)) continue;
    seenUrls.add(key);
    mergedPool.push(item);
  }

  mergedPool.sort((a, b) => authorityRank(a) - authorityRank(b));
  return mergedPool.slice(0, Math.max(1, maxResults));
}

/**
 * Executes a resilient multi-source web search (DuckDuckGo + Wikipedia + GitHub Search API
 * for official docs/repositories) and fetches clean text excerpts from top authoritative HTTP-200 URLs.
 * Automatically splits multi-entity documentation/comparison queries into bounded parallel sub-queries.
 */
export async function performWebSearch(query: string, maxResults = 6): Promise<WebSearchResponse> {
  const cleanQuery = query.trim();
  if (!cleanQuery) {
    return { success: false, query: cleanQuery, results: [], text: "" };
  }

  const subQueries = extractMultiEntitySubQueries(cleanQuery);
  let combined: WebSearchResultItem[] = [];

  if (subQueries.length >= 2) {
    const perSubLimit = Math.max(3, Math.ceil(maxResults / subQueries.length) + 1);
    const subResultLists = await Promise.all(
      subQueries.map((sq) => collectSearchCandidates(sq, perSubLimit))
    );

    // Round-robin merge so every entity gets authoritative URLs in the merged output
    const seenUrls = new Set<string>();
    const targetLimit = Math.max(maxResults, subQueries.length * 2);
    const maxLen = Math.max(...subResultLists.map((l) => l.length), 0);
    for (let i = 0; i < maxLen && combined.length < targetLimit; i++) {
      for (const list of subResultLists) {
        const item = list[i];
        if (!item) continue;
        const key = item.url.replace(/\/+$/, "").toLowerCase();
        if (seenUrls.has(key)) continue;
        seenUrls.add(key);
        combined.push(item);
        if (combined.length >= targetLimit) break;
      }
    }
  } else {
    combined = await collectSearchCandidates(cleanQuery, maxResults);
  }

  // Fetch clean text excerpts from top authoritative https:// URLs (bounded 5s per URL)
  const maxExcerptFetches = subQueries.length >= 2 ? Math.min(6, subQueries.length * 2) : 4;
  const fetchCandidates = combined
    .filter((item) => item.url.startsWith("https://"))
    .slice(0, maxExcerptFetches);

  if (fetchCandidates.length > 0) {
    const fetched = await Promise.all(
      fetchCandidates.map(async (item) => ({
        item,
        page: await fetchCleanPageExcerpt(item.url, 5000),
      }))
    );

    for (const { item, page } of fetched) {
      if (page.ok && page.status === 200) {
        item.httpStatus = page.status;
        if (page.excerpt) {
          item.excerpt = page.excerpt;
          if (!item.snippet || item.snippet.length < 40) {
            item.snippet = page.excerpt.slice(0, 280);
          }
        }
      }
    }
  }

  const text = combined
    .map((r, i) => {
      const parts = [
        `${i + 1}. ${r.title}`,
        `   URL: ${r.url}`,
        `   Summary: ${r.snippet || "(no summary)"}`,
      ];
      if (r.excerpt) {
        parts.push(`   Excerpt: ${r.excerpt.slice(0, 600)}`);
      }
      return parts.join("\n");
    })
    .join("\n\n");

  log.info("Web search completed", {
    query: cleanQuery,
    subQueries: subQueries.length > 0 ? subQueries : undefined,
    resultCount: combined.length,
  });
  return {
    success: combined.length > 0,
    query: cleanQuery,
    results: combined,
    text,
  };
}
