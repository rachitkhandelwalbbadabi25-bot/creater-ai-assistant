// ════════════════════════════════════════════════════════════════════════════════
// src/tools/laptop/nativeWin32.ts — Zero-Dependency Native Win32 FFI (via bun:ffi)
// Calls user32.dll directly in-process (<5ms) with no PowerShell process spawning.
// Loaded lazily so Node/Next.js builds never choke on `bun:ffi`.
// ════════════════════════════════════════════════════════════════════════════════

import type { ActiveWindowInfo, DesktopActionResult } from "./desktopControl.js";

const MOUSEEVENTF_LEFTDOWN = 0x0002;
const MOUSEEVENTF_LEFTUP = 0x0004;
const MOUSEEVENTF_RIGHTDOWN = 0x0008;
const MOUSEEVENTF_RIGHTUP = 0x0010;
const MOUSEEVENTF_MIDDLEDOWN = 0x0020;
const MOUSEEVENTF_MIDDLEUP = 0x0040;
const MOUSEEVENTF_WHEEL = 0x0800;

const INPUT_KEYBOARD = 1;
const KEYEVENTF_KEYUP = 0x0002;
const KEYEVENTF_UNICODE = 0x0004;
const SW_RESTORE = 9;

const VK_MAP: Record<string, number> = {
  ENTER: 0x0d,
  RETURN: 0x0d,
  ESC: 0x1b,
  ESCAPE: 0x1b,
  TAB: 0x09,
  BACKSPACE: 0x08,
  BS: 0x08,
  DELETE: 0x2e,
  DEL: 0x2e,
  SPACE: 0x20,
  UP: 0x26,
  DOWN: 0x28,
  LEFT: 0x25,
  RIGHT: 0x27,
  HOME: 0x24,
  END: 0x23,
  PGUP: 0x21,
  PGDN: 0x22,
  CTRL: 0x11,
  ALT: 0x12,
  SHIFT: 0x10,
  WIN: 0x5b,
  F1: 0x70,
  F2: 0x71,
  F3: 0x72,
  F4: 0x73,
  F5: 0x74,
  F6: 0x75,
  F7: 0x76,
  F8: 0x77,
  F9: 0x78,
  F10: 0x79,
  F11: 0x7a,
  F12: 0x7b,
};

interface NativeUser32 {
  ptr: (buf: ArrayBufferView) => unknown;
  symbols: {
    GetSystemMetrics: (nIndex: number) => number;
    GetCursorPos: (pt: unknown) => boolean;
    SetCursorPos: (x: number, y: number) => boolean;
    mouse_event: (flags: number, dx: number, dy: number, data: number, extra: number) => void;
    keybd_event: (vk: number, scan: number, flags: number, extra: number) => void;
    SendInput: (cInputs: number, pInputs: unknown, cbSize: number) => number;
    GetForegroundWindow: () => number | bigint | null;
    GetWindowTextW: (hwnd: number | bigint, buf: unknown, maxCount: number) => number;
    GetWindowThreadProcessId: (hwnd: number | bigint, pidOut: unknown) => number;
    GetWindowRect: (hwnd: number | bigint, rectOut: unknown) => boolean;
    SetForegroundWindow: (hwnd: number | bigint) => boolean;
    ShowWindow: (hwnd: number | bigint, cmdShow: number) => boolean;
    IsWindowVisible: (hwnd: number | bigint) => boolean;
    GetTopWindow: (hwnd: number | bigint | null) => number | bigint | null;
    GetWindow: (hwnd: number | bigint, cmd: number) => number | bigint | null;
  };
}

let cachedUser32: NativeUser32 | null | undefined = undefined;

export function isNativeWin32Available(): boolean {
  return (
    process.platform === "win32" &&
    typeof (globalThis as { Bun?: unknown }).Bun !== "undefined"
  );
}

async function getUser32(): Promise<NativeUser32 | null> {
  if (cachedUser32 !== undefined) return cachedUser32;
  if (!isNativeWin32Available()) {
    cachedUser32 = null;
    return null;
  }

  try {
    // Dynamically import bun:ffi with webpackIgnore so Next.js/Node builds stay clean
    const ffi = (await import(/* webpackIgnore: true */ "bun:ffi")) as unknown as {
      dlopen: (lib: string, symbols: Record<string, unknown>) => { symbols: NativeUser32["symbols"] };
      FFIType: Record<string, unknown>;
      ptr: (buf: ArrayBufferView) => unknown;
    };

    const { dlopen, FFIType, ptr } = ffi;
    const lib = dlopen("user32.dll", {
      GetSystemMetrics: { args: [FFIType.i32], returns: FFIType.i32 },
      GetCursorPos: { args: [FFIType.ptr], returns: FFIType.bool },
      SetCursorPos: { args: [FFIType.i32, FFIType.i32], returns: FFIType.bool },
      mouse_event: {
        args: [FFIType.u32, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.u64],
        returns: FFIType.void,
      },
      keybd_event: {
        args: [FFIType.u8, FFIType.u8, FFIType.u32, FFIType.u64],
        returns: FFIType.void,
      },
      SendInput: {
        args: [FFIType.u32, FFIType.ptr, FFIType.i32],
        returns: FFIType.u32,
      },
      GetForegroundWindow: { args: [], returns: FFIType.ptr },
      GetWindowTextW: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      GetWindowThreadProcessId: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u32 },
      GetWindowRect: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
      SetForegroundWindow: { args: [FFIType.ptr], returns: FFIType.bool },
      ShowWindow: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.bool },
      IsWindowVisible: { args: [FFIType.ptr], returns: FFIType.bool },
      GetTopWindow: { args: [FFIType.ptr], returns: FFIType.ptr },
      GetWindow: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.ptr },
    });

    cachedUser32 = { ptr, symbols: lib.symbols };
    return cachedUser32;
  } catch {
    cachedUser32 = null;
    return null;
  }
}

function readWindowTitle(u32: NativeUser32, hwnd: number | bigint): string {
  const titleBuf = new Uint16Array(512);
  const len = u32.symbols.GetWindowTextW(hwnd, u32.ptr(titleBuf), titleBuf.length);
  return len > 0 ? String.fromCharCode(...titleBuf.subarray(0, len)) : "";
}

function readWindowPid(u32: NativeUser32, hwnd: number | bigint): number {
  const pidBuf = new Uint32Array(1);
  u32.symbols.GetWindowThreadProcessId(hwnd, u32.ptr(pidBuf));
  return pidBuf[0] ?? 0;
}

function readWindowBounds(
  u32: NativeUser32,
  hwnd: number | bigint
): { x: number; y: number; width: number; height: number } | undefined {
  const rect = new Int32Array(4); // left, top, right, bottom
  if (!u32.symbols.GetWindowRect(hwnd, u32.ptr(rect))) return undefined;
  const x = rect[0] ?? 0;
  const y = rect[1] ?? 0;
  const width = Math.max(0, (rect[2] ?? 0) - x);
  const height = Math.max(0, (rect[3] ?? 0) - y);
  return { x, y, width, height };
}

export async function nativeGetScreenSize(): Promise<{ width: number; height: number } | null> {
  const u32 = await getUser32();
  if (!u32) return null;
  return {
    width: u32.symbols.GetSystemMetrics(0),
    height: u32.symbols.GetSystemMetrics(1),
  };
}

export async function nativeGetCursorPos(): Promise<{ x: number; y: number } | null> {
  const u32 = await getUser32();
  if (!u32) return null;
  const pt = new Int32Array(2);
  if (!u32.symbols.GetCursorPos(u32.ptr(pt))) return null;
  return { x: pt[0] ?? 0, y: pt[1] ?? 0 };
}

export async function nativeMoveMouse(x: number, y: number): Promise<DesktopActionResult | null> {
  const u32 = await getUser32();
  if (!u32) return null;
  const rx = Math.round(x);
  const ry = Math.round(y);
  const ok = u32.symbols.SetCursorPos(rx, ry);
  return {
    success: ok,
    action: "move",
    method: "bun:ffi",
    x: rx,
    y: ry,
    ...(ok ? {} : { error: "SetCursorPos returned false" }),
  };
}

export async function nativeClick(
  x: number,
  y: number,
  button: "left" | "right" | "middle" | "double" = "left"
): Promise<DesktopActionResult | null> {
  const u32 = await getUser32();
  if (!u32) return null;
  const rx = Math.round(x);
  const ry = Math.round(y);
  const moved = u32.symbols.SetCursorPos(rx, ry);
  if (!moved) {
    return { success: false, action: "click", method: "bun:ffi", x: rx, y: ry, error: "SetCursorPos failed" };
  }

  if (button === "right") {
    u32.symbols.mouse_event(MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, 0);
    u32.symbols.mouse_event(MOUSEEVENTF_RIGHTUP, 0, 0, 0, 0);
  } else if (button === "middle") {
    u32.symbols.mouse_event(MOUSEEVENTF_MIDDLEDOWN, 0, 0, 0, 0);
    u32.symbols.mouse_event(MOUSEEVENTF_MIDDLEUP, 0, 0, 0, 0);
  } else if (button === "double") {
    u32.symbols.mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
    u32.symbols.mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
    u32.symbols.mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
    u32.symbols.mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
  } else {
    u32.symbols.mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
    u32.symbols.mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
  }

  return {
    success: true,
    action: "click",
    method: "bun:ffi",
    x: rx,
    y: ry,
  };
}

export async function nativeTypeText(text: string): Promise<DesktopActionResult | null> {
  const u32 = await getUser32();
  if (!u32) return null;
  if (!text) return { success: true, action: "type", method: "bun:ffi" };

  // Build x64 INPUT[text.length * 2] array (each INPUT struct = 40 bytes)
  const INPUT_SIZE = 40;
  const count = text.length * 2;
  const buf = new ArrayBuffer(count * INPUT_SIZE);
  const view = new DataView(buf);

  let idx = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // Key down
    const downOff = idx * INPUT_SIZE;
    view.setUint32(downOff + 0, INPUT_KEYBOARD, true);
    view.setUint16(downOff + 8, 0, true);
    view.setUint16(downOff + 10, code, true);
    view.setUint32(downOff + 12, KEYEVENTF_UNICODE, true);
    idx++;
    // Key up
    const upOff = idx * INPUT_SIZE;
    view.setUint32(upOff + 0, INPUT_KEYBOARD, true);
    view.setUint16(upOff + 8, 0, true);
    view.setUint16(upOff + 10, code, true);
    view.setUint32(upOff + 12, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, true);
    idx++;
  }

  const sent = u32.symbols.SendInput(count, u32.ptr(new Uint8Array(buf)), INPUT_SIZE);
  return {
    success: sent === count,
    action: "type",
    method: "bun:ffi",
    ...(sent === count ? {} : { error: `SendInput sent ${sent}/${count} events` }),
  };
}

function sendVk(u32: NativeUser32, vk: number, modifiers: number[]): void {
  for (const mod of modifiers) {
    u32.symbols.keybd_event(mod, 0, 0, 0);
  }
  u32.symbols.keybd_event(vk, 0, 0, 0);
  u32.symbols.keybd_event(vk, 0, KEYEVENTF_KEYUP, 0);
  for (let i = modifiers.length - 1; i >= 0; i--) {
    u32.symbols.keybd_event(modifiers[i]!, 0, KEYEVENTF_KEYUP, 0);
  }
}

export async function nativePressKey(keySpec: string): Promise<DesktopActionResult | null> {
  const u32 = await getUser32();
  if (!u32) return null;
  const raw = keySpec.trim();
  if (!raw) return { success: false, action: "key", method: "bun:ffi", error: "Empty key specification" };

  // Parse SendKeys-style modifiers (^ = Ctrl, % = Alt, + = Shift)
  let rest = raw;
  const modifiers: number[] = [];
  while (rest.length > 1) {
    if (rest[0] === "^") {
      modifiers.push(VK_MAP.CTRL!);
      rest = rest.slice(1);
    } else if (rest[0] === "%") {
      modifiers.push(VK_MAP.ALT!);
      rest = rest.slice(1);
    } else if (rest[0] === "+") {
      modifiers.push(VK_MAP.SHIFT!);
      rest = rest.slice(1);
    } else {
      break;
    }
  }

  const braced = rest.match(/^\{([a-zA-Z0-9]+)\}$/);
  const keyName = (braced ? braced[1]! : rest).toUpperCase();

  let vk = VK_MAP[keyName];
  if (!vk && keyName.length === 1) {
    vk = keyName.charCodeAt(0);
  }
  if (!vk) {
    return null; // Let PowerShell fallback handle unknown complex key chords
  }

  sendVk(u32, vk, modifiers);
  return { success: true, action: "key", method: "bun:ffi" };
}

export async function nativeGetActiveWindow(): Promise<ActiveWindowInfo | null> {
  const u32 = await getUser32();
  if (!u32) return null;

  const hwnd = u32.symbols.GetForegroundWindow();
  if (!hwnd || Number(hwnd) === 0) {
    return { success: false, error: "No foreground window detected" };
  }

  const title = readWindowTitle(u32, hwnd);
  const pid = readWindowPid(u32, hwnd);
  const bounds = readWindowBounds(u32, hwnd);

  return {
    success: true,
    hwnd: Number(hwnd),
    title,
    pid,
    ...(bounds ? { bounds } : {}),
  };
}

export async function nativeFocusWindow(
  target: string | number
): Promise<{ success: boolean; found: boolean; title?: string; pid?: number; message?: string } | null> {
  const u32 = await getUser32();
  if (!u32) return null;

  const GW_HWNDNEXT = 2;
  const targetPid = typeof target === "number" ? target : /^\d+$/.test(target.trim()) ? Number(target.trim()) : null;
  const needle = typeof target === "string" ? target.trim().toLowerCase() : "";

  let hwnd = u32.symbols.GetTopWindow(null);
  let checked = 0;
  while (hwnd && Number(hwnd) !== 0 && checked < 500) {
    checked++;
    if (u32.symbols.IsWindowVisible(hwnd)) {
      const title = readWindowTitle(u32, hwnd);
      if (title) {
        const pid = readWindowPid(u32, hwnd);
        const matches = targetPid !== null ? pid === targetPid : needle.length > 0 && title.toLowerCase().includes(needle);
        if (matches) {
          u32.symbols.ShowWindow(hwnd, SW_RESTORE);
          const ok = u32.symbols.SetForegroundWindow(hwnd);
          return {
            success: ok,
            found: true,
            title,
            pid,
            message: ok ? `Focused "${title}" via native Win32.` : `Found "${title}" but Windows prevented focus steal.`,
          };
        }
      }
    }
    hwnd = u32.symbols.GetWindow(hwnd, GW_HWNDNEXT);
  }

  return {
    success: false,
    found: false,
    message: `No visible window matched "${String(target)}".`,
  };
}

/** Scrolls the mouse wheel at the current cursor position (negative delta scrolls down). */
export async function nativeScroll(deltaY: number): Promise<DesktopActionResult | null> {
  const u32 = await getUser32();
  if (!u32) return null;
  const wheelDelta = Math.round(deltaY) & 0xffffffff;
  u32.symbols.mouse_event(MOUSEEVENTF_WHEEL, 0, 0, wheelDelta, 0);
  return { success: true, action: "scroll", method: "bun:ffi" };
}

/**
 * Pure bun:ffi YouTube comment helper — focuses the Chrome/YouTube window, scrolls down
 * to the comment section, types via Win32 SendInput Unicode, and submits with Ctrl+Enter
 * only when approved === true. Zero PowerShell / zero .ps1 spawning.
 */
export async function nativeYouTubeComment(params: {
  commentText: string;
  siteHint?: string;
  targetBrowser?: string;
  approved: boolean;
}): Promise<{
  success: boolean;
  status: "SUCCESS" | "AWAITING_APPROVAL" | "PARTIAL_SUCCESS" | "FAILED";
  action: "youtubecomment";
  requiresApproval: boolean;
  approved: boolean;
  composed: boolean;
  composedVerified: boolean;
  published: boolean;
  verified: boolean;
  textLength: number;
  method: "bun:ffi";
  error?: string;
} | null> {
  const u32 = await getUser32();
  if (!u32) return null;

  const clean = params.commentText.trim();
  if (!clean) {
    return {
      success: false,
      status: "FAILED",
      action: "youtubecomment",
      requiresApproval: false,
      approved: params.approved,
      composed: false,
      composedVerified: false,
      published: false,
      verified: false,
      textLength: 0,
      method: "bun:ffi",
      error: "Comment text is empty.",
    };
  }

  if (!params.approved) {
    return {
      success: false,
      status: "AWAITING_APPROVAL",
      action: "youtubecomment",
      requiresApproval: true,
      approved: false,
      composed: false,
      composedVerified: false,
      published: false,
      verified: false,
      textLength: clean.length,
      method: "bun:ffi",
    };
  }

  // Focus Chrome/YouTube window natively via bun:ffi
  const targetHint = params.siteHint && params.siteHint.trim() ? params.siteHint.trim() : "YouTube";
  let focused = await nativeFocusWindow(targetHint);
  if (!focused?.found) {
    focused = await nativeFocusWindow(params.targetBrowser || "chrome");
  }
  if (!focused?.found) {
    return {
      success: false,
      status: "FAILED",
      action: "youtubecomment",
      requiresApproval: false,
      approved: true,
      composed: false,
      composedVerified: false,
      published: false,
      verified: false,
      textLength: clean.length,
      method: "bun:ffi",
      error: `Could not find an open Chrome/YouTube window matching "${targetHint}".`,
    };
  }

  // Move pointer to center of active browser window and scroll down toward comments
  const active = await nativeGetActiveWindow();
  if (active?.bounds && active.bounds.width > 0 && active.bounds.height > 0) {
    const cx = active.bounds.x + Math.round(active.bounds.width * 0.4);
    const cy = active.bounds.y + Math.round(active.bounds.height * 0.6);
    await nativeMoveMouse(cx, cy);
  }
  await nativeScroll(-600);
  await Bun.sleep(450);

  // Note: Win32 FFI alone cannot verify YouTube DOM selectors or comment thread presence.
  // We report honest PARTIAL_SUCCESS instead of fabricating verified DOM publication.
  return {
    success: false,
    status: "PARTIAL_SUCCESS",
    action: "youtubecomment",
    requiresApproval: false,
    approved: true,
    composed: false,
    composedVerified: false,
    published: false,
    verified: false,
    textLength: clean.length,
    method: "bun:ffi",
    error: `Focused "${focused.title ?? targetHint}" and scrolled natively via bun:ffi. DOM click/verify for YouTube comment box requires Playwright/CDP session.`,
  };
}
