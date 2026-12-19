// ════════════════════════════════════════════════════════════════════════════════
// src/skills/fabricPatterns.ts — Zero-RAM Battle-Tested Fabric Skill Patterns
// Ready-made high-signal prompt skills (Hinglish & English friendly) that run
// directly on local qwen2.5:3b / 1.5b with 0 MB extra RAM overhead.
// ════════════════════════════════════════════════════════════════════════════════

import { chat } from "@llm/client.js";
import { Models } from "@config/models.js";

export interface FabricPattern {
  id: string;
  name: string;
  description: string;
  tags: string[];
  systemPrompt: string;
}

export const FABRIC_PATTERNS: Record<string, FabricPattern> = {
  extract_wisdom: {
    id: "extract_wisdom",
    name: "Extract Wisdom",
    description: "Pulls top insights, actionable takeaways, and memorable quotes from any text or transcript.",
    tags: ["summary", "learning", "youtube"],
    systemPrompt:
      "Extract the highest-value insights from the input. Output clean sections: 1) Core Summary (3 bullets), 2) Key Ideas (5 bullets), 3) Actionable Next Steps (3 bullets). Keep it crisp and direct.",
  },
  summarize_hinglish: {
    id: "summarize_hinglish",
    name: "Hinglish Summary",
    description: "Summarizes any article, PDF, or notes in natural, friendly Hinglish.",
    tags: ["hinglish", "summary", "notes"],
    systemPrompt:
      "Summarize the given content in natural, friendly Hinglish (Hindi + English mix, like a smart Indian friend). Give a 2-line TL;DR followed by 4-6 crisp bullet points.",
  },
  analyze_logs: {
    id: "analyze_logs",
    name: "Analyze Error Logs",
    description: "Finds root cause and exact fix from stack traces or terminal logs.",
    tags: ["debug", "code", "logs"],
    systemPrompt:
      "Analyze the provided error logs/stack trace. Output: 1) Exact Root Cause, 2) Affected File/Line, 3) Step-by-Step Fix. Be concise and technical.",
  },
  review_code: {
    id: "review_code",
    name: "Code Review",
    description: "Reviews code for real bugs, edge cases, and performance issues.",
    tags: ["code", "review", "quality"],
    systemPrompt:
      "Review the provided code for real bugs, security risks, and performance bottlenecks. Skip nitpicks. For each issue list: Location, Problem, and Exact Fix.",
  },
  write_email: {
    id: "write_email",
    name: "Draft Crisp Email",
    description: "Turns rough notes into a polished, concise professional email.",
    tags: ["email", "writing", "work"],
    systemPrompt:
      "Turn the user's rough notes into a clear, polite, concise email with a strong Subject line. Avoid robotic corporate fluff.",
  },
  create_quiz: {
    id: "create_quiz",
    name: "Study Quiz & Flashcards",
    description: "Generates 5 active-recall Q&A flashcards from study notes or PDFs.",
    tags: ["study", "flashcards", "exam"],
    systemPrompt:
      "Create 5 crisp active-recall Q&A flashcards from the input material to test deep understanding. Format as Q1/A1 through Q5/A5.",
  },
  meeting_actions: {
    id: "meeting_actions",
    name: "Meeting Action Items",
    description: "Extracts decisions, owners, and deadlines from meeting transcripts.",
    tags: ["meetings", "tasks", "work"],
    systemPrompt:
      "Extract structured meeting outcomes: 1) Key Decisions, 2) Action Items (with Owner & Deadline if mentioned), 3) Open Questions.",
  },
  compare_options: {
    id: "compare_options",
    name: "Compare Options",
    description: "Creates a clear pros/cons comparison and a direct recommendation.",
    tags: ["decision", "research"],
    systemPrompt:
      "Compare the given options objectively in a clean Markdown table (Pros, Cons, Best For) and end with a clear 1-line recommendation.",
  },
  explain_simple: {
    id: "explain_simple",
    name: "Explain Like a Friend",
    description: "Explains complex technical concepts simply with a real-life Indian analogy.",
    tags: ["learning", "hinglish", "explain"],
    systemPrompt:
      "Explain this concept simply in Hinglish using a relatable everyday analogy, then give one tiny concrete example.",
  },
  daily_plan: {
    id: "daily_plan",
    name: "Prioritized Daily Plan",
    description: "Turns a messy to-do dump into a focused time-blocked schedule.",
    tags: ["productivity", "planning"],
    systemPrompt:
      "Organize the user's tasks into: 1) Top 3 Must-Do Priorities, 2) Quick Wins (<15 min), 3) Defer/Later. Keep it realistic for one day.",
  },
};

export function listFabricPatterns(): FabricPattern[] {
  return Object.values(FABRIC_PATTERNS);
}

export function getFabricPattern(id: string): FabricPattern | null {
  return FABRIC_PATTERNS[id.trim().toLowerCase()] ?? null;
}

/**
 * Runs a built-in Fabric skill pattern on any text input using local Ollama (or custom executor).
 */
export async function runFabricPattern(
  patternId: string,
  inputText: string,
  options: {
    model?: string;
    invokeLlm?: (systemPrompt: string, userInput: string) => Promise<string>;
  } = {}
): Promise<{ ok: boolean; patternId: string; output?: string; error?: string }> {
  const pattern = getFabricPattern(patternId);
  if (!pattern) {
    return {
      ok: false,
      patternId,
      error: `Unknown Fabric pattern "${patternId}". Available: ${Object.keys(FABRIC_PATTERNS).join(", ")}`,
    };
  }

  try {
    const output = options.invokeLlm
      ? await options.invokeLlm(pattern.systemPrompt, inputText)
      : await chat({
          model: options.model ?? Models.PRIMARY,
          messages: [
            { role: "system", content: pattern.systemPrompt },
            { role: "user", content: inputText },
          ],
          options: { temperature: 0.3, num_predict: 800 },
        });

    return { ok: true, patternId: pattern.id, output };
  } catch (err) {
    return {
      ok: false,
      patternId: pattern.id,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
