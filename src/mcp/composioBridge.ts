// ════════════════════════════════════════════════════════════════════════════════
// src/mcp/composioBridge.ts — Zero-RAM Composio MCP Bridge (250+ External Apps)
// Connects Gmail, Google Calendar, Notion, GitHub, Spotify, Drive, Sheets, etc.
// over lightweight HTTP JSON-RPC MCP (0 MB Docker/local OAuth overhead) with a
// built-in confirmation safety gate for destructive or outbound-sending actions.
// ════════════════════════════════════════════════════════════════════════════════

import { env } from "@config/index.js";
import { createLogger } from "@utils/logger.js";

const log = createLogger("mcp/composioBridge");

export interface ComposioToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface ComposioCallOptions {
  /** Must be explicitly true to execute outbound/destructive actions (send_email, delete, etc.) */
  confirmed?: boolean;
  mcpUrl?: string;
  apiKey?: string;
  fetchFn?: typeof fetch;
}

export interface ComposioCallResult {
  ok: boolean;
  requiresConfirmation?: boolean;
  toolName: string;
  result?: unknown;
  error?: string;
}

const SENSITIVE_TOOL_RE =
  /(?:^|_)(?:send|delete|remove|trash|purge|publish|post|transfer|pay|charge|cancel_all)(?:_|$)/i;

/**
 * Returns true if a Composio external app action is outbound/destructive and should
 * require explicit user confirmation before executing.
 */
export function isSensitiveComposioAction(toolName: string): boolean {
  return SENSITIVE_TOOL_RE.test(toolName.trim());
}

export function getComposioStatus(mcpUrlOverride?: string): {
  configured: boolean;
  mcpUrl: string | null;
} {
  const url = (mcpUrlOverride ?? env.COMPOSIO_MCP_URL ?? "").trim();
  return {
    configured: url.length > 0,
    mcpUrl: url || null,
  };
}

async function rpcRequest<T>(
  method: string,
  params: Record<string, unknown>,
  options: { mcpUrl?: string; apiKey?: string; fetchFn?: typeof fetch } = {}
): Promise<T> {
  const url = (options.mcpUrl ?? env.COMPOSIO_MCP_URL ?? "").trim();
  if (!url) {
    throw new Error("Composio MCP not configured — set COMPOSIO_MCP_URL in .env");
  }

  const apiKey = (options.apiKey ?? env.COMPOSIO_API_KEY ?? "").trim();
  const doFetch = options.fetchFn ?? fetch;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (apiKey) {
    headers["x-api-key"] = apiKey;
    headers["Authorization"] = `Bearer ${apiKey}`;
  }

  const res = await doFetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method,
      params,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Composio MCP HTTP ${res.status}: ${errText}`);
  }

  const payload = (await res.json()) as {
    result?: T;
    error?: { code?: number; message?: string };
  };

  if (payload.error) {
    throw new Error(`Composio MCP error: ${payload.error.message ?? JSON.stringify(payload.error)}`);
  }

  return payload.result as T;
}

/**
 * Lists all tools currently connected in your Composio MCP workspace (Gmail, Calendar, Notion, etc.).
 */
export async function listComposioTools(
  options: { mcpUrl?: string; apiKey?: string; fetchFn?: typeof fetch } = {}
): Promise<ComposioToolInfo[]> {
  const result = await rpcRequest<{ tools?: ComposioToolInfo[] }>("tools/list", {}, options);
  return Array.isArray(result?.tools) ? result.tools : [];
}

/**
 * Calls a connected Composio MCP tool with automatic safety-gate protection.
 */
export async function callComposioTool(
  toolName: string,
  args: Record<string, unknown> = {},
  options: ComposioCallOptions = {}
): Promise<ComposioCallResult> {
  const cleanName = toolName.trim();
  if (!cleanName) {
    return { ok: false, toolName: cleanName, error: "Tool name is required" };
  }

  // Safety gate: never send emails or delete external data without explicit confirmation
  if (isSensitiveComposioAction(cleanName) && !options.confirmed) {
    log.warn("Blocked unconfirmed sensitive Composio action", { toolName: cleanName });
    return {
      ok: false,
      requiresConfirmation: true,
      toolName: cleanName,
      error: `Confirmation required before running sensitive app action "${cleanName}". Re-run with confirmed=true after user approval.`,
    };
  }

  try {
    const result = await rpcRequest<unknown>(
      "tools/call",
      { name: cleanName, arguments: args },
      options
    );
    log.info("Composio MCP tool executed", { toolName: cleanName });
    return { ok: true, toolName: cleanName, result };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    log.warn("Composio MCP tool call failed", { toolName: cleanName, error: errorMsg });
    return { ok: false, toolName: cleanName, error: errorMsg };
  }
}
