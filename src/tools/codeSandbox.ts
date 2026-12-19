// ════════════════════════════════════════════════════════════════════════════════
// src/tools/codeSandbox.ts — Zero-Docker QuickJS WebAssembly CodeAgent Sandbox
// Safely executes AI-generated JavaScript in an isolated WASM VM (<5ms overhead)
// with strict memory limits and CPU timeout interrupts (kills infinite loops).
// ════════════════════════════════════════════════════════════════════════════════

import { getQuickJS, type QuickJSWASMModule } from "quickjs-emscripten";
import { createLogger } from "@utils/logger.js";

const log = createLogger("tools/codeSandbox");

export interface SandboxRunOptions {
  /** Input data injected as global `INPUT` inside the sandbox */
  input?: unknown;
  /** Max execution time in ms before interrupt handler kills execution (default 3000ms) */
  timeoutMs?: number;
  /** Max sandbox memory in bytes (default 32 MB — safe on 16 GB laptops) */
  memoryLimitBytes?: number;
}

export interface SandboxRunResult {
  ok: boolean;
  value?: unknown;
  logs: string[];
  error?: string;
  durationMs: number;
}

let cachedQuickJS: Promise<QuickJSWASMModule> | null = null;

function loadQuickJS(): Promise<QuickJSWASMModule> {
  if (!cachedQuickJS) {
    cachedQuickJS = getQuickJS();
  }
  return cachedQuickJS;
}

/**
 * Execute JavaScript code inside an isolated QuickJS WebAssembly sandbox.
 * - Zero access to filesystem, network, process, or host environment
 * - Enforces memory limit (default 32 MB) and hard timeout (default 3s)
 * - Captures console.log() lines and returns the final evaluated expression
 */
export async function runInCodeSandbox(
  code: string,
  options: SandboxRunOptions = {}
): Promise<SandboxRunResult> {
  const start = performance.now();
  const timeoutMs = Math.max(50, Math.min(15_000, options.timeoutMs ?? 3000));
  const memoryLimitBytes = Math.max(
    4 * 1024 * 1024,
    Math.min(128 * 1024 * 1024, options.memoryLimitBytes ?? 32 * 1024 * 1024)
  );
  const logs: string[] = [];

  const QuickJS = await loadQuickJS();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(memoryLimitBytes);
  runtime.setMaxStackSize(1024 * 512); // 512 KB stack

  const deadline = Date.now() + timeoutMs;
  let timedOut = false;
  runtime.setInterruptHandler(() => {
    if (Date.now() > deadline) {
      timedOut = true;
      return true;
    }
    return false;
  });

  const vm = runtime.newContext();
  try {
    // Inject safe console.log capture
    const consoleHandle = vm.newObject();
    const logFn = vm.newFunction("log", (...args) => {
      const parts = args.map((arg) => {
        const dumped = vm.dump(arg);
        return typeof dumped === "string" ? dumped : JSON.stringify(dumped);
      });
      if (logs.length < 200) {
        logs.push(parts.join(" "));
      }
    });
    vm.setProp(consoleHandle, "log", logFn);
    vm.setProp(vm.global, "console", consoleHandle);
    logFn.dispose();
    consoleHandle.dispose();

    // Inject serialized INPUT global if provided
    if (options.input !== undefined) {
      const serialized = JSON.stringify(options.input);
      const injectRes = vm.evalCode(`globalThis.INPUT = ${serialized}; globalThis.input = globalThis.INPUT;`);
      if (injectRes.error) {
        const errDump = vm.dump(injectRes.error);
        injectRes.error.dispose();
        throw new Error(`Failed injecting INPUT: ${String(errDump)}`);
      }
      injectRes.value.dispose();
    }

    // Wrap code in IIFE so `return ...` statements work cleanly
    const wrapped = `(function() {\n${code}\n})()`;
    const evalResult = vm.evalCode(wrapped, "sandbox.js");

    if (evalResult.error) {
      const errObj = vm.dump(evalResult.error);
      evalResult.error.dispose();
      const errMsg = timedOut
        ? `Sandbox execution timed out after ${timeoutMs}ms`
        : typeof errObj === "object" && errObj !== null && "message" in errObj
          ? String((errObj as { message?: unknown }).message)
          : String(errObj);

      log.warn("Sandbox execution failed", { error: errMsg, timedOut });
      return {
        ok: false,
        logs,
        error: errMsg,
        durationMs: Math.round(performance.now() - start),
      };
    }

    const value = vm.dump(evalResult.value);
    evalResult.value.dispose();

    return {
      ok: true,
      value,
      logs,
      durationMs: Math.round(performance.now() - start),
    };
  } catch (err) {
    const errMsg = timedOut
      ? `Sandbox execution timed out after ${timeoutMs}ms`
      : err instanceof Error
        ? err.message
        : String(err);
    return {
      ok: false,
      logs,
      error: errMsg,
      durationMs: Math.round(performance.now() - start),
    };
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}
