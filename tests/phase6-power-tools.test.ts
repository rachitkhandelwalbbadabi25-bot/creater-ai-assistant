import { describe, test, expect } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as XLSX from "xlsx";
import { analyzeTabularFile } from "../src/tools/dataAnalyst.js";
import {
  extractYouTubeVideoId,
  parseCaptionXml,
  summarizeYouTubeVideo,
} from "../src/tools/youtubeIntelligence.js";
import { fetchLocalWeather, getLaptopDoctorReport } from "../src/proactive/smartContext.js";
import { listPowerTools, invokePowerTool } from "../src/tools/powerTools.js";

describe("Phase 6: Data Analyst, YouTube Intelligence, Smart Context & Power Tools Registry", () => {
  test("analyzeTabularFile computes totals, averages, and group-by category breakdown on Excel", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "creater-analyst-"));
    try {
      const wb = XLSX.utils.book_new();
      const ws = XLSX.utils.aoa_to_sheet([
        ["Category", "Amount"],
        ["Food", "₹250"],
        ["Food", "₹150"],
        ["Bills", "₹1,000"],
        ["Travel", 300],
      ]);
      XLSX.utils.book_append_sheet(wb, ws, "May");
      const filePath = path.join(tmpDir, "may.xlsx");
      XLSX.writeFile(wb, filePath);

      const report = analyzeTabularFile(filePath);
      expect(report.rowCount).toBe(4);
      expect(report.numericStats[0]?.sum).toBe(1700);
      expect(report.groupedBy?.groups[0]?.group).toBe("Bills");
      expect(report.groupedBy?.groups[0]?.sum).toBe(1000);
      expect(report.groupedBy?.groups[1]?.group).toBe("Food");
      expect(report.groupedBy?.groups[1]?.sum).toBe(400);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("YouTube Intelligence extracts video IDs, parses caption XML, and summarizes via Fabric", async () => {
    expect(extractYouTubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    expect(extractYouTubeVideoId("https://youtu.be/dQw4w9WgXcQ?t=10")).toBe("dQw4w9WgXcQ");
    expect(parseCaptionXml('<transcript><text start="0">Hello &amp; welcome</text><text start="2">Bro!</text></transcript>')).toBe(
      "Hello & welcome Bro!"
    );

    const mockFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("watch?v=")) {
        return new Response(
          `<html><head><title>Local AI Tips - YouTube</title></head><body>"captionTracks":[{"baseUrl":"https://mock.yt/cap","languageCode":"en"}]</body></html>`,
          { status: 200 }
        );
      }
      return new Response(`<transcript><text start="0">Use parallel local models for speed.</text></transcript>`, {
        status: 200,
      });
    }) as typeof fetch;

    const result = await summarizeYouTubeVideo("https://youtu.be/dQw4w9WgXcQ", "summarize_hinglish", {
      fetchFn: mockFetch,
      invokeLlm: async (_sys, input) => `Summary: ${input.slice(0, 60)}`,
    });

    expect(result.title).toBe("Local AI Tips");
    expect(result.summary).toContain("Local AI Tips");
  });

  test("fetchLocalWeather parses Open-Meteo response and getLaptopDoctorReport inspects live system", async () => {
    const weather = await fetchLocalWeather({
      locationName: "Delhi",
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            current_weather: { temperature: 29.5, windspeed: 11.2, weathercode: 0 },
          }),
          { status: 200 }
        )) as unknown as typeof fetch,
    });

    expect(weather?.location).toBe("Delhi");
    expect(weather?.temperatureC).toBe(29.5);
    expect(weather?.condition).toBe("Clear sky");

    const doctor = await getLaptopDoctorReport([
      { pid: 1, processName: "Code", title: "VS Code" },
      { pid: 2, processName: "chrome", title: "YouTube" },
    ]);
    expect(doctor.ram.totalMb).toBeGreaterThan(1024);
    expect(doctor.openWindowCount).toBe(2);
    expect(doctor.advice.length).toBeGreaterThan(10);
  });

  test("Power Tools registry exposes all 13 superpowers and invokes sandbox & skills cleanly", async () => {
    const tools = listPowerTools();
    expect(tools.length).toBeGreaterThanOrEqual(13);

    const sandboxCall = await invokePowerTool("run_code_sandbox", {
      code: "return 21 * 2;",
    });
    expect(sandboxCall.ok).toBe(true);
    expect((sandboxCall.result as { value: number }).value).toBe(42);

    const listSkills = await invokePowerTool("run_fabric_skill", { listOnly: true });
    expect(listSkills.ok).toBe(true);
    expect(Array.isArray(listSkills.result)).toBe(true);
  });
});
