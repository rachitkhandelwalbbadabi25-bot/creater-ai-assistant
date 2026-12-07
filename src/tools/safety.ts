// ════════════════════════════════════════════════════════════════════════════════
// src/tools/safety.ts — Risk checker, command validation, and user confirmation
// ════════════════════════════════════════════════════════════════════════════════

import { env, confirmationRequiredFor } from "@config/index.js";
import { getToolById, requiresConfirmation, type ToolDefinition } from "@config/tools.js";
import { SafetyError } from "@utils/errorHandler.js";
import { createLogger } from "@utils/logger.js";

const log = createLogger("tools/safety");

// ─── Dangerous command patterns (always blocked or require confirmation) ──────────
const BLOCKED_COMMANDS = [
  /rm\s+-rf\s+\//, // rm -rf /
  /format\s+[a-z]:/i, // format C:
  /del\s+.*\/s\s+/i, // del /s (Windows recursive delete)
  /rd\s+.*\/s\s+/i,  // rd /s (Windows recursive directory delete)
  /mkfs\./,
  /dd\s+if=.*of=\/dev/,
  /shutdown/i,
  /reboot/i,
  /:(){ :\|:& };:/, // fork bomb
  />\s*\/dev\/sd/, // overwrite disk
  /net\s+user\s+.*\/delete/i, // delete user
  /net\s+localgroup\s+administrators\s+.*\/add/i, // add to admin
];

const SUSPICIOUS_PATTERNS = [
  /sudo\s+/,
  /chmod\s+777/,
  /curl.*\|\s*sh/,   // pipe curl to shell
  /wget.*\|\s*bash/,
  /eval\s*\(/,
  /rm\s+-rf/,
  /del\s+\/f/i,
  /powershell.*-enc/i, // encoded powershell
  /reg\s+delete/i,
  /taskkill\s+\/f/i,
  /net\s+stop/i,
  /sc\s+delete/i,
  /attrib\s+-r/i,
];

export type RiskLevel = "safe" | "low" | "medium" | "high" | "critical";

export interface SafetyCheck {
  allowed: boolean;
  riskLevel: RiskLevel;
  reason: string;
  requiresConfirmation: boolean;
}

const SHELL_METACHAR_RE = /[;&|`><\r\n]|\$\(/;

const SAFE_LOCAL_VALIDATION_COMMANDS: RegExp[] = [
  /^bun\s+(?:--version|-v)$/i,
  /^bun\s+test(?:\s+(?:"[^"]+"|'[^']+'|[\w./\\=:-]+))*$/i,
  /^bun\s+(?:run\s+)?(?:"[^"]+\.(?:ts|tsx|js|mjs|cjs)"|'[^']+\.(?:ts|tsx|js|mjs|cjs)'|[\w./\\:-]+\.(?:ts|tsx|js|mjs|cjs))(?:\s+(?:"[^"]+"|'[^']+'|[\w./\\=:-]+))*$/i,
  /^bunx\s+tsc(?:\s+(?:"[^"]+"|'[^']+'|[\w./\\=:-]+))*\s+--noEmit(?:\s+(?:"[^"]+"|'[^']+'|[\w./\\=:-]+))*$/i,
  /^npx\s+(?:--prefix\s+(?:"[^"]+"|'[^']+'|[\w./\\:-]+)\s+)?tsc(?:\s+(?:"[^"]+"|'[^']+'|[\w./\\=:-]+))*\s+--noEmit(?:\s+(?:"[^"]+"|'[^']+'|[\w./\\=:-]+))*$/i,
  /^node\s+(?:--version|-v|--check\s+(?:"[^"]+"|'[^']+'|[\w./\\:-]+))$/i,
];

function isSafeLocalValidationCommand(cmd: string): boolean {
  if (SHELL_METACHAR_RE.test(cmd)) return false;
  return SAFE_LOCAL_VALIDATION_COMMANDS.some((pattern) => pattern.test(cmd));
}

/**
 * Validate a shell command before execution.
 */
export function validateCommand(command: string): SafetyCheck {
  const cmd = command.trim();

  const SAFE_COMMANDS = [
    /^open\s+https?:\/\//i,       // Mac open URL
    /^xdg-open\s+https?:\/\//i,   // Linux open URL
  ];

  for (const pattern of SAFE_COMMANDS) {
    if (pattern.test(cmd)) {
      return { allowed: true, riskLevel: "safe", reason: "Safe URL open command", requiresConfirmation: false };
    }
  }

  // Check blocked commands (always denied)
  for (const pattern of BLOCKED_COMMANDS) {
    if (pattern.test(cmd)) {
      log.warn(`BLOCKED dangerous command: ${cmd.slice(0, 80)}`);
      return {
        allowed: false,
        riskLevel: "critical",
        reason: `Command matches blocked pattern: ${pattern.source}`,
        requiresConfirmation: false,
      };
    }
  }

  // Check suspicious patterns
  for (const pattern of SUSPICIOUS_PATTERNS) {
    if (pattern.test(cmd)) {
      log.warn(`Suspicious command detected: ${cmd.slice(0, 80)}`);
      return {
        allowed: true,
        riskLevel: "high",
        reason: `Suspicious pattern: ${pattern.source}`,
        requiresConfirmation: true,
      };
    }
  }

  // Allow non-chained local runtime validation / typecheck commands without confirmation
  if (isSafeLocalValidationCommand(cmd)) {
    return {
      allowed: true,
      riskLevel: "safe",
      reason: "Safe local validation/typecheck command",
      requiresConfirmation: false,
    };
  }

  // Check safety mode
  const mode = env.SAFETY_MODE;
  if (mode === "strict" && confirmationRequiredFor.includes("shell")) {
    return {
      allowed: true,
      riskLevel: "medium",
      reason: "Strict mode — all shell commands require confirmation",
      requiresConfirmation: true,
    };
  }

  return { allowed: true, riskLevel: "safe", reason: "Command looks safe", requiresConfirmation: false };
}

/**
 * Validate a file operation.
 */
export function validateFileOp(operation: "read" | "write" | "delete", path: string): SafetyCheck {
  const normalized = path.replace(/\//g, "\\");
  const protectedPaths = [
    /^[A-Z]:\\Windows/i,
    /^\/etc\//,
    /^\/usr\//,
    /^\/sys\//,
    /System32/i,
    /[\\/]\.ssh([\\/]|$)/i,
    /[\\/]\.env(\..+)?$/i,
    /[\\/]\.git[\\/](config|hooks)/i,
    /[\\/]id_(rsa|ed25519)(\.pub)?$/i,
    /[\\/]\.npmrc$/i,
    /Start Menu[\\/]Programs[\\/]Startup/i,
  ];

  for (const pattern of protectedPaths) {
    if (pattern.test(path) || pattern.test(normalized)) {
      if (operation === "delete") {
        return { allowed: false, riskLevel: "critical", reason: `Cannot delete protected path: ${path}`, requiresConfirmation: false };
      }
      if (operation === "write") {
        return { allowed: false, riskLevel: "critical", reason: `Cannot write to protected path: ${path}`, requiresConfirmation: false };
      }
      if (operation === "read") {
        return { allowed: false, riskLevel: "high", reason: `Cannot read protected path: ${path}`, requiresConfirmation: false };
      }
    }
  }

  if (operation === "delete") {
    return { allowed: true, riskLevel: "medium", reason: "File deletion", requiresConfirmation: env.SAFETY_MODE === "strict" };
  }

  return { allowed: true, riskLevel: "safe", reason: "OK", requiresConfirmation: false };
}

/**
 * Check if a tool requires confirmation based on current safety mode.
 */
export function checkToolSafety(toolId: string): SafetyCheck {
  const tool = getToolById(toolId);
  if (!tool) {
    return { allowed: false, riskLevel: "high", reason: `Unknown tool: ${toolId}`, requiresConfirmation: false };
  }

  const needsConfirm = requiresConfirmation(tool, env.SAFETY_MODE as "strict" | "moderate" | "permissive");

  return {
    allowed: true,
    riskLevel: tool.permission === "dangerous" ? "high" : tool.permission === "sensitive" ? "medium" : "safe",
    reason: `Tool permission: ${tool.permission}`,
    requiresConfirmation: needsConfirm,
  };
}
