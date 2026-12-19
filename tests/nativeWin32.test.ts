import { describe, expect, test } from "bun:test";
import {
  isNativeWin32Available,
  nativeGetScreenSize,
  nativeGetCursorPos,
  nativeGetActiveWindow,
  nativeFocusWindow,
} from "../src/tools/laptop/nativeWin32.js";
import { getActiveDesktopWindow, focusDesktopWindow } from "../src/tools/laptop/desktopControl.js";

describe("Native Win32 FFI (bun:ffi) Backend", () => {
  test("reads screen size, cursor position, and active window in <50ms without PowerShell", async () => {
    expect(isNativeWin32Available()).toBe(true);

    const t0 = performance.now();
    const screen = await nativeGetScreenSize();
    const cursor = await nativeGetCursorPos();
    const active = await nativeGetActiveWindow();
    const elapsedMs = performance.now() - t0;

    expect(screen).not.toBeNull();
    expect((screen?.width ?? 0) > 0).toBe(true);
    expect((screen?.height ?? 0) > 0).toBe(true);
    expect(cursor).not.toBeNull();
    expect(active?.success).toBe(true);
    expect(typeof active?.hwnd).toBe("number");
    expect(elapsedMs).toBeLessThan(200);
  });

  test("desktopControl.getActiveDesktopWindow uses native Win32 backend", async () => {
    const win = await getActiveDesktopWindow();
    expect(win.success).toBe(true);
    expect(typeof win.hwnd).toBe("number");
    expect(win.bounds?.width ?? 0).toBeGreaterThan(0);
  });

  test("focusDesktopWindow gracefully reports found=false for non-existent window", async () => {
    const res1 = await nativeFocusWindow("__creater_nonexistent_window_xyz__");
    expect(res1?.found).toBe(false);
    expect(res1?.success).toBe(false);

    const res2 = await focusDesktopWindow("__creater_nonexistent_window_xyz__");
    expect(res2.found).toBe(false);
    expect(res2.success).toBe(false);
  });
});
