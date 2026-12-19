// ════════════════════════════════════════════════════════════════════════════════
// src/llm/semanticCache.ts — Fast Local Semantic & Exact LLM Cache (GPTCache-style)
// Serves repeated or near-identical prompts in <1 ms on CPU without hitting Ollama.
// Automatically skips volatile/time-sensitive or action-mutating queries.
// ════════════════════════════════════════════════════════════════════════════════

import { env } from "@config/index.js";

export interface SemanticCacheEntry {
  key: string;
  normalizedPrompt: string;
  tokens: Set<string>;
  model: string;
  response: string;
  expiresAt: number;
  hits: number;
  lastAccessSeq: number;
}

export interface SemanticCacheStats {
  enabled: boolean;
  size: number;
  maxSize: number;
  hits: number;
  semanticHits: number;
  misses: number;
  hitRatio: number;
}

// Queries containing time-sensitive or mutating signals should never be cached
const VOLATILE_PATTERNS =
  /\b(time|date|today|now|abhi|aaj|current|latest|weather|mausam|news|price|battery|ram|cpu|delete|remove|kill|run|execute|open|khol|band|send|bhej|commit|push|click|type)\b/i;

function normalizeText(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(normalized: string): Set<string> {
  const parts = normalized.split(" ").filter((t) => t.length >= 2);
  return new Set(parts);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const token of smaller) {
    if (larger.has(token)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export class LocalSemanticCache {
  private entries = new Map<string, SemanticCacheEntry>();
  private accessSeq = 0;
  private hits = 0;
  private semanticHits = 0;
  private misses = 0;

  constructor(
    private readonly maxSize = 500,
    private readonly defaultTtlMs = 10 * 60 * 1000, // 10 minutes
    private readonly similarityThreshold = 0.88
  ) {}

  public isCacheable(prompt: string): boolean {
    if (!env.ENABLE_SEMANTIC_CACHE) return false;
    const trimmed = prompt.trim();
    if (trimmed.length < 4 || trimmed.length > 2000) return false;
    if (VOLATILE_PATTERNS.test(trimmed)) return false;
    return true;
  }

  public get(model: string, prompt: string, namespace = "chat"): string | null {
    if (!this.isCacheable(prompt)) {
      this.misses++;
      return null;
    }

    const now = Date.now();
    const normalized = normalizeText(prompt);
    const exactKey = `${namespace}::${model}::${normalized}`;

    // 1. O(1) exact normalized match
    const exact = this.entries.get(exactKey);
    if (exact) {
      if (now <= exact.expiresAt) {
        exact.hits++;
        exact.lastAccessSeq = ++this.accessSeq;
        this.hits++;
        return exact.response;
      }
      this.entries.delete(exactKey);
    }

    // 2. Fast token-Jaccard semantic match (<1 ms on CPU)
    const queryTokens = tokenize(normalized);
    if (queryTokens.size >= 3) {
      const prefix = `${namespace}::${model}::`;
      let bestEntry: SemanticCacheEntry | null = null;
      let bestScore = this.similarityThreshold;

      for (const [k, entry] of this.entries.entries()) {
        if (!k.startsWith(prefix)) continue;
        if (now > entry.expiresAt) {
          this.entries.delete(k);
          continue;
        }
        const score = jaccardSimilarity(queryTokens, entry.tokens);
        if (score >= bestScore) {
          bestScore = score;
          bestEntry = entry;
        }
      }

      if (bestEntry) {
        bestEntry.hits++;
        bestEntry.lastAccessSeq = ++this.accessSeq;
        this.hits++;
        this.semanticHits++;
        return bestEntry.response;
      }
    }

    this.misses++;
    return null;
  }

  public set(
    model: string,
    prompt: string,
    response: string,
    namespace = "chat",
    ttlMs = this.defaultTtlMs
  ): void {
    if (!this.isCacheable(prompt) || !response.trim()) return;

    const normalized = normalizeText(prompt);
    const key = `${namespace}::${model}::${normalized}`;

    if (this.entries.size >= this.maxSize && !this.entries.has(key)) {
      let oldestKey: string | null = null;
      let oldestSeq = Infinity;
      for (const [k, entry] of this.entries.entries()) {
        if (entry.lastAccessSeq < oldestSeq) {
          oldestSeq = entry.lastAccessSeq;
          oldestKey = k;
        }
      }
      if (oldestKey) {
        this.entries.delete(oldestKey);
      }
    }

    this.entries.set(key, {
      key,
      normalizedPrompt: normalized,
      tokens: tokenize(normalized),
      model,
      response,
      expiresAt: Date.now() + ttlMs,
      hits: 0,
      lastAccessSeq: ++this.accessSeq,
    });
  }

  public clear(): void {
    this.entries.clear();
    this.hits = 0;
    this.semanticHits = 0;
    this.misses = 0;
  }

  public getStats(): SemanticCacheStats {
    const total = this.hits + this.misses;
    return {
      enabled: Boolean(env.ENABLE_SEMANTIC_CACHE),
      size: this.entries.size,
      maxSize: this.maxSize,
      hits: this.hits,
      semanticHits: this.semanticHits,
      misses: this.misses,
      hitRatio: total === 0 ? 0 : this.hits / total,
    };
  }
}

export const llmSemanticCache = new LocalSemanticCache();
