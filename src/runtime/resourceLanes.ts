// ════════════════════════════════════════════════════════════════════════════════
// src/runtime/resourceLanes.ts — 4-Lane Local Concurrency & Lease Manager
// Prevents race conditions during parallel local execution:
//   1. Native / IO Lane      — Bounded parallel semaphore (default 6 concurrent)
//   2. BrowserLanes          — Per-tab FIFO mutex (one operation per tab at a time)
//   3. DesktopLease          — Exclusive Windows GUI + Clipboard mutex
//   4. OllamaPriorityQueue   — 3-level priority lock (P0 Interactive > P1 Active > P2 Background)
// ════════════════════════════════════════════════════════════════════════════════

import { createLogger } from "@utils/logger.js";
import { getAllowedOllamaConcurrency, getRamSnapshot } from "./ramGuard.js";

const log = createLogger("runtime/resourceLanes");

export type OllamaPriority = "interactive" | "active" | "background";

const PRIORITY_RANK: Record<OllamaPriority, number> = {
  interactive: 0,
  active: 1,
  background: 2,
};

interface PriorityWaiter {
  priority: number;
  seq: number;
  label: string;
  grant: () => void;
  reject: (err: Error) => void;
}

function createQueueAbortError(label: string): Error {
  const err = new Error(`Ollama queued request aborted: ${label}`);
  err.name = "AbortError";
  return err;
}

/**
 * 3-Level RAM-Aware Priority Semaphore for Local Ollama inference.
 * Allows up to `OLLAMA_NUM_PARALLEL` (default 2) concurrent requests when free RAM
 * is healthy, and automatically throttles down to 1 under memory pressure to prevent
 * CPU thrashing or OOM freezes on 16 GB laptops.
 * Interactive user chat (P0) always jumps ahead of background routines (P2).
 */
export class OllamaPriorityQueue {
  private activeCount = 0;
  private activeLabels = new Set<string>();
  private seq = 0;
  private waiters: PriorityWaiter[] = [];

  constructor(private readonly maxParallelMode: number | "auto" = 1) {}

  private getEffectiveLimit(): number {
    if (this.maxParallelMode === "auto") {
      return getAllowedOllamaConcurrency();
    }
    return Math.max(1, this.maxParallelMode);
  }

  public getStats(): {
    busy: boolean;
    activeLabel: string | null;
    activeLabels: string[];
    activeCount: number;
    maxConcurrency: number;
    queued: number;
    freeRamMb: number;
  } {
    const labels = Array.from(this.activeLabels);
    const maxConcurrency = this.getEffectiveLimit();
    return {
      busy: this.activeCount >= maxConcurrency,
      activeLabel: labels[0] ?? null,
      activeLabels: labels,
      activeCount: this.activeCount,
      maxConcurrency,
      queued: this.waiters.length,
      freeRamMb: getRamSnapshot().freeMb,
    };
  }

  private pumpWaiters(): void {
    const limit = this.getEffectiveLimit();
    while (this.activeCount < limit && this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (!next) break;
      this.activeCount++;
      this.activeLabels.add(next.label);
      next.grant();
    }
  }

  public async run<T>(
    priority: OllamaPriority,
    label: string,
    fn: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<{ value: T; queueWaitMs: number }> {
    if (signal?.aborted) {
      throw createQueueAbortError(label);
    }

    const queuedAt = Date.now();
    const limit = this.getEffectiveLimit();

    if (this.activeCount >= limit) {
      await new Promise<void>((resolve, reject) => {
        const waiter: PriorityWaiter = {
          priority: PRIORITY_RANK[priority] ?? 1,
          seq: ++this.seq,
          label,
          grant: () => {
            if (signal) signal.removeEventListener("abort", onAbort);
            resolve();
          },
          reject: (err: Error) => {
            if (signal) signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        };

        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) {
            this.waiters.splice(idx, 1);
          }
          reject(createQueueAbortError(label));
        };

        if (signal) {
          signal.addEventListener("abort", onAbort, { once: true });
        }

        this.waiters.push(waiter);
        // Sort by priority asc, then FIFO seq asc
        this.waiters.sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.seq - b.seq));
      });
    } else {
      this.activeCount++;
      this.activeLabels.add(label);
    }

    const queueWaitMs = Date.now() - queuedAt;

    try {
      if (signal?.aborted) {
        throw createQueueAbortError(label);
      }
      const value = await fn();
      return { value, queueWaitMs };
    } finally {
      this.activeCount = Math.max(0, this.activeCount - 1);
      this.activeLabels.delete(label);
      this.pumpWaiters();
    }
  }
}

/**
 * Per-tab / per-session FIFO mutex lock (inspired by OpenMausBot BrowserLanes).
 * Multiple distinct browser tabs execute in true parallel, while operations on
 * the SAME tab are strictly serialized so screenshots, clicks, and reads never race.
 */
export class BrowserLanes {
  private lanes = new Map<string, Promise<void>>();

  public held(sessionId: string): boolean {
    return this.lanes.has(sessionId);
  }

  public activeSessions(): string[] {
    return Array.from(this.lanes.keys());
  }

  /**
   * Executes `fn` exclusively for `sessionId`.
   * If `waitMs` is specified and the lock isn't acquired in time, returns `null` without running `fn`.
   */
  public async run<T>(sessionId: string, fn: () => Promise<T>, waitMs?: number): Promise<T | null> {
    const previous = this.lanes.get(sessionId);
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous ? previous.then(() => mine) : mine;
    this.lanes.set(sessionId, tail);

    const leave = () => {
      if (this.lanes.get(sessionId) === tail) {
        this.lanes.delete(sessionId);
      }
    };

    if (previous) {
      if (waitMs !== undefined && waitMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const ready = await Promise.race([
          previous.then(() => true as const),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), waitMs);
            if (typeof timer === "object" && "unref" in timer) {
              (timer as NodeJS.Timeout).unref();
            }
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (!ready) {
          release();
          void tail.then(leave);
          return null;
        }
      } else {
        await previous;
      }
    }

    try {
      return await fn();
    } finally {
      release();
      leave();
    }
  }
}

export interface DesktopLeaseOptions {
  /** Optional wait timeout in ms before failing lock acquisition */
  waitMs?: number;
  /** Optional clipboard read/write hooks to preserve user clipboard around paste actions */
  clipboard?: {
    read: () => Promise<string | undefined>;
    write: (text: string) => Promise<void>;
  };
}

/**
 * Exclusive lease for Windows Desktop GUI (single mouse, single keyboard focus, single clipboard).
 * Prevents concurrent CUA tasks from fighting over active windows or overwriting clipboard contents.
 */
export class DesktopLease {
  private tail: Promise<void> = Promise.resolve();
  private currentOwner: string | null = null;
  private depth = 0;

  public getOwner(): string | null {
    return this.currentOwner;
  }

  public isHeld(): boolean {
    return this.depth > 0;
  }

  public async withLease<T>(
    owner: string,
    fn: () => Promise<T>,
    options?: DesktopLeaseOptions
  ): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tail = previous.then(() => next);

    if (options?.waitMs && options.waitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const acquired = await Promise.race([
        previous.then(() => true as const),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), options.waitMs);
          if (typeof timer === "object" && "unref" in timer) {
            (timer as NodeJS.Timeout).unref();
          }
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!acquired) {
        release();
        throw new Error(
          `DesktopLease timeout after ${options.waitMs}ms waiting for owner '${this.currentOwner ?? "unknown"}'`
        );
      }
    } else {
      await previous;
    }

    this.depth++;
    this.currentOwner = owner;

    let savedClipboard: string | undefined;
    if (options?.clipboard) {
      try {
        savedClipboard = await options.clipboard.read();
      } catch {
        // Non-fatal: clipboard may hold non-text content
      }
    }

    try {
      return await fn();
    } finally {
      if (options?.clipboard && savedClipboard !== undefined) {
        try {
          await options.clipboard.write(savedClipboard);
        } catch (err) {
          log.warn("Failed to restore clipboard after DesktopLease", {
            owner,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      this.depth = Math.max(0, this.depth - 1);
      if (this.depth === 0) {
        this.currentOwner = null;
      }
      release();
    }
  }
}

/**
 * Bounded semaphore for Native / IO / FS / Git / HTTP parallel tasks.
 */
export class BoundedSemaphore {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number = 6) {}

  public getStats(): { active: number; queued: number; maxConcurrency: number } {
    return {
      active: this.active,
      queued: this.queue.length,
      maxConcurrency: this.maxConcurrency,
    };
  }

  public async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrency) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active = Math.max(0, this.active - 1);
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

/** Authoritative singleton 4-Lane Resource Scheduler for local execution */
export const resourceLanes = {
  ollama: new OllamaPriorityQueue("auto"),
  browser: new BrowserLanes(),
  desktop: new DesktopLease(),
  nativeIo: new BoundedSemaphore(6),
};
