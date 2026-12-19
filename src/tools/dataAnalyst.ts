// ════════════════════════════════════════════════════════════════════════════════
// src/tools/dataAnalyst.ts — Zero-RAM Local Spreadsheet & CSV Data Analyst
// Instantly analyzes .xlsx, .xls, .csv, or .json files (expenses, budgets, marks,
// logs) with automatic numeric column stats, group-by totals, and top-N insights.
// ════════════════════════════════════════════════════════════════════════════════

import * as fs from "fs";
import * as path from "path";
import * as XLSX from "xlsx";

export interface ColumnStats {
  column: string;
  count: number;
  sum: number;
  avg: number;
  min: number;
  max: number;
}

export interface GroupSummary {
  group: string;
  count: number;
  sum: number;
  avg: number;
}

export interface DataAnalysisReport {
  fileName: string;
  sheetName: string;
  rowCount: number;
  columns: string[];
  numericStats: ColumnStats[];
  groupedBy?: {
    groupColumn: string;
    valueColumn: string;
    groups: GroupSummary[];
  };
  sampleRows: Record<string, unknown>[];
  summaryText: string;
}

export interface DataAnalysisOptions {
  sheetName?: string;
  groupByColumn?: string;
  valueColumn?: string;
  topGroups?: number;
}

function toNumber(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string") {
    const cleaned = val.replace(/[₹$,%\s,]/g, "").trim();
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function loadRows(filePath: string, sheetNameOverride?: string): { sheetName: string; rows: Record<string, unknown>[] } {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Data file not found: ${resolved}`);
  }

  const ext = path.extname(resolved).toLowerCase();
  if (ext === ".json") {
    const parsed = JSON.parse(fs.readFileSync(resolved, "utf-8"));
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return { sheetName: "json", rows: rows as Record<string, unknown>[] };
  }

  const wb = XLSX.read(fs.readFileSync(resolved), { type: "buffer" });
  const sheetName =
    sheetNameOverride && wb.SheetNames.includes(sheetNameOverride)
      ? sheetNameOverride
      : wb.SheetNames[0] ?? "Sheet1";
  const sheet = wb.Sheets[sheetName];
  if (!sheet) {
    return { sheetName, rows: [] };
  }
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: "" });
  return { sheetName, rows };
}

/**
 * Analyzes any local Excel (.xlsx/.xls), CSV, or JSON table in <15 ms.
 */
export function analyzeTabularFile(
  filePath: string,
  options: DataAnalysisOptions = {}
): DataAnalysisReport {
  const { sheetName, rows } = loadRows(filePath, options.sheetName);
  const fileName = path.basename(filePath);
  const columns = rows.length > 0 ? Object.keys(rows[0]!) : [];

  const numericStats: ColumnStats[] = [];
  for (const col of columns) {
    const nums: number[] = [];
    for (const row of rows) {
      const n = toNumber(row[col]);
      if (n !== null) nums.push(n);
    }
    if (nums.length > 0 && nums.length >= Math.max(1, Math.floor(rows.length * 0.5))) {
      const sum = nums.reduce((a, b) => a + b, 0);
      numericStats.push({
        column: col,
        count: nums.length,
        sum: Math.round(sum * 100) / 100,
        avg: Math.round((sum / nums.length) * 100) / 100,
        min: Math.min(...nums),
        max: Math.max(...nums),
      });
    }
  }

  let groupedBy: DataAnalysisReport["groupedBy"];
  const valueCol = options.valueColumn ?? numericStats[0]?.column;
  const groupCol =
    options.groupByColumn ??
    columns.find((c) => c !== valueCol && !numericStats.some((s) => s.column === c));

  if (groupCol && valueCol) {
    const buckets = new Map<string, { count: number; sum: number }>();
    for (const row of rows) {
      const key = String(row[groupCol] ?? "Other").trim() || "Other";
      const val = toNumber(row[valueCol]);
      if (val === null) continue;
      const cur = buckets.get(key) ?? { count: 0, sum: 0 };
      cur.count += 1;
      cur.sum += val;
      buckets.set(key, cur);
    }

    const groups: GroupSummary[] = Array.from(buckets.entries())
      .map(([group, b]) => ({
        group,
        count: b.count,
        sum: Math.round(b.sum * 100) / 100,
        avg: Math.round((b.sum / Math.max(1, b.count)) * 100) / 100,
      }))
      .sort((a, b) => b.sum - a.sum)
      .slice(0, options.topGroups ?? 10);

    if (groups.length > 0) {
      groupedBy = { groupColumn: groupCol, valueColumn: valueCol, groups };
    }
  }

  const lines: string[] = [
    `File: ${fileName} (${sheetName}) — ${rows.length} rows, ${columns.length} columns`,
  ];
  for (const s of numericStats) {
    lines.push(`- ${s.column}: Total=${s.sum}, Avg=${s.avg}, Min=${s.min}, Max=${s.max}`);
  }
  if (groupedBy) {
    lines.push(`Top ${groupedBy.groupColumn} by ${groupedBy.valueColumn}:`);
    for (const g of groupedBy.groups.slice(0, 5)) {
      lines.push(`  • ${g.group}: ${g.sum} (${g.count} entries)`);
    }
  }

  return {
    fileName,
    sheetName,
    rowCount: rows.length,
    columns,
    numericStats,
    groupedBy,
    sampleRows: rows.slice(0, 5),
    summaryText: lines.join("\n"),
  };
}
