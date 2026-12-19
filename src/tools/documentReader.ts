// ════════════════════════════════════════════════════════════════════════════════
// src/tools/documentReader.ts — Pure-TS Universal Local Document Reader
// Reads PDF (`unpdf`), Word `.docx` (`mammoth`), Excel `.xlsx/.xls/.csv` (`xlsx`),
// and plain text/Markdown/JSON natively inside Bun — zero Python, zero Docker!
// ════════════════════════════════════════════════════════════════════════════════

import * as fs from "fs";
import * as path from "path";
import { extractText, getDocumentProxy } from "unpdf";
import mammoth from "mammoth";
import * as XLSX from "xlsx";
import { createLogger } from "@utils/logger.js";

const log = createLogger("tools/documentReader");

export type SupportedDocFormat = "pdf" | "docx" | "xlsx" | "csv" | "text";

export interface DocumentReadOptions {
  /** Max characters to return for safe local LLM context (default 15000) */
  maxChars?: number;
  /** Max rows per Excel/CSV sheet to include (default 200) */
  maxRowsPerSheet?: number;
}

export interface DocumentReadResult {
  filePath: string;
  fileName: string;
  format: SupportedDocFormat;
  text: string;
  charCount: number;
  truncated: boolean;
  metadata: Record<string, unknown>;
  durationMs: number;
}

export function detectDocumentFormat(filePath: string): SupportedDocFormat {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".pdf") return "pdf";
  if (ext === ".docx") return "docx";
  if (ext === ".xlsx" || ext === ".xls" || ext === ".ods") return "xlsx";
  if (ext === ".csv") return "csv";
  return "text";
}

/**
 * Reads any local PDF, Word (.docx), Excel (.xlsx/.xls), CSV, or text/code file
 * into clean LLM-ready text natively in TypeScript/Bun.
 */
export async function readLocalDocument(
  filePath: string,
  options: DocumentReadOptions = {}
): Promise<DocumentReadResult> {
  const start = performance.now();
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Document not found: ${resolved}`);
  }

  const maxChars = Math.max(500, options.maxChars ?? 15_000);
  const maxRowsPerSheet = Math.max(10, options.maxRowsPerSheet ?? 200);
  const format = detectDocumentFormat(resolved);
  const fileName = path.basename(resolved);
  const stat = fs.statSync(resolved);

  let rawText = "";
  const metadata: Record<string, unknown> = {
    sizeBytes: stat.size,
  };

  if (format === "pdf") {
    const buffer = fs.readFileSync(resolved);
    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    const { totalPages, text } = await extractText(pdf, { mergePages: true });
    rawText = Array.isArray(text) ? text.join("\n\n") : String(text ?? "");
    metadata.totalPages = totalPages;
  } else if (format === "docx") {
    const buffer = fs.readFileSync(resolved);
    const res = await mammoth.extractRawText({ buffer });
    rawText = res.value ?? "";
    if (res.messages?.length) {
      metadata.warnings = res.messages.length;
    }
  } else if (format === "xlsx" || format === "csv") {
    const buffer = fs.readFileSync(resolved);
    const workbook = XLSX.read(buffer, { type: "buffer" });
    const sections: string[] = [];
    for (const sheetName of workbook.SheetNames) {
      const sheet = workbook.Sheets[sheetName];
      if (!sheet) continue;
      const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1 });
      const sliced = rows.slice(0, maxRowsPerSheet);
      const formattedRows = sliced
        .map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? "")).join(" | ") : String(r ?? "")))
        .filter((line) => line.replace(/\|/g, "").trim().length > 0);
      sections.push(`## Sheet: ${sheetName} (${rows.length} rows)\n${formattedRows.join("\n")}`);
    }
    rawText = sections.join("\n\n");
    metadata.sheets = workbook.SheetNames;
  } else {
    rawText = fs.readFileSync(resolved, "utf-8");
  }

  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  const truncated = normalized.length > maxChars;
  const finalText = truncated
    ? `${normalized.slice(0, maxChars).trim()}\n\n...[truncated]`
    : normalized;

  const durationMs = Math.round(performance.now() - start);
  log.info(`Read local ${format} document`, {
    fileName,
    charCount: finalText.length,
    truncated,
    durationMs,
  });

  return {
    filePath: resolved,
    fileName,
    format,
    text: finalText,
    charCount: finalText.length,
    truncated,
    metadata,
    durationMs,
  };
}
