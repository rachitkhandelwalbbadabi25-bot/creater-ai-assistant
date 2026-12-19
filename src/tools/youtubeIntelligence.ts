// ════════════════════════════════════════════════════════════════════════════════
// src/tools/youtubeIntelligence.ts — Zero-Binary YouTube Video & Transcript Extractor
// Extracts video ID, title, and captions from any YouTube URL directly via fetch
// (no yt-dlp required!) and pairs with Fabric skills for Hinglish summaries/quizzes.
// ════════════════════════════════════════════════════════════════════════════════

import { runFabricPattern } from "../skills/fabricPatterns.js";

export interface YouTubeTranscriptResult {
  videoId: string;
  url: string;
  title: string;
  language?: string;
  transcript: string;
  wordCount: number;
}

const YT_ID_PATTERNS = [
  /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/|youtube\.com\/embed\/)([a-zA-Z0-9_-]{11})/,
  /^([a-zA-Z0-9_-]{11})$/,
];

export function extractYouTubeVideoId(urlOrId: string): string | null {
  const trimmed = urlOrId.trim();
  for (const re of YT_ID_PATTERNS) {
    const m = trimmed.match(re);
    if (m?.[1]) return m[1];
  }
  return null;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseCaptionXml(xml: string): string {
  const matches = Array.from(xml.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g));
  return matches
    .map((m) => decodeHtmlEntities(m[1] ?? ""))
    .filter((s) => s.length > 0)
    .join(" ");
}

/**
 * Fetches title and captions from a YouTube video using pure HTTP fetch.
 */
export async function fetchYouTubeTranscript(
  urlOrId: string,
  fetchFn: typeof fetch = fetch
): Promise<YouTubeTranscriptResult> {
  const videoId = extractYouTubeVideoId(urlOrId);
  if (!videoId) {
    throw new Error(`Invalid YouTube URL or video ID: ${urlOrId}`);
  }

  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const pageRes = await fetchFn(url, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      "Accept-Language": "en-IN,en;q=0.9,hi;q=0.8",
    },
  });
  if (!pageRes.ok) {
    throw new Error(`Failed to fetch YouTube page: HTTP ${pageRes.status}`);
  }

  const html = await pageRes.text();
  const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
  const title = decodeHtmlEntities((titleMatch?.[1] ?? videoId).replace(/\s*-\s*YouTube\s*$/i, ""));

  // Extract captionTracks JSON array from ytInitialPlayerResponse
  const tracksMatch = html.match(/"captionTracks":(\[[\s\S]*?\])/);
  if (!tracksMatch?.[1]) {
    throw new Error("No captions/subtitles found for this YouTube video.");
  }

  const tracks = JSON.parse(tracksMatch[1]) as Array<{
    baseUrl?: string;
    languageCode?: string;
  }>;

  const preferred =
    tracks.find((t) => t.languageCode?.startsWith("en")) ??
    tracks.find((t) => t.languageCode?.startsWith("hi")) ??
    tracks[0];

  if (!preferred?.baseUrl) {
    throw new Error("Caption track URL missing for this YouTube video.");
  }

  const capRes = await fetchFn(preferred.baseUrl);
  if (!capRes.ok) {
    throw new Error(`Failed to fetch captions: HTTP ${capRes.status}`);
  }

  const xml = await capRes.text();
  const transcript = parseCaptionXml(xml);
  const wordCount = transcript ? transcript.split(/\s+/).filter(Boolean).length : 0;

  return {
    videoId,
    url,
    title,
    language: preferred.languageCode,
    transcript,
    wordCount,
  };
}

/**
 * End-to-end helper: fetch YouTube captions and summarize in Hinglish (or any Fabric skill).
 */
export async function summarizeYouTubeVideo(
  urlOrId: string,
  patternId: "summarize_hinglish" | "extract_wisdom" | "create_quiz" = "summarize_hinglish",
  options: {
    fetchFn?: typeof fetch;
    invokeLlm?: (systemPrompt: string, userInput: string) => Promise<string>;
  } = {}
): Promise<{ title: string; url: string; summary: string; wordCount: number }> {
  const data = await fetchYouTubeTranscript(urlOrId, options.fetchFn);
  const clipped = data.transcript.slice(0, 12_000);
  const promptInput = `Video Title: ${data.title}\n\nTranscript:\n${clipped}`;

  const res = await runFabricPattern(patternId, promptInput, {
    invokeLlm: options.invokeLlm,
  });
  if (!res.ok || !res.output) {
    throw new Error(res.error ?? "Failed to summarize YouTube video");
  }

  return {
    title: data.title,
    url: data.url,
    summary: res.output,
    wordCount: data.wordCount,
  };
}
