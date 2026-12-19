import { z } from "zod";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

function isProjectRootDir(dir: string): boolean {
  if (fs.existsSync(path.join(dir, "src", "graph", "supervisor.ts"))) {
    return true;
  }
  const pkgPath = path.join(dir, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as {
        name?: string;
        workspaces?: unknown;
      };
      if (pkg?.name === "creater-ai-assistant" || pkg?.name === "creater" || Boolean(pkg?.workspaces)) {
        return true;
      }
    } catch {
      // Ignore unreadable or malformed package.json
    }
  }
  return false;
}

function walkUpToProjectRoot(startDir: string): string | null {
  let current = path.resolve(startDir);
  for (let i = 0; i < 12; i++) {
    if (isProjectRootDir(current)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export function getProjectRoot(cwdOverride?: string): string {
  const candidates: string[] = [];
  if (cwdOverride) {
    candidates.push(cwdOverride);
  }
  candidates.push(process.cwd());
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    if (currentDir && !currentDir.includes("(rsc)") && !currentDir.includes("webpack")) {
      candidates.push(currentDir);
      candidates.push(path.resolve(currentDir, "../.."));
    }
  } catch {
    // Next.js / webpack bundlers may not expose a file:// import.meta.url
  }

  for (const candidate of candidates) {
    const found = walkUpToProjectRoot(candidate);
    if (found) return found;
  }

  return cwdOverride ? path.resolve(cwdOverride) : process.cwd();
}

export const PROJECT_ROOT = getProjectRoot();

// Helper to coerce boolean env vars
const envBoolean = z.preprocess((v) => {
  if (typeof v === "string") {
    if (v.toLowerCase() === "true") return true;
    if (v.toLowerCase() === "false") return false;
  }
  return v;
}, z.coerce.boolean());

// Environment schema validated at startup
const EnvSchema = z.object({
  // App Identity
  APP_NAME: z.string().default("Creater"),
  APP_ENV: z.enum(["development", "production", "test"]).default("development"),
  APP_LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  USER_NAME: z.string().default("Friend"),
  USER_TIMEZONE: z.string().default("Asia/Kolkata"),

  // Ollama
  OLLAMA_BASE_URL: z.string().url().default("http://localhost:11434"),
  OLLAMA_TIMEOUT_MS: z.coerce.number().default(120000),
  OLLAMA_KEEP_ALIVE: z.string().default("15m"),
  OLLAMA_FAST_MODEL: z.string().default("qwen3:4b"),
  OLLAMA_PRIMARY_MODEL: z.string().default("qwen3:4b"),
  OLLAMA_CODER_MODEL: z.string().default("qwen3:4b"),
  OLLAMA_EMBED_MODEL: z.string().default("nomic-embed-text"),
  OLLAMA_NUM_PARALLEL: z.coerce.number().min(1).max(4).default(1),
  OLLAMA_MAX_LOADED_MODELS: z.coerce.number().min(1).max(4).default(1),
  MIN_FREE_RAM_MB: z.coerce.number().min(512).max(8192).default(2048),
  ENABLE_SQLITE_VEC: envBoolean.default(true),
  ENABLE_SEMANTIC_CACHE: envBoolean.default(true),
  NTFY_URL: z.string().url().default("https://ntfy.sh"),
  NTFY_TOPIC: z.string().default(""),
  COMPOSIO_MCP_URL: z.string().default(""),
  COMPOSIO_API_KEY: z.string().default(""),
  ENABLE_OLLAMA_WARMUP: envBoolean.default(false), // disabled — prevents runner contention

  // API keys (optional — enable cloud providers)
  ANTHROPIC_API_KEY: z.string().default(""),
  OPENAI_API_KEY: z.string().default(""),
  GROK_API_KEY: z.string().default(""),
  GEMINI_API_KEY: z.string().default(""),
  DEEPSEEK_API_KEY: z.string().default(""),
  DEFAULT_CLOUD_MODEL: z.string().default("claude-3-5-sonnet-20241022"),
  DEFAULT_MODEL: z.string().optional(),
  USE_LLM_ROUTER: envBoolean.default(false),
  LLM_PROVIDER: z.enum([
    "local",
    "cloud",
    "anthropic",
    "openai",
    "grok",
    "gemini",
    "deepseek"
  ]).default("local"),

  // Memory & DB
  SQLITE_DB_PATH: z.string().default("./data/creater.db").transform((val) => {
    return path.isAbsolute(val) ? val : path.resolve(PROJECT_ROOT, val);
  }),
  VECTOR_DB_PATH: z.string().default("./data/vectors").transform((val) => {
    return path.isAbsolute(val) ? val : path.resolve(PROJECT_ROOT, val);
  }),
  SHORT_TERM_TTL_HOURS: z.coerce.number().default(4),
  MID_TERM_TTL_DAYS: z.coerce.number().default(30),

  // Telegram
  TELEGRAM_BOT_TOKEN: z.string().default(""),
  TELEGRAM_ALLOWED_USERS: z.string().default(""),
  TELEGRAM_ENABLED: envBoolean.default(false),

  // Voice
  VOICE_ENABLED: envBoolean.default(false),
  WHISPER_MODEL: z.string().default("base"),
  PIPER_VOICE: z.string().default("en_US-lessac-medium"),
  WAKE_WORD: z.string().default("hey creater"),
  PICOVOICE_ACCESS_KEY: z.string().default(""),
  PICOVOICE_KEYWORD_PATH: z.string().default(""),

  // Proactive Scheduler
  PROACTIVE_ENABLED: envBoolean.default(true),
  ENABLE_LATENCY_AUDIT: envBoolean.default(false),
  MORNING_BRIEFING_CRON: z.string().default("0 7 * * *"),
  NIGHT_CHECK_CRON: z.string().default("0 22 * * *"),
  DEADLINE_CHECK_CRON: z.string().default("0 9,15 * * *"),

  // Browser (visible by default for interactive local desktop/web runs; headless in automated tests/CI)
  PLAYWRIGHT_HEADLESS: envBoolean.default(
    process.env.NODE_ENV === "test" || process.env.BUN_ENV === "test" || process.env.CI === "true"
  ),
  PLAYWRIGHT_BROWSER: z.enum(["chromium", "firefox", "webkit"]).default("chromium"),

  // Safety
  SAFETY_MODE: z.enum(["strict", "moderate", "permissive"]).default("strict"),
  REQUIRE_CONFIRMATION_FOR: z.string().default("shell,file-delete,browser-write"),
  MAX_SHELL_TIMEOUT_MS: z.coerce.number().default(30000),

  // Skills
  SKILLS_DIR: z.string().default("./src/skills/storage"),
  AUTO_GENERATE_SKILLS: envBoolean.default(true),

  // Web Dashboard
  WEB_DASHBOARD_PORT: z.coerce.number().default(3000),
  WEB_DASHBOARD_ENABLED: envBoolean.default(false),

  // Debug flags
  DEBUG_LLM_CALLS: envBoolean.default(false),
  DEBUG_MEMORY: envBoolean.default(false),
  DEBUG_TOOLS: envBoolean.default(false),
  MOCK_LLM: envBoolean.default(false),
});

// Parse and validate environment at module load
const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  console.error("❌ Invalid environment configuration:");
  console.error(parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;

// Derived helpers
export const isDev = env.APP_ENV === "development";
export const isProd = env.APP_ENV === "production";

/** Telegram user IDs that are allowed to interact with the bot */
export const allowedTelegramUsers: number[] = env.TELEGRAM_ALLOWED_USERS
  ? env.TELEGRAM_ALLOWED_USERS.split(",").map((id) => parseInt(id.trim(), 10))
  : [];

/** Tool types that require explicit user confirmation before executing */
export const confirmationRequiredFor: string[] = env.REQUIRE_CONFIRMATION_FOR
  ? env.REQUIRE_CONFIRMATION_FOR.split(",").map((t) => t.trim())
  : [];

export type AppEnv = typeof env;
