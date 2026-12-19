// ════════════════════════════════════════════════════════════════════════════════
// src/network/wifiMesh.ts
// Combines:
//   - #43 Home Wi-Fi QR Mesh (LAN IPv4 detection + 6-digit PIN + phone Web UI URL)
//   - #53 Phone <-> Laptop Local AirDrop Drop Zone (zero-cloud text/link/file teleport)
// ════════════════════════════════════════════════════════════════════════════════

import os from "node:os";
import path from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import crypto from "node:crypto";
import { getDB, initDatabase } from "@memory/db.js";

export interface WifiMeshInfo {
  lanIp: string;
  port: number;
  phoneUrl: string;
  pin: string;
  dropZoneCount: number;
}

export interface DropZoneItem {
  id: string;
  sender: "phone" | "laptop";
  kind: "text" | "link" | "file";
  title: string;
  content: string;
  filePath?: string;
  createdAt: string;
}

let meshTablesReady = false;
function ensureMeshTables(): void {
  if (meshTablesReady) return;
  try {
    initDatabase();
    const db = getDB();
    db.exec(`
      CREATE TABLE IF NOT EXISTS runtime_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dropzone_items (
        id TEXT PRIMARY KEY,
        sender TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        file_path TEXT,
        created_at TEXT NOT NULL
      );
    `);
    meshTablesReady = true;
  } catch {
    // ignore
  }
}

export function detectLocalLanIp(): string {
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family === "IPv4" && !info.internal && !info.address.startsWith("169.254.")) {
        return info.address;
      }
    }
  }
  return "127.0.0.1";
}

export function getOrCreateMeshPin(): string {
  ensureMeshTables();
  const db = getDB();
  const row = db
    .prepare("SELECT value FROM runtime_kv WHERE key = 'wifi_mesh_pin'")
    .get() as { value?: string } | undefined;
  if (row?.value) return row.value;

  const pin = String(crypto.randomInt(100000, 999999));
  db.prepare(
    "INSERT INTO runtime_kv (key, value, updated_at) VALUES ('wifi_mesh_pin', ?, ?)"
  ).run(pin, new Date().toISOString());
  return pin;
}

export function rotateMeshPin(): string {
  ensureMeshTables();
  const pin = String(crypto.randomInt(100000, 999999));
  const db = getDB();
  db.prepare(
    `INSERT INTO runtime_kv (key, value, updated_at) VALUES ('wifi_mesh_pin', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(pin, new Date().toISOString());
  return pin;
}

export function verifyMeshPin(candidate: string): boolean {
  return candidate.trim() === getOrCreateMeshPin();
}

export function getWifiMeshInfo(port = 3000): WifiMeshInfo {
  ensureMeshTables();
  const lanIp = detectLocalLanIp();
  const pin = getOrCreateMeshPin();
  const items = listDropZoneItems(50);
  return {
    lanIp,
    port,
    phoneUrl: `http://${lanIp}:${port}/?meshPin=${pin}`,
    pin,
    dropZoneCount: items.length,
  };
}

export function addDropZoneItem(params: {
  sender: "phone" | "laptop";
  kind: "text" | "link" | "file";
  title?: string;
  content: string;
  fileName?: string;
  base64Data?: string;
}): DropZoneItem {
  ensureMeshTables();
  let filePath: string | undefined;

  if (params.kind === "file" && params.base64Data && params.fileName) {
    const safeName = params.fileName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
    const dir = path.resolve(process.cwd(), "data", "dropzone");
    mkdirSync(dir, { recursive: true });
    filePath = path.join(dir, `${Date.now()}_${safeName}`);
    writeFileSync(filePath, Buffer.from(params.base64Data, "base64"));
  }

  const item: DropZoneItem = {
    id: `drop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    sender: params.sender,
    kind: params.kind,
    title: params.title?.trim() || params.fileName || params.content.slice(0, 48) || "Dropped Item",
    content: params.content,
    filePath,
    createdAt: new Date().toISOString(),
  };

  const db = getDB();
  db.prepare(
    `INSERT INTO dropzone_items (id, sender, kind, title, content, file_path, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(item.id, item.sender, item.kind, item.title, item.content, item.filePath ?? null, item.createdAt);

  return item;
}

export function listDropZoneItems(limit = 30): DropZoneItem[] {
  ensureMeshTables();
  try {
    const db = getDB();
    const rows = db
      .prepare("SELECT * FROM dropzone_items ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sender: (r.sender === "phone" ? "phone" : "laptop") as "phone" | "laptop",
      kind: (r.kind === "file" ? "file" : r.kind === "link" ? "link" : "text") as DropZoneItem["kind"],
      title: String(r.title),
      content: String(r.content),
      filePath: r.file_path ? String(r.file_path) : undefined,
      createdAt: String(r.created_at),
    }));
  } catch {
    return [];
  }
}

export function deleteDropZoneItem(id: string): boolean {
  ensureMeshTables();
  const db = getDB();
  const res = db.prepare("DELETE FROM dropzone_items WHERE id = ?").run(id) as { changes?: number };
  return (res?.changes ?? 0) > 0;
}
