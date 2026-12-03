// ════════════════════════════════════════════════════════════════════════════════
// src/skills/generator.ts — Generate new reusable skills from natural language
// ════════════════════════════════════════════════════════════════════════════════

import { chat, type ChatMessage } from "@llm/client.js";
import { Models, GenerationPresets } from "@config/models.js";
import { DEFAULT_NUM_CTX } from "@llm/constants.js";
import { createLogger } from "@utils/logger.js";

const log = createLogger("skills/generator");

const SKILL_PROMPT = `
You are a Skill Architect for Creater AI, a personal Windows AI Assistant.
Convert the user's request or interaction description into a clean, reusable Skill JSON definition.

Output MUST be valid JSON ONLY (no markdown prose outside JSON):
{
  "name": "Short Clear Skill Name",
  "category": "system | filesystem | developer | web | productivity | shell | custom",
  "description": "One clear sentence explaining what this skill does",
  "triggers": ["trigger phrase 1", "trigger phrase 2"],
  "steps": ["tool.function({ \"arg\": \"val\" })", "prompt: optional natural language AI step"]
}

Available exact tools you can use in steps:
- system.info({})
- system.process_list({ "top_n": 8 })
- system.open_app({ "app": "notepad" })
- system.screenshot({})
- system.notify({ "title": "Title", "message": "Body" })
- system.volume({ "direction": "up|down|mute|unmute|set", "value": 40 })
- fs.list_directory({ "path": "./" })
- fs.read_file({ "path": "file.txt" })
- fs.search_files({ "query": "term", "base_dir": "./src" })
- shell.execute({ "command": "..." })
- git.status({ "cwd": "./" })
- editor.open_file({ "path": "./README.md" })
- web.search({ "query": "...", "maxResults": 5 })
- browser.navigate({ "url": "https://..." })
- computer.play_youtube({ "query": "...", "action": "play" })
- reminder.list({})
- reminder.create({ "title": "...", "timeInput": "in 30 minutes" })
- prompt: <any natural language task for Creater AI>

Always use double quotes inside JSON arguments. Keep steps safe, concise (1-5 steps), and immediately runnable.
`;

export interface GeneratedSkillSuggestion {
  name: string;
  category?: string;
  description: string;
  triggers: string[];
  steps: string[];
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/i, "").trim();
  try {
    return JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
}

/**
 * Deterministic fallback builder when the local/cloud LLM is unreachable or returns malformed JSON,
 * so the user still gets a smart editable draft instead of a dead error.
 */
function buildFallbackSuggestion(prompt: string): GeneratedSkillSuggestion {
  const lower = prompt.toLowerCase();
  const steps: string[] = [];
  let category = "custom";

  if (/\b(cpu|ram|battery|system|health|laptop|pc)\b/.test(lower)) {
    steps.push("system.info({})");
    category = "system";
  }
  if (/\b(process|processes|task manager|heavy apps)\b/.test(lower)) {
    steps.push('system.process_list({ "top_n": 8 })');
    category = "system";
  }
  if (/\b(git|commit|repo|branch|status)\b/.test(lower)) {
    steps.push('git.status({ "cwd": "./" })');
    category = "developer";
  }
  if (/\b(files?|folder|directory|src|list)\b/.test(lower)) {
    steps.push('fs.list_directory({ "path": "./" })');
    if (category === "custom") category = "filesystem";
  }
  if (/\b(youtube|music|song|lofi|video)\b/.test(lower)) {
    steps.push('computer.play_youtube({ "query": "lofi focus music", "action": "play" })');
    category = "web";
  }
  if (/\b(search|news|google|web|research)\b/.test(lower)) {
    steps.push(`web.search({ "query": ${JSON.stringify(prompt.slice(0, 80))}, "maxResults": 5 })`);
    category = "web";
  }
  if (/\b(remind|reminder|schedule|todo)\b/.test(lower)) {
    steps.push("reminder.list({})");
    category = "productivity";
  }
  if (/\b(screenshot|screen)\b/.test(lower)) {
    steps.push("system.screenshot({})");
    category = "system";
  }
  if (steps.length === 0) {
    steps.push(`prompt: ${prompt.trim()}`);
  }

  const words = prompt
    .replace(/[^a-zA-Z0-9\s]/g, " ")
    .trim()
    .split(/\s+/)
    .slice(0, 4);
  const name =
    words.length > 0
      ? words.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(" ")
      : "Custom Workflow Skill";

  return {
    name,
    category,
    description: prompt.trim().slice(0, 160),
    triggers: [name.toLowerCase(), `run ${name.toLowerCase()}`],
    steps,
  };
}

/**
 * Suggest a new skill based on a user prompt or recent interaction description.
 * Returns the suggested skill definition for user review & approval.
 */
export async function suggestSkill(
  interactionSummary: string
): Promise<GeneratedSkillSuggestion | null> {
  log.info("Suggesting a new skill...");

  const messages: ChatMessage[] = [
    { role: "system", content: SKILL_PROMPT },
    { role: "user", content: `Create a reusable skill for:\n\n${interactionSummary}` },
  ];

  try {
    const response = await chat({
      model: Models.PRIMARY,
      messages,
      options: { ...GenerationPresets.precise, num_ctx: DEFAULT_NUM_CTX, num_predict: 512 },
      format: "json",
    });

    const parsed = extractJsonObject(response);
    if (!parsed || typeof parsed.name !== "string" || !Array.isArray(parsed.steps) || parsed.steps.length === 0) {
      log.warn("Generated skill is invalid or empty — using smart deterministic draft");
      return buildFallbackSuggestion(interactionSummary);
    }

    return {
      name: String(parsed.name).trim(),
      category: typeof parsed.category === "string" ? parsed.category.trim().toLowerCase() : "custom",
      description: typeof parsed.description === "string" ? parsed.description.trim() : interactionSummary.slice(0, 140),
      triggers: Array.isArray(parsed.triggers)
        ? parsed.triggers.map((t) => String(t).trim()).filter(Boolean)
        : [String(parsed.name).trim().toLowerCase()],
      steps: parsed.steps.map((s) => String(s).trim()).filter(Boolean),
    };
  } catch (e) {
    log.warn("LLM skill generation unavailable — using smart deterministic draft", {
      error: e instanceof Error ? e.message : String(e),
    });
    return buildFallbackSuggestion(interactionSummary);
  }
}
