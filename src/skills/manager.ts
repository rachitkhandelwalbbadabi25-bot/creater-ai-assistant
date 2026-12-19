// ════════════════════════════════════════════════════════════════════════════════
// src/skills/manager.ts — Load, create, edit, delete, and match skills
// Supports both Markdown files (src/skills/storage/*.md) and SQLite skills table.
// ════════════════════════════════════════════════════════════════════════════════

import {
  readFileSync,
  writeFileSync,
  readdirSync,
  existsSync,
  mkdirSync,
  unlinkSync,
} from "fs";
import { join, basename, resolve } from "path";
import { PROJECT_ROOT } from "@config/index.js";
import { createLogger } from "@utils/logger.js";
import { db, initDatabase } from "@memory/db.js";
import { STARTER_SKILL_TEMPLATES } from "./catalog.js";
import { listFabricPatterns } from "./fabricPatterns.js";

const log = createLogger("skills/manager");

function resolveStorageDir(): string {
  const candidates = [
    join(PROJECT_ROOT, "src", "skills", "storage"),
    join(process.cwd(), "src", "skills", "storage"),
    join(process.cwd(), "..", "skills", "storage"),
    join(process.cwd(), "..", "..", "src", "skills", "storage"),
  ];

  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  for (const dir of candidates) {
    const parent = resolve(dir, "..");
    if (existsSync(parent)) {
      mkdirSync(dir, { recursive: true });
      return dir;
    }
  }

  const fallback = candidates[0]!;
  mkdirSync(fallback, { recursive: true });
  return fallback;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  triggers: string[];
  steps: string[];
  fileName: string;
  category?: string;
  source?: "markdown" | "sqlite" | "builtin";
  usageCount?: number;
  lastUsedAt?: string | null;
  createdAt?: string | null;
}

interface SqliteSkillRow {
  id: string;
  name: string;
  description: string | null;
  trigger_patterns: string;
  steps: string;
  usage_count: number | null;
  last_used_at: string | null;
  created_at: string | null;
}

function slugifySkillName(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || `skill-${Date.now()}`;
}

function safeParseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map((v) => String(v).trim()).filter(Boolean);
    }
  } catch {
    // Fallback to comma-separated text
    return raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function getSqliteSkillMap(): Map<string, SqliteSkillRow> {
  const map = new Map<string, SqliteSkillRow>();
  try {
    initDatabase();
    const rows = db.prepare("SELECT * FROM skills ORDER BY usage_count DESC, created_at DESC").all() as SqliteSkillRow[];
    for (const row of rows || []) {
      map.set(row.name.toLowerCase().trim(), row);
    }
  } catch {
    // DB unavailable during isolated tests
  }
  return map;
}

const FABRIC_SAFE_TRIGGERS: Record<string, string[]> = {
  extract_wisdom: ["/extract_wisdom", "extract wisdom"],
  summarize_hinglish: ["/summarize_hinglish", "hinglish summary"],
  analyze_logs: ["/analyze_logs", "analyze error logs"],
  review_code: ["/review_code", "fabric code review"],
  write_email: ["/write_email", "draft crisp email"],
  create_quiz: ["/create_quiz", "study quiz flashcards"],
  meeting_actions: ["/meeting_actions", "meeting action items"],
  compare_options: ["/compare_options", "fabric compare options"],
  explain_simple: ["/explain_simple", "explain like a friend"],
  daily_plan: ["/daily_plan", "prioritized daily plan"],
};

function getBuiltinReadySkills(sqliteMap: Map<string, SqliteSkillRow>): Skill[] {
  const builtins: Skill[] = [];

  for (const tpl of STARTER_SKILL_TEMPLATES) {
    const key = tpl.name.toLowerCase().trim();
    const dbRow = sqliteMap.get(key);
    builtins.push({
      id: `builtin_${slugifySkillName(tpl.name)}`,
      name: tpl.name,
      description: tpl.description,
      category: tpl.category,
      triggers: tpl.triggers,
      steps: tpl.steps,
      fileName: "",
      source: "builtin",
      usageCount: Number(dbRow?.usage_count ?? 0),
      lastUsedAt: dbRow?.last_used_at ?? null,
      createdAt: dbRow?.created_at ?? null,
    });
  }

  for (const pattern of listFabricPatterns()) {
    const key = pattern.name.toLowerCase().trim();
    const dbRow = sqliteMap.get(key);
    builtins.push({
      id: `fabric_${pattern.id}`,
      name: pattern.name,
      description: pattern.description,
      category: "fabric",
      triggers: FABRIC_SAFE_TRIGGERS[pattern.id] ?? [`/${pattern.id}`],
      steps: [`fabric:${pattern.id}`],
      fileName: "",
      source: "builtin",
      usageCount: Number(dbRow?.usage_count ?? 0),
      lastUsedAt: dbRow?.last_used_at ?? null,
      createdAt: dbRow?.created_at ?? null,
    });
  }

  return builtins;
}

/**
 * Load all skills from Markdown storage, SQLite registry, and built-in ready-made skills (deduplicated by name).
 */
export function loadAllSkills(): Skill[] {
  const storageDir = resolveStorageDir();
  const sqliteMap = getSqliteSkillMap();
  const skills: Skill[] = [];
  const seenNames = new Set<string>();

  if (existsSync(storageDir)) {
    const files = readdirSync(storageDir).filter((f) => f.endsWith(".md"));
    for (const file of files) {
      try {
        const content = readFileSync(join(storageDir, file), "utf-8");
        const skill = parseSkillMarkdown(content, file);
        if (skill) {
          const key = skill.name.toLowerCase().trim();
          const dbRow = sqliteMap.get(key);
          skill.usageCount = Number(dbRow?.usage_count ?? 0);
          skill.lastUsedAt = dbRow?.last_used_at ?? null;
          skill.createdAt = dbRow?.created_at ?? null;
          skills.push(skill);
          seenNames.add(key);
        }
      } catch (e) {
        log.error(`Failed to load skill file: ${file}`, e);
      }
    }
  }

  // Include SQLite-only skills (e.g. promoted from self-evolution learned_lessons)
  for (const [key, row] of sqliteMap.entries()) {
    if (seenNames.has(key)) continue;
    skills.push({
      id: row.id,
      name: row.name,
      description: row.description || "",
      triggers: safeParseJsonArray(row.trigger_patterns),
      steps: safeParseJsonArray(row.steps),
      fileName: "",
      category: row.name.startsWith("learned_") ? "learned" : "custom",
      source: "sqlite",
      usageCount: Number(row.usage_count ?? 0),
      lastUsedAt: row.last_used_at ?? null,
      createdAt: row.created_at ?? null,
    });
    seenNames.add(key);
  }

  // Include built-in ready-made Starter Templates & Fabric skills unless overridden by user/SQLite
  for (const builtin of getBuiltinReadySkills(sqliteMap)) {
    const key = builtin.name.toLowerCase().trim();
    if (seenNames.has(key)) continue;
    skills.push(builtin);
    seenNames.add(key);
  }

  return skills;
}

/**
 * Find a specific skill by id, fileName, or exact name.
 */
export function getSkillByIdentifier(identifier: string): Skill | null {
  const target = identifier.trim().toLowerCase();
  if (!target) return null;
  const all = loadAllSkills();
  return (
    all.find(
      (s) =>
        s.id.toLowerCase() === target ||
        (s.fileName && s.fileName.toLowerCase() === target) ||
        s.name.toLowerCase() === target
    ) ?? null
  );
}

const STALE_LOCALHOST_OR_PLACEHOLDER_RE = /(?:127\.0\.0\.1:\d+|localhost:\d+|<url>)/i;
const PLACEHOLDER_STEP_RE = /^(?:use tool sequence:|executed verified chain:)/i;

function isLearnedSkill(skill: Skill): boolean {
  return skill.category === "learned" || skill.name.toLowerCase().startsWith("learned_");
}

function isPlaceholderLearnedSkill(skill: Skill): boolean {
  if (!skill.steps || skill.steps.length === 0) return true;
  if (skill.steps.every((step) => PLACEHOLDER_STEP_RE.test(step.trim()))) {
    return true;
  }
  if (isLearnedSkill(skill)) {
    const combined = `${skill.description} ${skill.steps.join(" ")} ${skill.triggers.join(" ")}`;
    if (STALE_LOCALHOST_OR_PLACEHOLDER_RE.test(combined)) {
      return true;
    }
  }
  return false;
}

/**
 * Find a skill that matches the user's message.
 * Supports explicit `/skill <name>`, `run skill <name>`, or trigger phrase matching.
 */
export function findMatchingSkill(input: string): Skill | null {
  const skills = loadAllSkills();
  if (skills.length === 0) return null;

  const trimmed = input.trim();
  const lowerInput = trimmed.toLowerCase();

  // 1. Explicit invocation: "/skill <name> [args]" or "run skill <name> [args]"
  const explicitMatch = trimmed.match(/^(?:\/skill|(?:run|execute|use|trigger)\s+skill)\s+(.+)$/i);
  if (explicitMatch) {
    const requested = explicitMatch[1]!.trim().toLowerCase().replace(/^["']|["']$/g, "");
    const firstToken = requested.split(/\s+/)[0] || "";
    const byName = skills.find(
      (s) =>
        s.name.toLowerCase() === requested ||
        s.id.toLowerCase() === requested ||
        s.id.toLowerCase() === `fabric_${requested}` ||
        slugifySkillName(s.name) === slugifySkillName(requested) ||
        (firstToken.length >= 3 &&
          (s.id.toLowerCase() === firstToken ||
            s.id.toLowerCase() === `fabric_${firstToken}` ||
            slugifySkillName(s.name) === firstToken))
    );
    if (byName) return byName;
  }

  // 2. Trigger phrase matching (longest trigger first for specificity)
  const inputWords = lowerInput.split(/\s+/).filter(Boolean);
  let bestMatch: { skill: Skill; score: number } | null = null;
  for (const skill of skills) {
    if (isPlaceholderLearnedSkill(skill)) continue;
    const learned = isLearnedSkill(skill);

    for (const rawTrigger of skill.triggers) {
      const trigger = rawTrigger.trim().toLowerCase();
      if (trigger.length < 3) continue;

      if (learned) {
        // Learned skills must NEVER hijack complex/unrelated prompts via short or single-word triggers.
        // Only allow full-sentence near-exact matches (>= 12 chars and covering >= 50% of input words).
        if (trigger.length < 12 || !trigger.includes(" ")) continue;
        if (STALE_LOCALHOST_OR_PLACEHOLDER_RE.test(trigger)) continue;
        const triggerWords = trigger.split(/\s+/).filter(Boolean);
        const coverage = triggerWords.length / Math.max(1, inputWords.length);
        if (lowerInput === trigger) {
          return skill;
        }
        if (lowerInput.includes(trigger) && coverage >= 0.5) {
          const score = trigger.length;
          if (!bestMatch || score > bestMatch.score) {
            bestMatch = { skill, score };
          }
        }
        continue;
      }

      if (lowerInput === trigger) {
        return skill;
      }
      if (lowerInput.includes(trigger)) {
        // Prefer exact phrase boundaries to avoid false positives on short words
        const escaped = trigger.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const boundaryRegex = new RegExp(`(?:^|\\s|[,.:;!?])${escaped}(?:$|\\s|[,.:;!?])`, "i");
        if (boundaryRegex.test(lowerInput) || trigger.includes(" ")) {
          const score = trigger.length;
          if (!bestMatch || score > bestMatch.score) {
            bestMatch = { skill, score };
          }
        }
      }
    }
  }

  return bestMatch?.skill ?? null;
}

/**
 * Save (create or update) a skill to Markdown storage AND sync to SQLite skills table.
 */
export function saveSkill(
  skill: Omit<Skill, "fileName" | "id"> & { previousFileName?: string; id?: string }
): Skill {
  const storageDir = resolveStorageDir();
  if (!existsSync(storageDir)) {
    mkdirSync(storageDir, { recursive: true });
  }

  const cleanName = skill.name.trim();
  if (!cleanName) throw new Error("Skill name is required.");

  const cleanDesc = (skill.description || "").trim();
  const cleanCategory = (skill.category || "custom").trim().toLowerCase();
  const cleanTriggers = (skill.triggers || []).map((t) => t.trim()).filter(Boolean);
  const cleanSteps = (skill.steps || []).map((s) => s.trim()).filter(Boolean);
  if (cleanSteps.length === 0) throw new Error("At least one step is required.");

  const slug = slugifySkillName(cleanName);
  const fileName = `${slug}.md`;
  const targetPath = join(storageDir, fileName);

  // If renaming an existing markdown file, remove old file cleanly
  if (skill.previousFileName && skill.previousFileName !== fileName) {
    const safePrev = basename(skill.previousFileName);
    const prevPath = join(storageDir, safePrev);
    if (safePrev.endsWith(".md") && existsSync(prevPath)) {
      try {
        unlinkSync(prevPath);
      } catch (err) {
        log.warn("Could not remove previous skill file during rename", { safePrev, err });
      }
    }
  }

  const content = [
    "---",
    `name: ${cleanName}`,
    `description: ${cleanDesc}`,
    `category: ${cleanCategory}`,
    `triggers: [${cleanTriggers.join(", ")}]`,
    "---",
    "",
    "# Steps",
    ...cleanSteps.map((s, i) => `${i + 1}. ${s}`),
    "",
  ].join("\n");

  writeFileSync(targetPath, content, "utf-8");
  log.info(`Skill saved: ${fileName}`);

  const id = skill.id || `md_${slug}`;
  // Sync into SQLite skills table for usage tracking & supervisor awareness
  try {
    initDatabase();
    const existing = db
      .prepare("SELECT id, usage_count, last_used_at, created_at FROM skills WHERE lower(name) = lower(?)")
      .get(cleanName) as { id: string; usage_count?: number; last_used_at?: string; created_at?: string } | undefined;

    if (existing) {
      db.prepare(
        `UPDATE skills SET name = ?, description = ?, trigger_patterns = ?, steps = ? WHERE id = ?`
      ).run(cleanName, cleanDesc, JSON.stringify(cleanTriggers), JSON.stringify(cleanSteps), existing.id);
    } else {
      db.prepare(
        `INSERT OR REPLACE INTO skills (id, name, description, trigger_patterns, steps, usage_count)
         VALUES (?, ?, ?, ?, ?, 0)`
      ).run(id, cleanName, cleanDesc, JSON.stringify(cleanTriggers), JSON.stringify(cleanSteps));
    }
  } catch (err) {
    log.warn("Could not sync saved skill to SQLite", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return {
    id,
    name: cleanName,
    description: cleanDesc,
    category: cleanCategory,
    triggers: cleanTriggers,
    steps: cleanSteps,
    fileName,
    source: "markdown",
    usageCount: 0,
    lastUsedAt: null,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Delete a skill from Markdown storage and/or SQLite registry.
 */
export function deleteSkill(identifier: string): { deleted: boolean; name?: string } {
  const skill = getSkillByIdentifier(identifier);
  if (!skill) return { deleted: false };

  const storageDir = resolveStorageDir();
  if (skill.fileName) {
    const safeName = basename(skill.fileName);
    const fullPath = join(storageDir, safeName);
    if (safeName.endsWith(".md") && existsSync(fullPath)) {
      unlinkSync(fullPath);
    }
  }

  try {
    initDatabase();
    db.prepare("DELETE FROM skills WHERE id = ? OR lower(name) = lower(?)").run(skill.id, skill.name);
  } catch (err) {
    log.warn("Could not delete skill from SQLite", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  log.info(`Skill deleted: ${skill.name}`);
  return { deleted: true, name: skill.name };
}

/**
 * Increment usage counter and timestamp when a skill is executed.
 */
export function recordSkillUsage(skill: Skill): void {
  try {
    initDatabase();
    const existing = db
      .prepare("SELECT id FROM skills WHERE id = ? OR lower(name) = lower(?)")
      .get(skill.id, skill.name) as { id: string } | undefined;

    if (existing) {
      db.prepare(
        `UPDATE skills SET usage_count = COALESCE(usage_count, 0) + 1, last_used_at = datetime('now') WHERE id = ?`
      ).run(existing.id);
    } else {
      db.prepare(
        `INSERT OR REPLACE INTO skills (id, name, description, trigger_patterns, steps, usage_count, last_used_at)
         VALUES (?, ?, ?, ?, ?, 1, datetime('now'))`
      ).run(
        skill.id,
        skill.name,
        skill.description,
        JSON.stringify(skill.triggers),
        JSON.stringify(skill.steps)
      );
    }
  } catch {
    // Non-fatal
  }
}

/**
 * Helper to parse a skill from Markdown with a YAML-ish header.
 */
function parseSkillMarkdown(content: string, fileName: string): Skill | null {
  const headerMatch = content.match(/^---\r?\n([\s\S]+?)\r?\n---/);
  if (!headerMatch) return null;

  const headerRaw = headerMatch[1]!;
  const name = headerRaw.match(/name:\s*(.+)/)?.[1]?.trim() || "Unknown";
  const description = headerRaw.match(/description:\s*(.+)/)?.[1]?.trim() || "";
  const category = headerRaw.match(/category:\s*(.+)/)?.[1]?.trim() || "custom";
  const triggersRaw = headerRaw.match(/triggers:\s*\[([^\]]*)\]/)?.[1] || "";
  const triggers = triggersRaw
    .split(",")
    .map((t) => t.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);

  const stepsSection = content.split(/#\s*Steps/i)[1] || "";
  const steps = stepsSection
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\d+\.\s*/, "").trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));

  const slug = fileName.replace(/\.md$/i, "");
  return {
    id: `md_${slug}`,
    name,
    description,
    category,
    triggers,
    steps,
    fileName,
    source: "markdown",
  };
}
