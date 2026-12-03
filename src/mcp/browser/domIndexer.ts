// ════════════════════════════════════════════════════════════════════════════════
// src/mcp/browser/domIndexer.ts — Hybrid CDP AXTree + Multi-Frame DOM Indexer
// Combines:
//   - OpenMausBot-style CDP Accessibility.getFullAXTree + non-mutating backendDOMNodeId RefTable
//   - Multi-frame (iframe) traversal with <label>, current value, checked, required, <select> options
//   - Suparagent-style CAPTCHA / human-challenge detector (stops infinite retry loops)
//   - Ultra-compact 1-line serializer optimized for 100% Local CPU LLM (3B/4B) token budgets
// ════════════════════════════════════════════════════════════════════════════════

import { type CDPSession, type Frame, type Page } from "playwright";

export interface IndexedElement {
  ref: string; // e.g. "@e1"
  tag: string; // e.g. "button", "input", "select", "a"
  role: string; // e.g. "button", "textbox", "combobox", "checkbox", "link"
  name: string; // semantic label, aria-label, placeholder, title, or text
  placeholder?: string;
  type?: string;
  value?: string;
  checked?: boolean;
  required?: boolean;
  disabled?: boolean;
  options?: string[]; // dropdown options for <select>
  href?: string;
  isContentEditable?: boolean;
  frameUrl?: string;
  frameIndex?: number;
  backendDOMNodeId?: number;
  score?: number;
}

export interface PageChallengeInfo {
  detected: boolean;
  kind?: "captcha_frame" | "challenge_title";
  reason?: string;
}

export interface DomSnapshot {
  url: string;
  title: string;
  elements: IndexedElement[];
  formattedTree: string;
  compactTree: string;
  challenge: PageChallengeInfo;
  source: "cdp_axtree" | "dom_frames";
}

export interface RefHandle {
  ref: string; // normalized "e1"
  frameIndex: number;
  frameUrl?: string;
  backendDOMNodeId?: number;
  domIndex?: number;
  role: string;
  name: string;
  tag: string;
}

// ─── Non-Mutating Per-Page RefTable (WeakMap prevents memory leaks) ──────────────

interface PageRefState {
  counter: number;
  byRef: Map<string, RefHandle>;
  byBackendNodeId: Map<number, string>;
  cdpSession?: CDPSession | null;
}

const pageRefStates = new WeakMap<Page, PageRefState>();

function getPageRefState(page: Page): PageRefState {
  let state = pageRefStates.get(page);
  if (!state) {
    state = {
      counter: 0,
      byRef: new Map(),
      byBackendNodeId: new Map(),
      cdpSession: undefined,
    };
    pageRefStates.set(page, state);
  }
  return state;
}

export function normalizeRef(ref: string): string {
  return ref.replace(/^@/, "").trim();
}

export function resolveRefHandle(page: Page, ref: string): RefHandle | undefined {
  const state = pageRefStates.get(page);
  if (!state) return undefined;
  return state.byRef.get(normalizeRef(ref));
}

export function getPageCDPSession(page: Page): CDPSession | null {
  return pageRefStates.get(page)?.cdpSession ?? null;
}

export function invalidatePageRefs(page: Page): void {
  const state = pageRefStates.get(page);
  if (!state) return;
  state.byRef.clear();
  state.byBackendNodeId.clear();
}

// ─── Suparagent-Style CAPTCHA / Challenge Detection ──────────────────────────────

const CHALLENGE_FRAME_RE =
  /recaptcha|hcaptcha|challenges\.cloudflare\.com|arkoselabs|funcaptcha/i;
const INVISIBLE_FRAME_RE = /size=invisible|checkbox-invisible/i;
const CHALLENGE_TITLE_RE =
  /^\s*(just a moment|attention required|access denied|verify you are human|are you a robot|security check|pardon our interruption|checking your browser)/i;

export function detectChallengeFromMeta(title: string, frameUrls: string[]): PageChallengeInfo {
  if (CHALLENGE_TITLE_RE.test(title || "")) {
    return {
      detected: true,
      kind: "challenge_title",
      reason: `Challenge/bot-check title detected ("${title.trim()}"). Ask the user to take control.`,
    };
  }
  for (const frameUrl of frameUrls) {
    if (CHALLENGE_FRAME_RE.test(frameUrl) && !INVISIBLE_FRAME_RE.test(frameUrl)) {
      return {
        detected: true,
        kind: "captcha_frame",
        reason: `CAPTCHA frame detected (${frameUrl.slice(0, 80)}). Do not loop; ask the user to take control.`,
      };
    }
  }
  return { detected: false };
}

// ─── TokenJuice Semantic Scorer ──────────────────────────────────────────────────

const NOISE_WORDS = new Set([
  "skip to content",
  "privacy",
  "terms",
  "cookie",
  "cookies",
  "testimonial",
  "pause animation",
  "pause activity",
  "copyright",
  "all rights reserved",
  "subscribe",
]);

const FORM_GOAL_RE = /\b(fill|form|apply|application|register|signup|sign up|checkout|submit|profile|resume|upload|dropdown|checkbox)\b/i;

export function scoreElementForGoal(el: IndexedElement, goal: string): number {
  if (!goal) return 1;

  const lowerGoal = goal.toLowerCase();
  const lowerName = el.name.toLowerCase();
  const lowerPlaceholder = (el.placeholder || "").toLowerCase();
  const lowerRole = el.role.toLowerCase();

  for (const noise of NOISE_WORDS) {
    if (lowerName.includes(noise)) return -50;
  }

  let score = 0;

  const isFormGoal = FORM_GOAL_RE.test(lowerGoal);
  const isFormControl =
    el.tag === "input" ||
    el.tag === "textarea" ||
    el.tag === "select" ||
    el.isContentEditable ||
    ["textbox", "searchbox", "combobox", "listbox", "checkbox", "radio", "switch", "spinbutton"].includes(lowerRole);

  if (isFormGoal && isFormControl) {
    score += 45;
  }
  if (el.required) {
    score += 15;
  }

  const isSearchOrTypeIntent =
    /\b(search|find|query|type|look|check|repo|product|message|dm|say|tell|send|write|chat|reply|wish)\b/i.test(lowerGoal);
  const isSearchElement =
    lowerRole === "textbox" ||
    lowerRole === "searchbox" ||
    el.tag === "input" ||
    el.tag === "textarea" ||
    el.isContentEditable ||
    el.type === "search" ||
    lowerName.includes("search") ||
    lowerPlaceholder.includes("search");

  const isComposeElement =
    lowerName.includes("message") ||
    lowerPlaceholder.includes("message") ||
    lowerName.includes("write") ||
    lowerPlaceholder.includes("write") ||
    el.isContentEditable;

  if (isSearchOrTypeIntent && isSearchElement) score += 30;
  if (isSearchOrTypeIntent && isComposeElement) score += 30;

  const isClickIntent =
    /\b(click|star|follow|subscribe|submit|send|open|select|apply|next|continue|register|save|message|dm|say|tell|chat)\b/i.test(
      lowerGoal
    );
  const isActionElement = el.tag === "button" || lowerRole === "button" || lowerRole === "link";
  if (isClickIntent && isActionElement) score += 15;
  if (isClickIntent && isActionElement && /\b(send|submit|apply|next|continue|register|save)\b/i.test(lowerName)) {
    score += 25;
  }

  const goalKeywords = lowerGoal
    .replace(/[^a-z0-9\s_-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !["the", "and", "for", "with", "this", "that", "open", "from"].includes(w));

  for (const kw of goalKeywords) {
    if (lowerName.includes(kw)) score += 20;
    if (lowerPlaceholder.includes(kw)) score += 20;
    if (el.href && el.href.toLowerCase().includes(kw)) score += 10;
  }

  if (isFormControl) score += 8;
  if (el.tag === "button" || lowerRole === "button") score += 4;
  if (el.disabled) score -= 25;

  return score;
}

// ─── Compact 1-Line Serializer for Local 3B/4B Models ───────────────────────────

export function formatCompactTree(elements: IndexedElement[]): string {
  if (elements.length === 0) return "(no controls)";
  return elements
    .map((el) => {
      const refClean = el.ref.replace(/^@/, "");
      const role = el.type === "file" ? "file" : el.tag === "select" ? "select" : el.role;
      const parts = [`${refClean}|${role}|${el.name}`];
      if (el.type && el.type !== "text" && el.type !== "file" && el.tag === "input") {
        parts.push(`t=${el.type}`);
      }
      if (el.value !== undefined) {
        const masked = el.type === "password" && el.value.length > 0 ? "••••" : el.value.slice(0, 40);
        parts.push(`val="${masked}"`);
      }
      if (el.checked !== undefined) {
        parts.push(el.checked ? "checked" : "unchecked");
      }
      if (el.options && el.options.length > 0) {
        parts.push(`opts=[${el.options.slice(0, 8).join(",")}]`);
      }
      if (el.required) parts.push("req");
      if (el.disabled) parts.push("disabled");
      if (el.frameIndex && el.frameIndex > 0) parts.push(`f${el.frameIndex}`);
      return parts.join("|");
    })
    .join("\n");
}

function formatVerboseTree(elements: IndexedElement[]): string {
  if (elements.length === 0) return "(No interactive elements found on page)";
  return elements
    .map((el) => {
      const parts = [`[${el.ref}] (${el.role}) "${el.name}"`];
      if (el.placeholder && el.placeholder !== el.name) parts.push(`placeholder="${el.placeholder}"`);
      if (el.type) parts.push(`type="${el.type}"`);
      if (el.value !== undefined && el.value !== "") {
        parts.push(`value="${el.type === "password" ? "••••" : el.value.slice(0, 50)}"`);
      }
      if (el.checked !== undefined) parts.push(`checked=${el.checked}`);
      if (el.required) parts.push("[required]");
      if (el.options && el.options.length > 0) parts.push(`options=[${el.options.slice(0, 10).join(", ")}]`);
      if (el.isContentEditable) parts.push("[contenteditable]");
      if (el.href) parts.push(`href="${el.href}"`);
      if (el.frameIndex && el.frameIndex > 0) parts.push(`[iframe:${el.frameIndex}]`);
      return parts.join(" ");
    })
    .join("\n");
}

// ─── CDP Accessibility Tree Collector (OpenMausBot Style) ───────────────────────

interface CdpAXNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
  backendDOMNodeId?: number;
}

const INTERACTIVE_AX_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "tab",
  "switch",
  "slider",
  "spinbutton",
]);

async function ensureCDPSession(page: Page, state: PageRefState): Promise<CDPSession | null> {
  if (state.cdpSession) return state.cdpSession;
  if (state.cdpSession === null) return null;
  try {
    const context = typeof page.context === "function" ? page.context() : null;
    if (!context || typeof context.newCDPSession !== "function") {
      state.cdpSession = null;
      return null;
    }
    const cdp = await context.newCDPSession(page);
    await cdp.send("Accessibility.enable").catch(() => {});
    await cdp.send("DOM.enable").catch(() => {});
    state.cdpSession = cdp;
    return cdp;
  } catch {
    state.cdpSession = null;
    return null;
  }
}

async function collectFromCdpAxTree(
  page: Page,
  state: PageRefState
): Promise<Array<Omit<IndexedElement, "ref"> & { backendDOMNodeId: number; frameIndex: number }> | null> {
  const cdp = await ensureCDPSession(page, state);
  if (!cdp) return null;
  try {
    const res = (await cdp.send("Accessibility.getFullAXTree")) as { nodes?: CdpAXNode[] };
    const nodes = res?.nodes;
    if (!Array.isArray(nodes) || nodes.length === 0) return null;

    const results: Array<Omit<IndexedElement, "ref"> & { backendDOMNodeId: number; frameIndex: number }> = [];
    const seenBackendIds = new Set<number>();

    for (const node of nodes) {
      if (node.ignored || !node.backendDOMNodeId) continue;
      const rawRole = String(node.role?.value ?? "").toLowerCase();
      if (!INTERACTIVE_AX_ROLES.has(rawRole)) continue;
      if (seenBackendIds.has(node.backendDOMNodeId)) continue;
      seenBackendIds.add(node.backendDOMNodeId);

      const props = new Map<string, unknown>();
      for (const p of node.properties ?? []) {
        props.set(p.name, p.value?.value);
      }

      const rawName = String(node.name?.value ?? "").replace(/\s+/g, " ").trim();
      const name = rawName.length > 80 ? rawName.slice(0, 77) + "..." : rawName || `(unnamed ${rawRole})`;
      const value = node.value?.value !== undefined && node.value?.value !== null ? String(node.value.value) : undefined;
      const checkedProp = props.get("checked");
      const checked =
        checkedProp === true || checkedProp === "true"
          ? true
          : checkedProp === false || checkedProp === "false"
            ? false
            : undefined;
      const required = props.get("required") === true ? true : undefined;
      const disabled = props.get("disabled") === true ? true : undefined;

      const tag =
        rawRole === "textbox" || rawRole === "searchbox"
          ? "input"
          : rawRole === "combobox" || rawRole === "listbox"
            ? "select"
            : rawRole === "link"
              ? "a"
              : rawRole === "button"
                ? "button"
                : rawRole;

      results.push({
        tag,
        role: rawRole,
        name,
        value,
        checked,
        required,
        disabled,
        backendDOMNodeId: node.backendDOMNodeId,
        frameIndex: 0,
      });
    }

    return results.length > 0 ? results : null;
  } catch {
    return null;
  }
}

// ─── Multi-Frame Live DOM Collector (Captures <select> options, <label>, file inputs, iframes) ───

interface RawFrameElement {
  tag: string;
  role: string;
  name: string;
  placeholder?: string;
  type?: string;
  value?: string;
  checked?: boolean;
  required?: boolean;
  disabled?: boolean;
  options?: string[];
  href?: string;
  isContentEditable?: boolean;
  refId: string;
  frameIndex: number;
  frameUrl?: string;
}

async function scanFrameElements(
  frame: Frame,
  frameIndex: number,
  startCounter: number
): Promise<RawFrameElement[]> {
  try {
    const frameUrl = typeof frame.url === "function" ? frame.url() : "";
    const elements = await frame.evaluate(
      ({ fIdx, baseCounter }) => {
        const selector = [
          "button",
          "input:not([type='hidden'])",
          "select",
          "textarea",
          "a[href]",
          "[role='button']",
          "[role='link']",
          "[role='textbox']",
          "[role='searchbox']",
          "[role='checkbox']",
          "[role='radio']",
          "[role='combobox']",
          "[role='menuitem']",
          "[role='tab']",
          "[role='option']",
          "[contenteditable='true']",
          "[tabindex]:not([tabindex='-1'])",
        ].join(", ");

        const candidates = Array.from(document.querySelectorAll(selector)) as HTMLElement[];
        const results: Array<{
          tag: string;
          role: string;
          name: string;
          placeholder?: string;
          type?: string;
          value?: string;
          checked?: boolean;
          required?: boolean;
          disabled?: boolean;
          options?: string[];
          href?: string;
          isContentEditable?: boolean;
          refId: string;
          frameIndex: number;
        }> = [];
        let localCount = baseCounter;

        const getLabelText = (el: HTMLElement): string => {
          const id = el.getAttribute("id");
          if (id) {
            try {
              const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
              if (lbl?.textContent) return lbl.textContent;
            } catch {
              // ignore invalid CSS escape
            }
          }
          const parentLabel = el.closest("label");
          if (parentLabel?.textContent) return parentLabel.textContent;
          const labelledBy = el.getAttribute("aria-labelledby");
          if (labelledBy) {
            const parts = labelledBy
              .split(/\s+/)
              .map((lid) => document.getElementById(lid)?.textContent || "")
              .filter(Boolean);
            if (parts.length > 0) return parts.join(" ");
          }
          return "";
        };

        for (const el of candidates) {
          const rect = el.getBoundingClientRect();
          const inputType = (el as HTMLInputElement).type;
          // Allow file inputs even if styled visually hidden (common in upload widgets)
          const isFileInput = el.tagName.toLowerCase() === "input" && inputType === "file";
          if (!isFileInput) {
            if (rect.width <= 0 || rect.height <= 0) continue;
            const style = window.getComputedStyle(el);
            if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") === 0) {
              continue;
            }
          }

          localCount++;
          const refId = `e${localCount}`;
          // Keep data-creater-ref for backward compatibility with existing Playwright selectors
          el.setAttribute("data-creater-ref", refId);

          const tag = el.tagName.toLowerCase();
          const role =
            el.getAttribute("role") ||
            (tag === "select"
              ? "combobox"
              : tag === "textarea"
                ? "textbox"
                : tag === "input"
                  ? inputType === "checkbox"
                    ? "checkbox"
                    : inputType === "radio"
                      ? "radio"
                      : inputType === "submit" || inputType === "button"
                        ? "button"
                        : "textbox"
                  : tag);

          let name = (
            el.getAttribute("aria-label") ||
            getLabelText(el) ||
            el.getAttribute("placeholder") ||
            el.getAttribute("name") ||
            el.getAttribute("title") ||
            el.getAttribute("alt") ||
            el.innerText ||
            ""
          )
            .replace(/\s+/g, " ")
            .trim();

          if (name.length > 80) name = name.slice(0, 77) + "...";

          const placeholder = (el as HTMLInputElement).placeholder || undefined;
          const href = el.getAttribute("href") || undefined;
          const isContentEditable = el.isContentEditable || el.getAttribute("contenteditable") === "true";

          let value: string | undefined;
          let checked: boolean | undefined;
          let options: string[] | undefined;

          if (tag === "input") {
            const inp = el as HTMLInputElement;
            if (inputType === "checkbox" || inputType === "radio") {
              checked = inp.checked;
            } else if (inputType !== "button" && inputType !== "submit") {
              value = inp.value;
            }
          } else if (tag === "textarea") {
            value = (el as HTMLTextAreaElement).value;
          } else if (tag === "select") {
            const sel = el as HTMLSelectElement;
            value = sel.selectedOptions?.[0]?.text?.trim() || sel.value;
            options = Array.from(sel.options)
              .map((o) => (o.text || o.value || "").trim())
              .filter(Boolean)
              .slice(0, 20);
          } else if (isContentEditable) {
            value = (el.innerText || "").trim().slice(0, 60);
          }

          const required =
            (el as HTMLInputElement).required === true || el.getAttribute("aria-required") === "true"
              ? true
              : undefined;
          const disabled =
            (el as HTMLInputElement).disabled === true || el.getAttribute("aria-disabled") === "true"
              ? true
              : undefined;

          results.push({
            tag,
            role,
            name: name || `(unnamed ${role})`,
            placeholder,
            type: inputType || undefined,
            value,
            checked,
            required,
            disabled,
            options,
            href: href ? href.slice(0, 100) : undefined,
            isContentEditable,
            refId,
            frameIndex: fIdx,
          });
        }

        return results;
      },
      { fIdx: frameIndex, baseCounter: startCounter }
    );

    return elements.map((el) => ({ ...el, frameUrl }));
  } catch {
    return [];
  }
}

/**
 * Indexes live interactive elements across the main frame AND iframes, enriching with
 * CDP AXTree backendDOMNodeIds when available, CAPTCHA detection, and compact formatting.
 */
export async function indexInteractiveElements(
  page: Page,
  goal?: string,
  maxElements?: number,
  options?: { query?: string; preferCdpAxTree?: boolean }
): Promise<DomSnapshot> {
  const url = typeof page.url === "function" ? page.url() : "";
  const title = typeof page.title === "function" ? await page.title().catch(() => "") : "";

  const state = getPageRefState(page);
  const frames: Frame[] = typeof page.frames === "function" ? page.frames() : [];
  const frameUrls = frames.map((f) => {
    try {
      return f.url();
    } catch {
      return "";
    }
  });
  const challenge = detectChallengeFromMeta(title, frameUrls);

  // Determine smart element cap: forms need 30-45 elements; simple nav needs ~15
  const effectiveMax =
    maxElements ??
    (goal && FORM_GOAL_RE.test(goal) ? 45 : 24);

  // 1. Scan main frame + child iframes via live DOM (gets <label>, <select> options, values, file inputs)
  let rawElements: IndexedElement[] = [];
  let source: "cdp_axtree" | "dom_frames" = "dom_frames";

  if (frames.length > 0) {
    let counter = 0;
    for (let fIdx = 0; fIdx < frames.length; fIdx++) {
      const frame = frames[fIdx]!;
      const frameUrl = frameUrls[fIdx] || "";
      if (fIdx > 0 && CHALLENGE_FRAME_RE.test(frameUrl)) continue; // never index CAPTCHA internals
      const scanned = await scanFrameElements(frame, fIdx, counter);
      counter += scanned.length;
      for (const item of scanned) {
        const refClean = item.refId;
        state.byRef.set(refClean, {
          ref: refClean,
          frameIndex: item.frameIndex,
          frameUrl: item.frameUrl,
          role: item.role,
          name: item.name,
          tag: item.tag,
        });
        rawElements.push({
          ref: `@${refClean}`,
          tag: item.tag,
          role: item.role,
          name: item.name,
          placeholder: item.placeholder,
          type: item.type,
          value: item.value,
          checked: item.checked,
          required: item.required,
          disabled: item.disabled,
          options: item.options,
          href: item.href,
          isContentEditable: item.isContentEditable,
          frameIndex: item.frameIndex,
          frameUrl: item.frameUrl,
        });
      }
    }
  } else {
    // Fallback for lightweight unit-test mock pages that only expose page.evaluate
    const scanned = await scanFrameElements(page as unknown as Frame, 0, 0);
    for (const item of scanned) {
      state.byRef.set(item.refId, {
        ref: item.refId,
        frameIndex: 0,
        role: item.role,
        name: item.name,
        tag: item.tag,
      });
      rawElements.push({
        ref: `@${item.refId}`,
        tag: item.tag,
        role: item.role,
        name: item.name,
        placeholder: item.placeholder,
        type: item.type,
        value: item.value,
        checked: item.checked,
        required: item.required,
        disabled: item.disabled,
        options: item.options,
        href: item.href,
        isContentEditable: item.isContentEditable,
        frameIndex: 0,
      });
    }
  }

  // 2. If DOM scan yielded 0 elements (e.g. closed Shadow DOM / canvas AXTree) OR CDP enrichment requested,
  //    query Chrome's native Accessibility.getFullAXTree for non-mutating backendDOMNodeId refs.
  if (rawElements.length === 0 || options?.preferCdpAxTree) {
    const cdpNodes = await collectFromCdpAxTree(page, state);
    if (cdpNodes && cdpNodes.length > 0) {
      if (rawElements.length === 0) {
        source = "cdp_axtree";
        for (const node of cdpNodes) {
          let refClean = state.byBackendNodeId.get(node.backendDOMNodeId);
          if (!refClean) {
            state.counter += 1;
            refClean = `e${state.counter}`;
            state.byBackendNodeId.set(node.backendDOMNodeId, refClean);
          }
          state.byRef.set(refClean, {
            ref: refClean,
            frameIndex: node.frameIndex,
            backendDOMNodeId: node.backendDOMNodeId,
            role: node.role,
            name: node.name,
            tag: node.tag,
          });
          rawElements.push({
            ...node,
            ref: `@${refClean}`,
          });
        }
      } else {
        // Attach backendDOMNodeIds onto matching DOM elements for CDP fallback resolution
        const byRoleName = new Map<string, number>();
        for (const n of cdpNodes) {
          const key = `${n.role}|${n.name.toLowerCase()}`;
          if (!byRoleName.has(key)) byRoleName.set(key, n.backendDOMNodeId);
        }
        for (const el of rawElements) {
          const key = `${el.role.toLowerCase()}|${el.name.toLowerCase()}`;
          const backendId = byRoleName.get(key);
          if (backendId) {
            el.backendDOMNodeId = backendId;
            const handle = state.byRef.get(normalizeRef(el.ref));
            if (handle) handle.backendDOMNodeId = backendId;
          }
        }
        source = "cdp_axtree";
      }
    }
  }

  // 3. Optional query filter (Rakazo-style targeted snapshot)
  if (options?.query && options.query.trim()) {
    const q = options.query.trim().toLowerCase();
    const matched = rawElements.filter(
      (el) =>
        el.name.toLowerCase().includes(q) ||
        (el.placeholder || "").toLowerCase().includes(q) ||
        el.role.toLowerCase().includes(q)
    );
    if (matched.length > 0) {
      rawElements = matched;
    }
  }

  // 4. TokenJuice semantic scoring & pruning
  let prunedElements = rawElements;
  if (goal && rawElements.length > effectiveMax) {
    const scored = rawElements.map((el) => ({
      ...el,
      score: scoreElementForGoal(el, goal),
    }));
    const valid = scored.filter((el) => (el.score ?? 0) >= 0);
    valid.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    prunedElements = valid.length > 0 ? valid.slice(0, effectiveMax) : rawElements.slice(0, effectiveMax);
  } else {
    prunedElements = rawElements.slice(0, effectiveMax);
  }

  const formattedTree = formatVerboseTree(prunedElements);
  const compactTree = formatCompactTree(prunedElements);

  return {
    url,
    title,
    elements: prunedElements,
    formattedTree,
    compactTree,
    challenge,
    source,
  };
}
