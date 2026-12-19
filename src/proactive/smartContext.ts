// ════════════════════════════════════════════════════════════════════════════════
// src/proactive/smartContext.ts — Free Weather (Open-Meteo) + Laptop Doctor Briefing
// Combines zero-API-key local weather, live 16 GB RAM health, CPU load, and open
// Windows apps into one crisp, proactive Hinglish status briefing.
// ════════════════════════════════════════════════════════════════════════════════

import * as os from "os";
import { getRamSnapshot, type RamSnapshot } from "../runtime/ramGuard.js";
import { listVisibleWindows, type VisibleWindowInfo } from "../tools/instantSearchAndWindow.js";

export interface WeatherSnapshot {
  location: string;
  temperatureC: number;
  windSpeedKmh: number;
  weatherCode: number;
  condition: string;
}

export interface LaptopDoctorReport {
  ram: RamSnapshot;
  cpuCores: number;
  uptimeHours: number;
  openWindowCount: number;
  topApps: string[];
  advice: string;
}

const WMO_CODES: Record<number, string> = {
  0: "Clear sky",
  1: "Mostly clear",
  2: "Partly cloudy",
  3: "Overcast",
  45: "Foggy",
  48: "Foggy",
  51: "Light drizzle",
  53: "Drizzle",
  61: "Light rain",
  63: "Moderate rain",
  65: "Heavy rain",
  80: "Rain showers",
  95: "Thunderstorm",
};

/**
 * Fetches live weather from Open-Meteo (100% free, zero API key required!).
 * Defaults to New Delhi coordinates if lat/lon aren't provided.
 */
export async function fetchLocalWeather(
  options: {
    latitude?: number;
    longitude?: number;
    locationName?: string;
    fetchFn?: typeof fetch;
  } = {}
): Promise<WeatherSnapshot | null> {
  const lat = options.latitude ?? 28.6139;
  const lon = options.longitude ?? 77.209;
  const location = options.locationName ?? "India";
  const doFetch = options.fetchFn ?? fetch;

  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current_weather=true`;
    const res = await doFetch(url);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      current_weather?: {
        temperature?: number;
        windspeed?: number;
        weathercode?: number;
      };
    };
    const cw = data.current_weather;
    if (!cw || typeof cw.temperature !== "number") return null;

    const code = Number(cw.weathercode ?? 0);
    return {
      location,
      temperatureC: cw.temperature,
      windSpeedKmh: Number(cw.windspeed ?? 0),
      weatherCode: code,
      condition: WMO_CODES[code] ?? "Variable weather",
    };
  } catch {
    return null;
  }
}

/**
 * Generates an instant Laptop Doctor health check (RAM, uptime, active apps, advice).
 */
export async function getLaptopDoctorReport(
  windowsOverride?: VisibleWindowInfo[]
): Promise<LaptopDoctorReport> {
  const ram = getRamSnapshot();
  const cpuCores = os.cpus()?.length || 4;
  const uptimeHours = Math.round((os.uptime() / 3600) * 10) / 10;
  const windows = windowsOverride ?? (await listVisibleWindows());

  const appCounts = new Map<string, number>();
  for (const w of windows) {
    const name = w.processName || "app";
    appCounts.set(name, (appCounts.get(name) ?? 0) + 1);
  }
  const topApps = Array.from(appCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, cnt]) => (cnt > 1 ? `${name} (${cnt})` : name));

  let advice = "Laptop health ekdum mast hai bro — parallel AI tasks smoothly chal sakte hain!";
  if (ram.status === "critical") {
    advice = `RAM critical hai (${ram.freeMb} MB free) — unused Chrome tabs band kar lo, main parallel workers 1 pe limit kar raha hu.`;
  } else if (ram.status === "tight") {
    advice = `RAM thodi tight hai (${ram.freeMb} MB free) — heavy tabs band karoge to AI aur fast chalega.`;
  }

  return {
    ram,
    cpuCores,
    uptimeHours,
    openWindowCount: windows.length,
    topApps,
    advice,
  };
}
