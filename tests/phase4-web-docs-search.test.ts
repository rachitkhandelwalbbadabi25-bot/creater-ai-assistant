import { describe, test, expect } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as XLSX from "xlsx";
import { extractCleanContentFromHtml } from "../src/tools/webReader.js";
import { readLocalDocument, detectDocumentFormat } from "../src/tools/documentReader.js";
import { instantFileSearch, listVisibleWindows } from "../src/tools/instantSearchAndWindow.js";

describe("Phase 4: Defuddle Web Reader, Pure-TS Document Reader & Instant Search", () => {
  test("extractCleanContentFromHtml strips scripts/nav/ads and extracts clean article text", async () => {
    const html = `
      <!doctype html>
      <html>
        <head><title>Creater AI Guide</title></head>
        <body>
          <nav>Home | Pricing | Login</nav>
          <script>alert('bad ad script');</script>
          <article>
            <h1>Local First AI Assistants</h1>
            <p>Running local AI models on a 16GB RAM Windows laptop is fast when you pair parallel inference with clean context extraction.</p>
            <p>Defuddle strips away noisy banners and navigation links automatically.</p>
          </article>
          <footer>Copyright 2026</footer>
        </body>
      </html>
    `;

    const clean = await extractCleanContentFromHtml(html, "https://example.com/guide");
    expect(clean.title).toContain("Creater AI");
    expect(clean.content).toContain("16GB RAM Windows laptop");
    expect(clean.content).not.toContain("alert('bad ad script')");
    expect(clean.wordCount).toBeGreaterThan(10);
  });

  test("readLocalDocument reads generated Excel (.xlsx) and Markdown files natively in Bun", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "creater-doc-test-"));
    try {
      // 1. Real Excel workbook
      const wb = XLSX.utils.book_new();
      const ws = XLSX.utils.aoa_to_sheet([
        ["Item", "Category", "Amount"],
        ["Coffee", "Food", 150],
        ["Internet", "Bills", 999],
      ]);
      XLSX.utils.book_append_sheet(wb, ws, "Expenses");
      const xlsxPath = path.join(tmpDir, "expenses.xlsx");
      XLSX.writeFile(wb, xlsxPath);

      expect(detectDocumentFormat(xlsxPath)).toBe("xlsx");
      const xlsxRes = await readLocalDocument(xlsxPath);
      expect(xlsxRes.format).toBe("xlsx");
      expect(xlsxRes.text).toContain("Expenses");
      expect(xlsxRes.text).toContain("Coffee");
      expect(xlsxRes.text).toContain("999");

      // 2. Markdown file
      const mdPath = path.join(tmpDir, "notes.md");
      fs.writeFileSync(mdPath, "# Kal Ka Plan\n- Phase 4 test karna hai\n", "utf-8");
      const mdRes = await readLocalDocument(mdPath);
      expect(mdRes.format).toBe("text");
      expect(mdRes.text).toContain("Kal Ka Plan");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("instantFileSearch locates workspace files cleanly and listVisibleWindows runs on Windows", async () => {
    const searchRes = await instantFileSearch("ramGuard", {
      directory: path.resolve("src"),
      extension: "ts",
      limit: 5,
    });
    expect(searchRes.matches.length).toBeGreaterThanOrEqual(1);
    expect(searchRes.matches.some((m) => m.toLowerCase().includes("ramguard.ts"))).toBe(true);

    const windows = await listVisibleWindows();
    expect(Array.isArray(windows)).toBe(true);
  });
});
