// ════════════════════════════════════════════════════════════════════════════════
// src/intelligence/semanticSkillReplay.ts — 0-LLM Semantic Skill Recorder & Replay
// Inspired by OpenBot's "Show Once -> Replay Forever":
//   - Stores successful multi-step browser flows in SQLite using semantic anchors
//     (role + label + valueKey), NEVER fragile XPaths or ephemeral @e1 indices.
//   - On repeat runs, resolves anchors against the live DomSnapshot and executes
//     in 1 batch with 0 LLM calls (<2s), falling back to the local LLM only if
//     the website layout changed.
// ════════════════════════════════════════════════════════════════════════════════

import { db, initDatabase } from "@memory/db.js";
import { createLogger } from "@utils/logger.js";
import { normalizeTaskPattern } from "./proceduralMemory.js";
import type { DomSnapshot, IndexedElement } from "../mcp/browser/domIndexer.js";
import type { BrowserBatchAction } from "../mcp/browser/browserPrimitives.js";

const log = createLogger("intelligence/semanticSkillReplay");

export interface SemanticSkillStep {
  action: "click" | "fill" | "type" | "select" | "check" | "upload" | "press";
  role: string;
  label: string;
  /** Dynamic key into request.formData (e.g. "email") for reusable parameterization */
  valueKey?: string;
  /** Static literal text/option when not parameterized */
  literalValue?: string;
  checked?: boolean;
  pressEnter?: boolean;
}

export interface SemanticWebSkill {
  id: string;
  domain: string;
  taskPattern: string;
  startUrl: string;
  steps: SemanticSkillStep[];
  successCount: number;
  failCount: number;
  confidence: number;
  updatedAt: string;
}

export interface CompiledSkillReplay {
  canReplay: boolean;
  actions: BrowserBatchAction[];
  missingStepIndex?: number;
  missingLabel?: string;
  reason: string;
}

interface SkillRow {
  id: string;
  domain: string;
  task_pattern: string;
  start_url: string;
  steps_json: string;
  success_count: number;
  fail_count: number;
  confidence: number;
  updated_at: string;
}

function ensureSkillsTable(): void {
  try {
    initDatabase();
    db.exec(`
      CREATE TABLE IF NOT EXISTS semantic_web_skills (
        id TEXT PRIMARY KEY,
        domain TEXT NOT NULL,
        task_pattern TEXT NOT NULL,
        start_url TEXT NOT NULL DEFAULT '',
        steps_json TEXT NOT NULL,
        success_count INTEGER NOT NULL DEFAULT 1,
        fail_count INTEGER NOT NULL DEFAULT 0,
        confidence REAL NOT NULL DEFAULT 0.78,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(domain, task_pattern)
      );
    `);
  } catch (err) {
    log.warn("Could not ensure semantic_web_skills table", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function extractDomainKey(urlOrPlatform: string): string {
  try {
    if (/^https?:\/\//i.test(urlOrPlatform)) {
      return new URL(urlOrPlatform).hostname.replace(/^www\./, "").toLowerCase();
    }
  } catch {
    // fall through
  }
  return (urlOrPlatform || "general").toLowerCase().trim().slice(0, 64);
}

function rowToSkill(row: SkillRow): SemanticWebSkill | null {
  try {
    const steps = JSON.parse(row.steps_json) as SemanticSkillStep[];
    if (!Array.isArray(steps) || steps.length === 0) return null;
    return {
      id: row.id,
      domain: row.domain,
      taskPattern: row.task_pattern,
      startUrl: row.start_url,
      steps,
      successCount: Number(row.success_count || 0),
      failCount: Number(row.fail_count || 0),
      confidence: Number(row.confidence ?? 0.75),
      updatedAt: row.updated_at || new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

/**
 * Records or reinforces a reusable semantic browser skill in SQLite.
 */
export function recordSemanticSkill(input: {
  domain: string;
  goal: string;
  startUrl: string;
  steps: SemanticSkillStep[];
}): SemanticWebSkill | null {
  if (!input.steps || input.steps.length === 0) return null;
  const domain = extractDomainKey(input.domain || input.startUrl);
  const taskPattern = normalizeTaskPattern(input.goal);
  if (!taskPattern || taskPattern.length < 3) return null;

  try {
    ensureSkillsTable();
    const existing = db
      .prepare("SELECT * FROM semantic_web_skills WHERE domain = ? AND task_pattern = ?")
      .get(domain, taskPattern) as SkillRow | undefined;

    const stepsJson = JSON.stringify(input.steps.slice(0, 24));

    if (existing) {
      const nextSuccess = existing.success_count + 1;
      const total = nextSuccess + existing.fail_count;
      const nextConf = Math.min(0.99, Number(((nextSuccess + 0.5) / (total + 1)).toFixed(3)));
      db.prepare(
        `UPDATE semantic_web_skills
         SET start_url = ?, steps_json = ?, success_count = ?, confidence = ?, updated_at = datetime('now')
         WHERE id = ?`
      ).run(input.startUrl, stepsJson, nextSuccess, nextConf, existing.id);
      const updated = db.prepare("SELECT * FROM semantic_web_skills WHERE id = ?").get(existing.id) as SkillRow | undefined;
      return updated ? rowToSkill(updated) : null;
    }

    const id = `skill_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    db.prepare(
      `INSERT INTO semantic_web_skills (id, domain, task_pattern, start_url, steps_json, success_count, fail_count, confidence)
       VALUES (?, ?, ?, ?, ?, 1, 0, 0.8)`
    ).run(id, domain, taskPattern, input.startUrl, stepsJson);
    const inserted = db.prepare("SELECT * FROM semantic_web_skills WHERE id = ?").get(id) as SkillRow | undefined;
    return inserted ? rowToSkill(inserted) : null;
  } catch (err) {
    log.warn("Failed to record semantic web skill", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function markSemanticSkillOutcome(skillId: string, success: boolean): void {
  try {
    ensureSkillsTable();
    const existing = db.prepare("SELECT * FROM semantic_web_skills WHERE id = ?").get(skillId) as SkillRow | undefined;
    if (!existing) return;
    const nextSuccess = existing.success_count + (success ? 1 : 0);
    const nextFail = existing.fail_count + (success ? 0 : 1);
    const total = Math.max(1, nextSuccess + nextFail);
    const nextConf = Math.min(0.99, Math.max(0.1, Number(((nextSuccess + 0.5) / (total + 1)).toFixed(3))));
    db.prepare(
      `UPDATE semantic_web_skills
       SET success_count = ?, fail_count = ?, confidence = ?, updated_at = datetime('now')
       WHERE id = ?`
    ).run(nextSuccess, nextFail, nextConf, skillId);
  } catch {
    // non-fatal
  }
}

/**
 * Finds the best matching high-confidence semantic web skill for a domain + goal.
 */
export function findSemanticSkill(domainOrUrl: string, goal: string, minConfidence = 0.7): SemanticWebSkill | null {
  const domain = extractDomainKey(domainOrUrl);
  const pattern = normalizeTaskPattern(goal);
  if (!pattern) return null;

  try {
    ensureSkillsTable();
    // 1. Exact domain + pattern match
    const exact = db
      .prepare(
        "SELECT * FROM semantic_web_skills WHERE domain = ? AND task_pattern = ? AND confidence >= ? LIMIT 1"
      )
      .get(domain, pattern, minConfidence) as SkillRow | undefined;
    if (exact) return rowToSkill(exact);

    // 2. Fuzzy token-overlap match within same domain
    const rows = db
      .prepare("SELECT * FROM semantic_web_skills WHERE domain = ? AND confidence >= ? ORDER BY confidence DESC, success_count DESC LIMIT 12")
      .all(domain, minConfidence) as SkillRow[];

    const goalTokens = new Set(pattern.split(/\s+/).filter((t) => t.length > 2));
    if (goalTokens.size === 0) return null;

    let bestSkill: SemanticWebSkill | null = null;
    let bestScore = 0;

    for (const row of rows) {
      const skill = rowToSkill(row);
      if (!skill) continue;
      const skillTokens = new Set(skill.taskPattern.split(/\s+/).filter((t) => t.length > 2));
      let overlap = 0;
      for (const tok of goalTokens) {
        if (skillTokens.has(tok)) overlap++;
      }
      const ratio = overlap / Math.max(goalTokens.size, skillTokens.size, 1);
      if (ratio >= 0.65 && ratio > bestScore) {
        bestScore = ratio;
        bestSkill = skill;
      }
    }

    return bestSkill;
  } catch {
    return null;
  }
}

function findMatchingAnchor(elements: IndexedElement[], role: string, label: string): IndexedElement | undefined {
  const targetRole = role.toLowerCase().trim();
  const targetLabel = label.toLowerCase().trim();

  // 1. Exact role + exact label
  const exact = elements.find(
    (e) => !e.disabled && e.role.toLowerCase() === targetRole && e.name.toLowerCase().trim() === targetLabel
  );
  if (exact) return exact;

  // 2. Same role + substring label match
  const partialRole = elements.find(
    (e) =>
      !e.disabled &&
      e.role.toLowerCase() === targetRole &&
      (e.name.toLowerCase().includes(targetLabel) || targetLabel.includes(e.name.toLowerCase()))
  );
  if (partialRole) return partialRole;

  // 3. Any interactive control with exact label match (handles button <-> link refactors)
  return elements.find((e) => !e.disabled && e.name.toLowerCase().trim() === targetLabel);
}

/**
 * Compiles a saved SemanticWebSkill into a live BrowserBatchAction[] against the current DomSnapshot.
 * Returns canReplay=false cleanly if any control anchor is missing (so local LLM handles the layout drift).
 */
export function compileSkillReplayBatch(
  skill: SemanticWebSkill,
  snapshot: DomSnapshot,
  formData?: Record<string, string>
): CompiledSkillReplay {
  const actions: BrowserBatchAction[] = [];

  for (let i = 0; i < skill.steps.length; i++) {
    const step = skill.steps[i]!;
    if (step.action === "press") {
      actions.push({ action: "press", target: step.literalValue || "Enter", reason: `Replay key ${step.literalValue || "Enter"}` });
      continue;
    }

    const match = findMatchingAnchor(snapshot.elements, step.role, step.label);
    if (!match) {
      return {
        canReplay: false,
        actions,
        missingStepIndex: i,
        missingLabel: step.label,
        reason: `Skill anchor missing on live page: (${step.role}) "${step.label}". Falling back to local LLM.`,
      };
    }

    const resolvedValue =
      step.valueKey && formData && formData[step.valueKey] !== undefined
        ? formData[step.valueKey]
        : step.literalValue;

    if (step.action === "fill" || step.action === "type") {
      if (resolvedValue === undefined) {
        return {
          canReplay: false,
          actions,
          missingStepIndex: i,
          missingLabel: step.label,
          reason: `Skill step "${step.label}" requires formData["${step.valueKey}"].`,
        };
      }
      actions.push({
        action: step.action,
        target: match.ref,
        text: resolvedValue,
        pressEnter: step.pressEnter ?? false,
        reason: `Skill replay: ${step.action} "${step.label}"`,
      });
    } else if (step.action === "select") {
      actions.push({
        action: "select",
        target: match.ref,
        value: resolvedValue ?? "",
        reason: `Skill replay: select "${resolvedValue}" in "${step.label}"`,
      });
    } else if (step.action === "check") {
      actions.push({
        action: "check",
        target: match.ref,
        checked: step.checked ?? true,
        reason: `Skill replay: check "${step.label}"`,
      });
    } else if (step.action === "upload") {
      if (!resolvedValue) {
        return {
          canReplay: false,
          actions,
          missingStepIndex: i,
          missingLabel: step.label,
          reason: `Skill upload step "${step.label}" has no file path.`,
        };
      }
      actions.push({
        action: "upload",
        target: match.ref,
        files: [resolvedValue],
        reason: `Skill replay: upload to "${step.label}"`,
      });
    } else if (step.action === "click") {
      actions.push({
        action: "click",
        target: match.ref,
        reason: `Skill replay: click "${step.label}"`,
      });
    }
  }

  return {
    canReplay: actions.length > 0,
    actions,
    reason: `Compiled ${actions.length} semantic skill step(s) for 0-LLM replay.`,
  };
}

export function listSemanticSkills(limit = 30): SemanticWebSkill[] {
  try {
    ensureSkillsTable();
    const rows = db
      .prepare("SELECT * FROM semantic_web_skills ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as SkillRow[];
    return (rows || []).map(rowToSkill).filter((s): s is SemanticWebSkill => s !== null);
  } catch {
    return [];
  }
}

export function deleteSemanticSkill(id: string): boolean {
  try {
    ensureSkillsTable();
    const res = db.prepare("DELETE FROM semantic_web_skills WHERE id = ?").run(id) as { changes?: number };
    return (res?.changes ?? 0) > 0;
  } catch {
    return false;
  }
}
