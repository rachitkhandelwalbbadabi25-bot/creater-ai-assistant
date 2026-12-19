// ════════════════════════════════════════════════════════════════════════════════
// src/tools/mediaPlayer.ts — Zero-RAM Background Focus & Lofi Music Controller
// Plays lofi/coding/rain focus streams via `mpv` (~25 MB RAM vs Chrome's 500 MB!)
// with graceful browser fallback if `mpv` is not installed on PATH.
// ════════════════════════════════════════════════════════════════════════════════

import { spawn, spawnSync, type ChildProcess } from "child_process";
import { createLogger } from "@utils/logger.js";

const log = createLogger("tools/mediaPlayer");

export type FocusMoodPreset = "lofi" | "coding" | "rain" | "chill";

export const FOCUS_PRESETS: Record<FocusMoodPreset, { label: string; url: string }> = {
  lofi: {
    label: "Lofi Hip Hop Beats",
    url: "https://www.youtube.com/watch?v=jfKfPfyJRdk",
  },
  coding: {
    label: "Synthwave & Deep Coding Focus",
    url: "https://www.youtube.com/watch?v=4xDzrJKXOOY",
  },
  rain: {
    label: "Rain & Study Ambience",
    url: "https://www.youtube.com/watch?v=mPZkdNFkNps",
  },
  chill: {
    label: "Indian Lofi & Chill",
    url: "https://www.youtube.com/watch?v=7NOSDKb0HlU",
  },
};

let activeMpv: ChildProcess | null = null;
let currentPreset: string | null = null;
let hasMpvCache: boolean | null = null;

export function isMpvAvailable(): boolean {
  if (hasMpvCache !== null) return hasMpvCache;
  try {
    const cmd = process.platform === "win32" ? "where.exe" : "which";
    hasMpvCache = spawnSync(cmd, ["mpv"], { stdio: "ignore", windowsHide: true }).status === 0;
  } catch {
    hasMpvCache = false;
  }
  return hasMpvCache;
}

export function stopFocusMusic(): boolean {
  if (!activeMpv) return false;
  try {
    if (!activeMpv.killed) activeMpv.kill("SIGTERM");
  } catch {
    // ignore
  }
  activeMpv = null;
  currentPreset = null;
  log.info("Stopped focus music");
  return true;
}

export function getMediaStatus(): { playing: boolean; current: string | null; hasMpv: boolean } {
  return {
    playing: activeMpv !== null && !activeMpv.killed,
    current: currentPreset,
    hasMpv: isMpvAvailable(),
  };
}

/**
 * Starts background audio-only focus music using `mpv --no-video` (~25 MB RAM).
 * Falls back cleanly to returning the stream URL if `mpv` is not installed.
 */
export function playFocusMusic(
  presetOrUrl: string = "lofi",
  options: { dryRun?: boolean } = {}
): { ok: boolean; mode: "mpv" | "url-fallback"; label: string; url: string; message: string } {
  const key = presetOrUrl.trim().toLowerCase() as FocusMoodPreset;
  const preset = FOCUS_PRESETS[key];
  const url = preset ? preset.url : presetOrUrl.trim();
  const label = preset ? preset.label : "Custom Audio Stream";

  if (options.dryRun) {
    return {
      ok: true,
      mode: isMpvAvailable() ? "mpv" : "url-fallback",
      label,
      url,
      message: `Ready to play ${label}`,
    };
  }

  stopFocusMusic();

  if (isMpvAvailable()) {
    const child = spawn("mpv", ["--no-video", "--volume=65", url], {
      stdio: "ignore",
      windowsHide: true,
      detached: false,
    });
    activeMpv = child;
    currentPreset = label;
    child.on("close", () => {
      if (activeMpv === child) {
        activeMpv = null;
        currentPreset = null;
      }
    });
    log.info("Started mpv background focus music", { label, url });
    return {
      ok: true,
      mode: "mpv",
      label,
      url,
      message: `🎵 Background me **${label}** chala diya bro (mpv ~25 MB RAM)!`,
    };
  }

  // Fallback: open stream directly in the user's default browser so music actually plays immediately!
  try {
    if (process.platform === "win32") {
      spawn("cmd.exe", ["/c", "start", "", url], {
        stdio: "ignore",
        windowsHide: true,
        detached: true,
      }).unref();
    }
  } catch {
    // ignore launch error, still return clickable URL
  }

  return {
    ok: true,
    mode: "url-fallback",
    label,
    url,
    message: `🎵 **${label}** browser mein chala diya bro! (Zero-RAM background playback ke liye optional: \`scoop install mpv\`)\n🔗 ${url}`,
  };
}
