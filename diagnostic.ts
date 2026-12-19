// ════════════════════════════════════════════════════════════════════════════════
// diagnostic.ts — Full System Health Check for Creater AI (Phases 1–10)
// ════════════════════════════════════════════════════════════════════════════════

import { spawnSync } from "child_process";
import { env } from "./src/config/index.js";
import { checkOllamaHealth } from "./src/llm/ollama.js";
import { db, initDatabase } from "./src/memory/db.js";
import { initVectorStore, getVectorBackendInfo } from "./src/memory/vector.js";
import { getRamSnapshot } from "./src/runtime/ramGuard.js";
import { runInCodeSandbox } from "./src/tools/codeSandbox.js";
import { listPowerTools } from "./src/tools/powerTools.js";
import { listFabricPatterns } from "./src/skills/fabricPatterns.js";
import { isEverythingCliAvailable } from "./src/tools/instantSearchAndWindow.js";
import { getComposioStatus } from "./src/mcp/composioBridge.js";
import { Models } from "./src/config/models.js";

const c = {
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
};

function hasBinary(bin: string): boolean {
  try {
    const cmd = process.platform === "win32" ? "where.exe" : "which";
    return spawnSync(cmd, [bin], { stdio: "ignore", windowsHide: true }).status === 0;
  } catch {
    return false;
  }
}

async function runDiagnostic() {
  console.log(c.bold(c.cyan("\n🤖 CREATER AI ASSISTANT — FULL SYSTEM DIAGNOSTIC (10/10 PHASES)\n")));

  let passed = 0;
  let warned = 0;
  let failed = 0;

  const check = async (name: string, fn: () => Promise<string | void> | string | void, optional = false) => {
    process.stdout.write(`  • ${name.padEnd(36)} `);
    try {
      const detail = await fn();
      console.log(c.bold(c.green("OK")) + (detail ? c.dim(` (${detail})`) : ""));
      passed++;
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      if (optional) {
        console.log(c.bold(c.yellow("OPTIONAL")) + c.dim(` (${msg})`));
        warned++;
      } else {
        console.log(c.bold(c.red("FAILED")));
        console.log(c.red(`    ❌ ${msg}`));
        failed++;
      }
    }
  };

  // 1. Environment & Parallel Config
  await check("Environment & Parallel Config", () => {
    if (!env.APP_NAME) throw new Error("APP_NAME not set");
    return `primary=${Models.PRIMARY}, fast=${Models.FAST}, parallel=${env.OLLAMA_NUM_PARALLEL}`;
  });

  // 2. 16 GB RAM Guard
  await check("16 GB RAM Guard", () => {
    const snap = getRamSnapshot();
    if (snap.totalMb < 2048) throw new Error("Unexpected RAM reading");
    return `${snap.freeMb} MB free / ${snap.totalMb} MB (${snap.status})`;
  });

  // 3. SQLite Database Integrity
  await check("SQLite Memory Database", () => {
    initDatabase();
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as unknown[];
    if (rows.length === 0) throw new Error("Database has no tables");
    return `${rows.length} tables`;
  });

  // 4. Native sqlite-vec Vector Store
  await check("sqlite-vec Vector Store", async () => {
    await new Promise((r) => setTimeout(r, 60));
    initVectorStore();
    const info = getVectorBackendInfo();
    if (info.backend !== "sqlite-vec") {
      throw new Error(`Using fallback backend: ${info.backend}`);
    }
    return `${info.backend}, ${info.count} vectors, dims=${info.dims}`;
  });

  // 5. QuickJS WASM Code Sandbox
  await check("QuickJS WASM Code Sandbox", async () => {
    const res = await runInCodeSandbox("return 21 * 2;", { timeoutMs: 2000 });
    if (!res.ok || res.value !== 42) throw new Error(res.error ?? "Unexpected sandbox output");
    return `${res.durationMs}ms`;
  });

  // 6. Power Tools & Fabric Skills
  await check("Power Tools & Fabric Skills", () => {
    const tools = listPowerTools();
    const skills = listFabricPatterns();
    if (tools.length < 16) throw new Error(`Expected >=16 power tools, got ${tools.length}`);
    return `${tools.length} Power Tools, ${skills.length} Fabric Skills`;
  });

  // 7. Ollama Connectivity (Optional warning if Ollama service isn't started yet)
  await check(
    "Ollama Local LLM Service",
    async () => {
      const health = await checkOllamaHealth();
      if (!health.ok) throw new Error("Ollama not running — start Ollama before chatting");
      const names = health.value.map((m: unknown) =>
        typeof m === "string" ? m : String((m as { name?: string }).name ?? "")
      );
      return `${names.length} models installed`;
    },
    true
  );

  // 8. Optional Superpower Integrations
  await check(
    "Everything Instant Search (es.exe)",
    () => {
      if (!isEverythingCliAvailable()) throw new Error("not on PATH — using fast-glob fallback");
      return "native <10ms search active";
    },
    true
  );

  await check(
    "FFmpeg (Telegram Voice Notes)",
    () => {
      if (!hasBinary("ffmpeg")) throw new Error("not on PATH — install for Telegram voice notes");
      return "available";
    },
    true
  );

  await check(
    "Composio Multi-App MCP",
    () => {
      const st = getComposioStatus();
      if (!st.configured) throw new Error("set COMPOSIO_MCP_URL in .env to enable");
      return "configured";
    },
    true
  );

  await check(
    "ntfy Phone Push Alerts",
    () => {
      if (!env.NTFY_TOPIC) throw new Error("set NTFY_TOPIC in .env to enable");
      return `topic=${env.NTFY_TOPIC}`;
    },
    true
  );

  await check(
    "Telegram / WhatsApp Remote Bots",
    () => {
      const tg = env.TELEGRAM_ENABLED && Boolean(env.TELEGRAM_BOT_TOKEN) ? "Telegram ON" : "Telegram OFF";
      const wa = process.env.WHATSAPP_ENABLED === "true" ? "WhatsApp ON" : "WhatsApp OFF";
      if (tg.endsWith("OFF") && wa.endsWith("OFF")) {
        throw new Error(`${tg}, ${wa} — configure in .env when ready`);
      }
      return `${tg}, ${wa}`;
    },
    true
  );

  console.log("\n" + "═".repeat(60));
  console.log(c.bold(`  RESULT: ${passed} Passed | ${warned} Optional | ${failed} Failed`));
  console.log("═".repeat(60));

  if (failed > 0) {
    console.log(c.yellow("\n  ⚠️  Please fix the failing core checks above.\n"));
    process.exit(1);
  } else {
    console.log(c.bold(c.green("\n  ✨ All core systems healthy! Run .\\start-creater.ps1 to launch.\n")));
    process.exit(0);
  }
}

runDiagnostic().catch((e) => {
  console.error(c.red("\n  💥 Fatal Diagnostic Error:"), e);
  process.exit(1);
});
