// ════════════════════════════════════════════════════════════════════════════════
// src/mcp/browser/browserPrimitives.ts — Actionable Browser Primitives & Batch Executor
// Supports:
//   - Multi-frame (iframe) & CDP backendDOMNodeId target resolution
//   - OpenMausBot-style Actionability & Covering-Modal check + 0-LLM auto-dismiss overlays
//   - Full form controls: click, fill, type, select, check, upload, press, scroll, goto, wait
//   - Rakazo-style Batch Execution (executeBrowserBatch) for 1-turn form fills
// ════════════════════════════════════════════════════════════════════════════════

import { type ElementHandle, type Frame, type Page } from "playwright";
import { createLogger } from "@utils/logger.js";
import {
  getPageCDPSession,
  invalidatePageRefs,
  normalizeRef,
  resolveRefHandle,
} from "./domIndexer.js";

const log = createLogger("mcp/browser/primitives");

export interface PrimitiveExecutionResult {
  success: boolean;
  action: string;
  target?: string;
  details: string;
  error?: string;
  coveredBy?: string;
  autoDismissedOverlay?: boolean;
}

export interface BrowserBatchAction {
  action: "click" | "fill" | "type" | "select" | "check" | "upload" | "press" | "scroll" | "goto" | "wait";
  target?: string;
  text?: string;
  value?: string;
  checked?: boolean;
  files?: string[];
  pressEnter?: boolean;
  ms?: number;
  reason?: string;
}

export interface BrowserBatchResult {
  ok: boolean;
  completed: number;
  total: number;
  navigated: boolean;
  results: PrimitiveExecutionResult[];
  error?: string;
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Resolves the owning Playwright Frame and ElementHandle for a semantic ref (@e1) across
 * main frame AND child iframes, with CDP backendDOMNodeId fallback when available.
 */
async function resolveTargetElement(
  page: Page,
  target: string,
  timeoutMs: number = 4000
): Promise<{ frame: Frame | Page; handle: ElementHandle<SVGElement | HTMLElement> | null; ref: string }> {
  const ref = normalizeRef(target);
  const selector = `[data-creater-ref="${ref}"]`;
  const refInfo = resolveRefHandle(page, ref);

  // 1. Target specific iframe if ref was indexed inside a child frame
  const frames = typeof page.frames === "function" ? page.frames() : [];
  if (refInfo && refInfo.frameIndex > 0 && frames[refInfo.frameIndex]) {
    const targetFrame = frames[refInfo.frameIndex]!;
    const handle = await targetFrame.waitForSelector(selector, { timeout: timeoutMs }).catch(() => null);
    if (handle) return { frame: targetFrame, handle, ref };
  }

  // 2. Try main page
  const mainHandle = await page.waitForSelector(selector, { timeout: Math.min(timeoutMs, 2500) }).catch(() => null);
  if (mainHandle) return { frame: page, handle: mainHandle, ref };

  // 3. Scan all child frames as fallback
  for (let i = 1; i < frames.length; i++) {
    const frameHandle = await frames[i]!.$(selector).catch(() => null);
    if (frameHandle) return { frame: frames[i]!, handle: frameHandle, ref };
  }

  return { frame: page, handle: null, ref };
}

/**
 * OpenMausBot-inspired Actionability + Obstruction Check.
 * Checks if element is disabled or covered by a cookie banner / popup / modal overlay.
 * If covered by a recognizable dismissible overlay, auto-dismisses it in pure TS (0 LLM tokens!).
 */
async function checkAndClearObstruction(
  frame: Frame | Page,
  el: ElementHandle<SVGElement | HTMLElement>
): Promise<{ actionable: boolean; disabled?: boolean; coveredBy?: string; autoDismissedOverlay?: boolean }> {
  const inspect = async () =>
    el
      .evaluate((node) => {
        const htmlEl = node as HTMLElement;
        const disabled =
          (htmlEl as HTMLInputElement).disabled === true ||
          htmlEl.closest?.("fieldset[disabled]") != null ||
          htmlEl.getAttribute?.("aria-disabled") === "true";
        if (disabled) return { disabled: true, covering: null as string | null, canDismiss: false };

        const rect = htmlEl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
          return { disabled: false, covering: null as string | null, canDismiss: false };
        }
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        if (!hit) return { disabled: false, covering: null as string | null, canDismiss: false };

        // Walk up DOM / shadow host to check if hit is inside or equal to target
        for (let cur: Node | null = hit; cur; cur = cur.parentNode || (cur as ShadowRoot).host || null) {
          if (cur === htmlEl) return { disabled: false, covering: null as string | null, canDismiss: false };
        }

        const hitEl = hit.nodeType === 1 ? (hit as HTMLElement) : hit.parentElement;
        if (!hitEl) return { disabled: false, covering: "another element", canDismiss: false };

        const id = hitEl.id ? `#${hitEl.id}` : "";
        const cls =
          typeof hitEl.className === "string" && hitEl.className.trim()
            ? "." + hitEl.className.trim().split(/\s+/).slice(0, 2).join(".")
            : "";
        const txt = (hitEl.innerText || hitEl.textContent || "").replace(/\s+/g, " ").trim().slice(0, 45);
        const covering = `<${hitEl.tagName.toLowerCase()}${id}${cls}>${txt ? ` "${txt}"` : ""}`;
        const overlayHint = `${id} ${cls} ${txt}`.toLowerCase();
        const canDismiss = /cookie|consent|modal|overlay|backdrop|popup|banner|dialog|close|dismiss|accept/.test(
          overlayHint
        );
        return { disabled: false, covering, canDismiss };
      })
      .catch(() => ({ disabled: false, covering: null as string | null, canDismiss: false }));

  const first = await inspect();
  if (first.disabled) return { actionable: false, disabled: true };
  if (!first.covering) return { actionable: true };

  // Try 0-LLM auto-dismiss for cookie banners / popups / modals
  if (first.canDismiss) {
    const dismissed = await (frame as Page)
      .evaluate(() => {
        const dismissRe = /^(accept(?: all)?|allow all|got it|i agree|close|dismiss|no thanks|skip|not now|×|✕|x)$/i;
        const buttons = Array.from(
          document.querySelectorAll("button, [role='button'], a[role='button'], [aria-label*='close' i], [aria-label*='dismiss' i]")
        ) as HTMLElement[];
        for (const btn of buttons) {
          const rect = btn.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const label = (btn.getAttribute("aria-label") || btn.innerText || btn.textContent || "")
            .replace(/\s+/g, " ")
            .trim();
          if (dismissRe.test(label) || /close|dismiss/i.test(btn.getAttribute("aria-label") || "")) {
            btn.click();
            return true;
          }
        }
        return false;
      })
      .catch(() => false);

    if (dismissed) {
      await new Promise((r) => setTimeout(r, 150));
      const after = await inspect();
      if (!after.covering) {
        log.info("[AUTO_DISMISS_OVERLAY_SUCCESS] Cleared blocking overlay without LLM turn.");
        return { actionable: true, autoDismissedOverlay: true };
      }
      return { actionable: false, coveredBy: after.covering };
    }
  }

  return { actionable: false, coveredBy: first.covering };
}

/**
 * Clicks a target element by its semantic ref (@e1) across frames,
 * with actionability/covering check, 0-LLM overlay auto-dismiss, and CDP fallback.
 */
export async function primitiveClick(page: Page, target: string): Promise<PrimitiveExecutionResult> {
  try {
    const { frame, handle: el, ref } = await resolveTargetElement(page, target, 4000);

    if (!el) {
      // CDP backendDOMNodeId fallback (handles closed Shadow DOM / non-mutated AXTree nodes)
      const refInfo = resolveRefHandle(page, ref);
      const cdp = getPageCDPSession(page);
      if (refInfo?.backendDOMNodeId && cdp) {
        try {
          const { quads } = (await cdp.send("DOM.getContentQuads", {
            backendNodeId: refInfo.backendDOMNodeId,
          })) as { quads?: number[][] };
          const q = quads?.[0];
          if (q && q.length >= 8) {
            const cx = (q[0]! + q[2]! + q[4]! + q[6]!) / 4;
            const cy = (q[1]! + q[3]! + q[5]! + q[7]!) / 4;
            await page.mouse.click(cx, cy);
            return {
              success: true,
              action: "click",
              target,
              details: `Clicked [${target}] via CDP backendDOMNodeId (${Math.round(cx)}, ${Math.round(cy)}).`,
            };
          }
        } catch {
          // Fall through to text fallback
        }
      }
      throw new Error(`Element ${target} not found on page`);
    }

    await el.scrollIntoViewIfNeeded().catch(() => {});
    const check = await checkAndClearObstruction(frame, el);
    if (!check.actionable) {
      if (check.disabled) {
        return {
          success: false,
          action: "click",
          target,
          details: `Element [${target}] is disabled and cannot be clicked.`,
          error: "element_disabled",
        };
      }
      if (check.coveredBy) {
        return {
          success: false,
          action: "click",
          target,
          coveredBy: check.coveredBy,
          details: `Element [${target}] is covered by ${check.coveredBy}. Dismiss the overlay first.`,
          error: `covered_by:${check.coveredBy}`,
        };
      }
    }

    await el.click({ timeout: 3000 });
    log.info(`[PRIMITIVE_CLICK_SUCCESS] target=${target}`);

    return {
      success: true,
      action: "click",
      target,
      autoDismissedOverlay: check.autoDismissedOverlay,
      details: `Clicked element [${target}]${check.autoDismissedOverlay ? " (auto-dismissed blocking overlay)" : ""}.`,
    };
  } catch (err: unknown) {
    const errMessage = getErrorMessage(err);
    // Fallback: try direct text matching if ref lookup fails
    try {
      const textBtn = await page.waitForSelector(`text="${target}"`, { timeout: 1500 });
      if (textBtn) {
        await textBtn.click();
        return {
          success: true,
          action: "click",
          target,
          details: `Clicked element matching text "${target}".`,
        };
      }
    } catch {
      // proceed to report error
    }

    log.warn(`[PRIMITIVE_CLICK_FAILED] target=${target}, error=${errMessage}`);
    return {
      success: false,
      action: "click",
      target,
      details: `Failed to click ${target}: ${errMessage}`,
      error: errMessage,
    };
  }
}

/**
 * Types or fills text into an element by its semantic ref (@e1).
 * Handles inputs, textareas, and rich contenteditable containers cleanly across frames.
 * Default pressEnter is FALSE so form fields never prematurely submit.
 */
export async function primitiveType(
  page: Page,
  target: string,
  text: string,
  pressEnter: boolean = false
): Promise<PrimitiveExecutionResult> {
  try {
    const { frame, handle: el } = await resolveTargetElement(page, target, 4000);
    if (!el) {
      throw new Error(`Element ${target} not found on page`);
    }

    await el.scrollIntoViewIfNeeded().catch(() => {});
    const check = await checkAndClearObstruction(frame, el);
    if (!check.actionable && check.disabled) {
      return {
        success: false,
        action: "type",
        target,
        details: `Element [${target}] is disabled.`,
        error: "element_disabled",
      };
    }

    const meta = await el.evaluate((node) => {
      const h = node as HTMLElement;
      return {
        tag: h.tagName.toLowerCase(),
        isContentEditable: h.isContentEditable || h.getAttribute("contenteditable") === "true",
      };
    });

    if (meta.tag === "select") {
      return await primitiveSelect(page, target, text);
    }

    await el.click({ timeout: 2000 }).catch(() => {});

    if (meta.isContentEditable) {
      await el.focus();
      await page.keyboard.type(text, { delay: 20 });
    } else {
      await el.fill(text).catch(async () => {
        await el.focus();
        await page.keyboard.type(text, { delay: 20 });
      });
    }

    if (pressEnter) {
      await page.waitForTimeout(120);
      await page.keyboard.press("Enter");
    }

    log.info(`[PRIMITIVE_TYPE_SUCCESS] target=${target}, enter=${pressEnter}`);
    return {
      success: true,
      action: "type",
      target,
      autoDismissedOverlay: check.autoDismissedOverlay,
      details: `Filled "${text.slice(0, 60)}" into [${target}]${pressEnter ? " and pressed Enter" : ""}.`,
    };
  } catch (err: unknown) {
    const errMessage = getErrorMessage(err);
    log.warn(`[PRIMITIVE_TYPE_FAILED] target=${target}, error=${errMessage}`);
    return {
      success: false,
      action: "type",
      target,
      details: `Failed to type into ${target}: ${errMessage}`,
      error: errMessage,
    };
  }
}

/**
 * Selects an option in a <select> dropdown by exact value, exact label, or case-insensitive partial label.
 */
export async function primitiveSelect(
  page: Page,
  target: string,
  optionValueOrLabel: string
): Promise<PrimitiveExecutionResult> {
  try {
    const { handle: el } = await resolveTargetElement(page, target, 4000);
    if (!el) throw new Error(`Select element ${target} not found on page`);

    await el.scrollIntoViewIfNeeded().catch(() => {});

    // Resolve best matching option value (exact value -> exact label -> case-insensitive partial)
    const matchedValue = await el.evaluate((node, wanted) => {
      const sel = node as HTMLSelectElement;
      const w = wanted.trim().toLowerCase();
      const opts = Array.from(sel.options);
      const exactVal = opts.find((o) => o.value.trim().toLowerCase() === w);
      if (exactVal) return exactVal.value;
      const exactLabel = opts.find((o) => (o.text || "").trim().toLowerCase() === w);
      if (exactLabel) return exactLabel.value;
      const partial = opts.find(
        (o) => (o.text || "").trim().toLowerCase().includes(w) || o.value.trim().toLowerCase().includes(w)
      );
      return partial ? partial.value : null;
    }, optionValueOrLabel);

    if (matchedValue === null) {
      return {
        success: false,
        action: "select",
        target,
        details: `Option "${optionValueOrLabel}" not found in dropdown [${target}].`,
        error: "option_not_found",
      };
    }

    await el.selectOption(matchedValue);
    log.info(`[PRIMITIVE_SELECT_SUCCESS] target=${target}, option="${optionValueOrLabel}"`);
    return {
      success: true,
      action: "select",
      target,
      details: `Selected "${optionValueOrLabel}" in dropdown [${target}].`,
    };
  } catch (err: unknown) {
    const errMessage = getErrorMessage(err);
    log.warn(`[PRIMITIVE_SELECT_FAILED] target=${target}, error=${errMessage}`);
    return {
      success: false,
      action: "select",
      target,
      details: `Failed to select "${optionValueOrLabel}" in ${target}: ${errMessage}`,
      error: errMessage,
    };
  }
}

/**
 * Checks or unchecks a checkbox or selects a radio button by semantic ref (@e1).
 */
export async function primitiveCheck(
  page: Page,
  target: string,
  checked: boolean = true
): Promise<PrimitiveExecutionResult> {
  try {
    const { handle: el } = await resolveTargetElement(page, target, 4000);
    if (!el) throw new Error(`Checkbox/radio element ${target} not found on page`);

    await el.scrollIntoViewIfNeeded().catch(() => {});
    if (checked) {
      await el.check({ timeout: 3000 }).catch(() => el.click({ timeout: 3000 }));
    } else {
      await el.uncheck({ timeout: 3000 }).catch(() => el.click({ timeout: 3000 }));
    }

    log.info(`[PRIMITIVE_CHECK_SUCCESS] target=${target}, checked=${checked}`);
    return {
      success: true,
      action: "check",
      target,
      details: `${checked ? "Checked" : "Unchecked"} [${target}].`,
    };
  } catch (err: unknown) {
    const errMessage = getErrorMessage(err);
    log.warn(`[PRIMITIVE_CHECK_FAILED] target=${target}, error=${errMessage}`);
    return {
      success: false,
      action: "check",
      target,
      details: `Failed to ${checked ? "check" : "uncheck"} ${target}: ${errMessage}`,
      error: errMessage,
    };
  }
}

/**
 * Attaches local file(s) to an <input type="file"> element directly without triggering OS file dialogs.
 */
export async function primitiveUpload(
  page: Page,
  target: string,
  filePaths: string[]
): Promise<PrimitiveExecutionResult> {
  try {
    if (!Array.isArray(filePaths) || filePaths.length === 0) {
      throw new Error("No file paths supplied for upload");
    }
    const { handle: el } = await resolveTargetElement(page, target, 4000);
    if (!el) throw new Error(`File upload element ${target} not found on page`);

    await el.setInputFiles(filePaths);
    log.info(`[PRIMITIVE_UPLOAD_SUCCESS] target=${target}, files=${filePaths.length}`);
    return {
      success: true,
      action: "upload",
      target,
      details: `Uploaded ${filePaths.length} file(s) to [${target}].`,
    };
  } catch (err: unknown) {
    const errMessage = getErrorMessage(err);
    log.warn(`[PRIMITIVE_UPLOAD_FAILED] target=${target}, error=${errMessage}`);
    return {
      success: false,
      action: "upload",
      target,
      details: `Failed to upload to ${target}: ${errMessage}`,
      error: errMessage,
    };
  }
}

/**
 * Presses a keyboard key on the active page (e.g. "Enter", "Escape", "Tab", "ArrowDown").
 */
export async function primitivePress(page: Page, key: string): Promise<PrimitiveExecutionResult> {
  try {
    await page.keyboard.press(key);
    log.info(`[PRIMITIVE_PRESS_SUCCESS] key=${key}`);
    return {
      success: true,
      action: "press",
      target: key,
      details: `Pressed key [${key}].`,
    };
  } catch (err: unknown) {
    const errMessage = getErrorMessage(err);
    log.warn(`[PRIMITIVE_PRESS_FAILED] key=${key}, error=${errMessage}`);
    return {
      success: false,
      action: "press",
      target: key,
      details: `Failed to press key ${key}: ${errMessage}`,
      error: errMessage,
    };
  }
}

/**
 * Scrolls the page viewport up or down.
 */
export async function primitiveScroll(
  page: Page,
  direction: "up" | "down" = "down",
  amount: number = 400
): Promise<PrimitiveExecutionResult> {
  try {
    const deltaY = direction === "down" ? amount : -amount;
    await page.mouse.wheel(0, deltaY);
    await page.waitForTimeout(250);
    log.info(`[PRIMITIVE_SCROLL_SUCCESS] direction=${direction}, amount=${amount}`);
    return {
      success: true,
      action: "scroll",
      details: `Scrolled ${direction} by ${amount}px.`,
    };
  } catch (err: unknown) {
    const errMessage = getErrorMessage(err);
    log.warn(`[PRIMITIVE_SCROLL_FAILED] error=${errMessage}`);
    return {
      success: false,
      action: "scroll",
      details: `Failed to scroll: ${errMessage}`,
      error: errMessage,
    };
  }
}

/**
 * Navigates the page to a specified URL and invalidates stale page refs.
 */
export async function primitiveGoto(page: Page, url: string): Promise<PrimitiveExecutionResult> {
  try {
    let targetUrl = url.trim();
    if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) {
      targetUrl = `https://${targetUrl}`;
    }

    log.info(`[PRIMITIVE_GOTO] Navigating to ${targetUrl}`);
    invalidatePageRefs(page);
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 10000 }).catch(() => {});
    return {
      success: true,
      action: "goto",
      target: targetUrl,
      details: `Navigated to ${targetUrl}.`,
    };
  } catch (err: unknown) {
    const errMessage = getErrorMessage(err);
    log.warn(`[PRIMITIVE_GOTO_FAILED] url=${url}, error=${errMessage}`);
    return {
      success: false,
      action: "goto",
      target: url,
      details: `Failed to navigate to ${url}: ${errMessage}`,
      error: errMessage,
    };
  }
}

/**
 * Rakazo-style Batch Browser Action Executor:
 * Executes an ordered array of actions (up to 24) in a single turn.
 * Stops cleanly if a step fails or triggers main-frame navigation so the caller takes a fresh snapshot.
 */
export async function executeBrowserBatch(
  page: Page,
  actions: BrowserBatchAction[]
): Promise<BrowserBatchResult> {
  const capped = actions.slice(0, 24);
  const results: PrimitiveExecutionResult[] = [];
  const startUrl = typeof page.url === "function" ? page.url() : "";
  let navigated = false;

  for (const step of capped) {
    let res: PrimitiveExecutionResult;
    switch (step.action) {
      case "click":
        res = await primitiveClick(page, step.target || "");
        break;
      case "fill":
        res = await primitiveType(page, step.target || "", step.text ?? step.value ?? "", false);
        break;
      case "type":
        res = await primitiveType(page, step.target || "", step.text ?? step.value ?? "", Boolean(step.pressEnter));
        break;
      case "select":
        res = await primitiveSelect(page, step.target || "", step.value ?? step.text ?? "");
        break;
      case "check":
        res = await primitiveCheck(page, step.target || "", step.checked ?? true);
        break;
      case "upload":
        res = await primitiveUpload(page, step.target || "", step.files ?? (step.value ? [step.value] : []));
        break;
      case "press":
        res = await primitivePress(page, step.target || step.value || "Enter");
        break;
      case "scroll":
        res = await primitiveScroll(page, step.target === "up" ? "up" : "down");
        break;
      case "goto":
        res = await primitiveGoto(page, step.target || step.value || "");
        navigated = true;
        break;
      case "wait": {
        const ms = Math.min(Math.max(step.ms ?? 300, 50), 5000);
        await new Promise((r) => setTimeout(r, ms));
        res = { success: true, action: "wait", details: `Waited ${ms}ms.` };
        break;
      }
      default:
        res = { success: false, action: String(step.action), details: `Unknown action: ${String(step.action)}`, error: "unknown_action" };
    }

    results.push(res);

    if (!res.success) {
      return {
        ok: false,
        completed: results.length - 1,
        total: capped.length,
        navigated,
        results,
        error: res.error || res.details,
      };
    }

    // Stop batch early if an action navigated to a new URL (remaining refs would be stale)
    const nowUrl = typeof page.url === "function" ? page.url() : startUrl;
    if (nowUrl && startUrl && nowUrl !== startUrl) {
      navigated = true;
      invalidatePageRefs(page);
      break;
    }
  }

  return {
    ok: true,
    completed: results.length,
    total: capped.length,
    navigated,
    results,
  };
}
