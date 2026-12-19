// ════════════════════════════════════════════════════════════════════════════════
// src/mcp/universalMcpHub.ts — Universal MCP Plugin Hub (#35)
// Plug ANY external HTTP JSON-RPC MCP server (GitHub, Notion, Drive, Obsidian,
// Brave, custom local MCP) in 1 click, persist in SQLite, auto-discover tools,
// and invoke them safely from Chat & Agents.
// ════════════════════════════════════════════════════════════════════════════════

import { getDB, initDatabase } from "@memory/db.js";
import { requiresConfirmationForRisk } from "../runtime/autonomy.js";

export interface McpServerConfig {
  id: string;
  name: string;
  url: string;
  authHeader?: string;
  enabled: boolean;
  discoveredTools: Array<{ name: string; description?: string }>;
  createdAt: string;
}

let mcpTableReady = false;
function ensureMcpTable(): void {
  if (mcpTableReady) return;
  try {
    initDatabase();
    const db = getDB();
    db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_hub_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        auth_header TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        tools_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
    `);
    mcpTableReady = true;
  } catch {
    // ignore
  }
}

export function listMcpHubServers(): McpServerConfig[] {
  ensureMcpTable();
  try {
    const db = getDB();
    const rows = db
      .prepare("SELECT * FROM mcp_hub_servers ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      url: String(r.url),
      authHeader: r.auth_header ? String(r.auth_header) : undefined,
      enabled: Number(r.enabled) !== 0,
      discoveredTools: safeParseTools(String(r.tools_json ?? "[]")),
      createdAt: String(r.created_at),
    }));
  } catch {
    return [];
  }
}

export function addMcpHubServer(input: {
  name: string;
  url: string;
  authHeader?: string;
}): McpServerConfig {
  ensureMcpTable();
  const cfg: McpServerConfig = {
    id: `mcp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: input.name.trim(),
    url: input.url.trim(),
    authHeader: input.authHeader?.trim() || undefined,
    enabled: true,
    discoveredTools: [],
    createdAt: new Date().toISOString(),
  };
  const db = getDB();
  db.prepare(
    `INSERT INTO mcp_hub_servers (id, name, url, auth_header, enabled, tools_json, created_at)
     VALUES (?, ?, ?, ?, 1, '[]', ?)`
  ).run(cfg.id, cfg.name, cfg.url, cfg.authHeader ?? null, cfg.createdAt);
  return cfg;
}

export function toggleMcpHubServer(id: string, enabled: boolean): boolean {
  ensureMcpTable();
  const db = getDB();
  const res = db
    .prepare("UPDATE mcp_hub_servers SET enabled = ? WHERE id = ?")
    .run(enabled ? 1 : 0, id) as { changes?: number };
  return (res?.changes ?? 0) > 0;
}

export function deleteMcpHubServer(id: string): boolean {
  ensureMcpTable();
  const db = getDB();
  const res = db.prepare("DELETE FROM mcp_hub_servers WHERE id = ?").run(id) as { changes?: number };
  return (res?.changes ?? 0) > 0;
}

async function mcpJsonRpc(
  server: McpServerConfig,
  method: string,
  params: Record<string, unknown> = {}
): Promise<unknown> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (server.authHeader) {
    headers["Authorization"] = server.authHeader;
  }
  const res = await fetch(server.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`MCP HTTP ${res.status}: ${res.statusText}`);
  const json = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (json.error) throw new Error(json.error.message ?? "MCP RPC error");
  return json.result;
}

export async function discoverMcpServerTools(
  id: string
): Promise<{ ok: boolean; tools: Array<{ name: string; description?: string }>; error?: string }> {
  const server = listMcpHubServers().find((s) => s.id === id);
  if (!server) return { ok: false, tools: [], error: "MCP server not found" };
  try {
    const result = (await mcpJsonRpc(server, "tools/list")) as {
      tools?: Array<{ name: string; description?: string }>;
    };
    const tools = Array.isArray(result?.tools)
      ? result.tools.map((t) => ({ name: String(t.name), description: t.description }))
      : [];
    const db = getDB();
    db.prepare("UPDATE mcp_hub_servers SET tools_json = ? WHERE id = ?").run(
      JSON.stringify(tools),
      server.id
    );
    return { ok: true, tools };
  } catch (err) {
    return { ok: false, tools: [], error: err instanceof Error ? err.message : String(err) };
  }
}

export async function callMcpHubTool(params: {
  serverId: string;
  toolName: string;
  arguments?: Record<string, unknown>;
  confirmed?: boolean;
}): Promise<{ ok: boolean; result?: unknown; requiresConfirmation?: boolean; error?: string }> {
  const server = listMcpHubServers().find((s) => s.id === params.serverId && s.enabled);
  if (!server) return { ok: false, error: "MCP server not found or disabled" };

  const isMutating = /\b(delete|remove|send|post|create|update|write|drop|kill)\b/i.test(params.toolName);
  if (isMutating && requiresConfirmationForRisk("destructive") && !params.confirmed) {
    return {
      ok: false,
      requiresConfirmation: true,
      error: `🛡️ Confirmation required before running mutating MCP tool "${params.toolName}" on ${server.name}.`,
    };
  }

  try {
    const result = await mcpJsonRpc(server, "tools/call", {
      name: params.toolName,
      arguments: params.arguments ?? {},
    });
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function safeParseTools(raw: string): Array<{ name: string; description?: string }> {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
