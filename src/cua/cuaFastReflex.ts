// ════════════════════════════════════════════════════════════════════════════════
// src/cua/cuaFastReflex.ts — Sub-25ms Zero-LLM Desktop Navigation Reflexes
// Inspired by Freefall / Opensky local command split: executes common desktop
// & browser navigation commands directly without invoking an LLM.
// ════════════════════════════════════════════════════════════════════════════════

import { pressDesktopKey, type DesktopActionResult } from "../tools/laptop/desktopControl.js";

export type FastCuaReflexType =
  | "scroll_down"
  | "scroll_up"
  | "page_bottom"
  | "page_top"
  | "go_back"
  | "go_forward"
  | "close_tab"
  | "reopen_tab"
  | "next_tab"
  | "prev_tab"
  | "switch_window"
  | "refresh";

export interface FastCuaReflexAction {
  type: FastCuaReflexType;
  keySequence: string;
  label: string;
}

export interface FastCuaReflexResult {
  handled: boolean;
  reflex?: FastCuaReflexType;
  label?: string;
  actionResult?: DesktopActionResult;
  durationMs: number;
}

interface ReflexRule {
  type: FastCuaReflexType;
  keySequence: string;
  label: string;
  pattern: RegExp;
}

const REFLEX_RULES: ReflexRule[] = [
  {
    type: "scroll_down",
    keySequence: "{PGDN}",
    label: "Scroll down",
    pattern: /^(?:scroll\s+down|neeche\s+scroll(?:\s+karo?)?|page\s+down)(?:\s+(?:kar|karo|kr|karde))?$/i,
  },
  {
    type: "scroll_up",
    keySequence: "{PGUP}",
    label: "Scroll up",
    pattern: /^(?:scroll\s+up|upar\s+scroll(?:\s+karo?)?|page\s+up)(?:\s+(?:kar|karo|kr|karde))?$/i,
  },
  {
    type: "page_bottom",
    keySequence: "^{END}",
    label: "Jump to bottom",
    pattern: /^(?:go\s+to\s+bottom|scroll\s+to\s+bottom|sabse\s+neeche)(?:\s+(?:jao|karo?))?$/i,
  },
  {
    type: "page_top",
    keySequence: "^{HOME}",
    label: "Jump to top",
    pattern: /^(?:go\s+to\s+top|scroll\s+to\s+top|sabse\s+upar)(?:\s+(?:jao|karo?))?$/i,
  },
  {
    type: "go_back",
    keySequence: "%{LEFT}",
    label: "Go back",
    pattern: /^(?:go\s+back|back\s+jao|peeche\s+jao|piche\s+jao)(?:\s+(?:kar|karo))?$/i,
  },
  {
    type: "go_forward",
    keySequence: "%{RIGHT}",
    label: "Go forward",
    pattern: /^(?:go\s+forward|forward\s+jao|aage\s+jao)(?:\s+(?:kar|karo))?$/i,
  },
  {
    type: "close_tab",
    keySequence: "^w",
    label: "Close tab",
    pattern: /^(?:close\s+(?:this\s+)?tab|tab\s+band(?:\s+karo?)?)(?:\s+(?:kar|karo|karde))?$/i,
  },
  {
    type: "reopen_tab",
    keySequence: "^+t",
    label: "Reopen closed tab",
    pattern: /^(?:reopen\s+tab|undo\s+close\s+tab|tab\s+wapas(?:\s+kholo?)?)$/i,
  },
  {
    type: "next_tab",
    keySequence: "^{TAB}",
    label: "Next tab",
    pattern: /^(?:next\s+tab|agla\s+tab)$/i,
  },
  {
    type: "prev_tab",
    keySequence: "^+{TAB}",
    label: "Previous tab",
    pattern: /^(?:prev(?:ious)?\s+tab|pichla\s+tab)$/i,
  },
  {
    type: "switch_window",
    keySequence: "%{TAB}",
    label: "Switch window",
    pattern: /^(?:switch\s+window|next\s+window|window\s+badlo)$/i,
  },
  {
    type: "refresh",
    keySequence: "{F5}",
    label: "Refresh page",
    pattern: /^(?:refresh|reload(?:\s+page)?|page\s+refresh(?:\s+karo?)?)$/i,
  },
];

/**
 * Deterministic <1ms parser for local desktop/browser navigation reflexes.
 * Returns null if the input requires LLM reasoning.
 */
export function parseFastCuaReflex(rawInput: string): FastCuaReflexAction | null {
  const text = rawInput.trim();
  if (!text || text.length > 60) return null;

  for (const rule of REFLEX_RULES) {
    if (rule.pattern.test(text)) {
      return {
        type: rule.type,
        keySequence: rule.keySequence,
        label: rule.label,
      };
    }
  }
  return null;
}

/**
 * Executes a fast-path CUA navigation reflex without invoking any LLM.
 */
export async function executeFastCuaReflex(rawInput: string): Promise<FastCuaReflexResult> {
  const start = performance.now();
  const parsed = parseFastCuaReflex(rawInput);
  if (!parsed) {
    return { handled: false, durationMs: Math.round(performance.now() - start) };
  }

  const actionResult = await pressDesktopKey(parsed.keySequence);
  return {
    handled: actionResult.success,
    reflex: parsed.type,
    label: parsed.label,
    actionResult,
    durationMs: Math.round(performance.now() - start),
  };
}
