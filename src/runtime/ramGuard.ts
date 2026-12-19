// ════════════════════════════════════════════════════════════════════════════════
// src/runtime/ramGuard.ts — 16 GB RAM Protection & Dynamic Concurrency Guard
// Prevents OOM freezes on CPU-only laptops by monitoring free system memory
// before allowing parallel LLM inference or spawning heavy worker sub-agents.
// ════════════════════════════════════════════════════════════════════════════════

import * as os from "os";
import { env } from "@config/index.js";
import { createLogger } from "@utils/logger.js";

const log = createLogger("runtime/ramGuard");

export type RamHealthStatus = "healthy" | "tight" | "critical";

export interface RamSnapshot {
  totalMb: number;
  freeMb: number;
  usedMb: number;
  usedPercent: number;
  minFreeRamMb: number;
  status: RamHealthStatus;
}

export interface WorkerSpawnDecision {
  allowed: boolean;
  freeMb: number;
  requiredMb: number;
  status: RamHealthStatus;
  reason?: string;
}

const BYTES_PER_MB = 1024 * 1024;

/**
 * Instant, zero-overhead RAM snapshot using Node/Bun os.freemem() & os.totalmem().
 */
export function getRamSnapshot(): RamSnapshot {
  const totalMb = Math.round(os.totalmem() / BYTES_PER_MB);
  const freeMb = Math.round(os.freemem() / BYTES_PER_MB);
  const usedMb = Math.max(0, totalMb - freeMb);
  const usedPercent = totalMb > 0 ? Math.round((usedMb / totalMb) * 100) : 0;
  const minFreeRamMb = env.MIN_FREE_RAM_MB ?? 2048;

  let status: RamHealthStatus = "healthy";
  if (freeMb < Math.max(1024, Math.floor(minFreeRamMb * 0.5))) {
    status = "critical";
  } else if (freeMb < minFreeRamMb) {
    status = "tight";
  }

  return {
    totalMb,
    freeMb,
    usedMb,
    usedPercent,
    minFreeRamMb,
    status,
  };
}

/**
 * Dynamically calculates safe Ollama parallel concurrency based on live free RAM.
 * - Healthy RAM (>= MIN_FREE_RAM_MB): allows configured OLLAMA_NUM_PARALLEL (default 2)
 * - Tight/Critical RAM (< MIN_FREE_RAM_MB): throttles down to 1 to prevent OOM/swap freeze
 */
export function getAllowedOllamaConcurrency(
  configuredParallel: number = env.OLLAMA_NUM_PARALLEL ?? 1
): number {
  const envCap = Math.max(1, Math.min(4, Math.floor(env.OLLAMA_NUM_PARALLEL ?? 1) || 1));
  const requested = Math.max(1, Math.min(4, Math.floor(configuredParallel) || 1));
  const maxSafe = Math.min(envCap, requested);
  if (maxSafe === 1) return 1;

  const snap = getRamSnapshot();
  if (snap.status !== "healthy") {
    log.warn("RAM Guard throttling parallel Ollama concurrency to 1", {
      freeMb: snap.freeMb,
      minFreeRamMb: snap.minFreeRamMb,
      status: snap.status,
      requestedParallel: maxSafe,
    });
    return 1;
  }

  return maxSafe;
}

/**
 * Checks whether there is enough free RAM headroom to spawn an additional parallel worker.
 */
export function canSpawnParallelWorker(requiredMb = 512): WorkerSpawnDecision {
  const snap = getRamSnapshot();
  const minRequiredFree = Math.max(snap.minFreeRamMb, requiredMb + 1024);

  if (snap.freeMb < minRequiredFree) {
    return {
      allowed: false,
      freeMb: snap.freeMb,
      requiredMb: minRequiredFree,
      status: snap.status,
      reason: `Free RAM (${snap.freeMb} MB) is below safe threshold (${minRequiredFree} MB). Queuing task instead of spawning parallel worker.`,
    };
  }

  return {
    allowed: true,
    freeMb: snap.freeMb,
    requiredMb: minRequiredFree,
    status: snap.status,
  };
}

/**
 * Briefly waits for RAM headroom if memory is momentarily spiking.
 * Returns true if headroom became available, false if timed out (caller should run sequentially).
 */
export async function waitForMemoryHeadroom(
  requiredMb = 512,
  timeoutMs = 5000,
  pollIntervalMs = 250
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (canSpawnParallelWorker(requiredMb).allowed) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  return canSpawnParallelWorker(requiredMb).allowed;
}
