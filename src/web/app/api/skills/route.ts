import { NextResponse } from "next/server";
import { initDatabase } from "@memory/db.js";
import { loadPersistedSettings } from "@config/settings.js";
import {
  loadAllSkills,
  saveSkill,
  deleteSkill,
  getSkillByIdentifier,
} from "@skills/manager.js";
import { executeSkill } from "@skills/runner.js";
import { suggestSkill } from "@skills/generator.js";
import {
  listLearnedLessons,
  getSkillPromotionCandidates,
  promoteLessonToSkill,
} from "../../../../intelligence/proceduralMemory.js";
import {
  listSemanticSkills,
  deleteSemanticSkill,
} from "../../../../intelligence/semanticSkillReplay.js";

export const dynamic = "force-dynamic";

function ensureReady() {
  initDatabase();
  try {
    loadPersistedSettings();
  } catch {
    // non-fatal
  }
}

export async function GET() {
  try {
    ensureReady();
    const skills = loadAllSkills();
    const learnedLessons = listLearnedLessons(24);
    const promotionCandidates = getSkillPromotionCandidates(12);
    const webSkills = listSemanticSkills(24);

    const customSkillsCount = skills.filter((s) => s.source === "markdown").length;
    const builtinSkillsCount = skills.filter((s) => s.source === "builtin").length;
    const learnedSkillsCount = skills.filter((s) => s.source === "sqlite" || s.category === "learned").length;
    const totalRuns =
      skills.reduce((sum, s) => sum + (s.usageCount ?? 0), 0) +
      webSkills.reduce((sum, s) => sum + (s.successCount ?? 0), 0);

    return NextResponse.json({
      success: true,
      data: {
        skills,
        learnedLessons,
        promotionCandidates,
        webSkills,
        stats: {
          totalSkills: skills.length + webSkills.length,
          customSkills: customSkillsCount,
          builtinSkills: builtinSkillsCount,
          learnedSkills: learnedSkillsCount,
          webSkills: webSkills.length,
          candidatesCount: promotionCandidates.length,
          totalRuns,
        },
      },
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    ensureReady();
    const body = (await req.json()) as {
      action?: string;
      id?: string;
      kind?: "skill" | "web";
      name?: string;
      description?: string;
      category?: string;
      triggers?: string[] | string;
      steps?: string[];
      previousFileName?: string;
      prompt?: string;
      lessonId?: string;
    };

    const action = body.action;

    if (action === "create" || action === "update") {
      const name = (body.name || "").trim();
      const description = (body.description || "").trim();
      const category = (body.category || "custom").trim().toLowerCase();
      const triggers = Array.isArray(body.triggers)
        ? body.triggers.map((t) => String(t).trim()).filter(Boolean)
        : typeof body.triggers === "string"
          ? body.triggers
              .split(",")
              .map((t) => t.trim())
              .filter(Boolean)
          : [];
      const steps = Array.isArray(body.steps)
        ? body.steps.map((s) => String(s).trim()).filter(Boolean)
        : [];

      if (!name) {
        return NextResponse.json({ success: false, error: "Skill name is required." }, { status: 400 });
      }
      if (steps.length === 0) {
        return NextResponse.json({ success: false, error: "Add at least one step to save the skill." }, { status: 400 });
      }

      const saved = saveSkill({
        id: body.id,
        name,
        description,
        category,
        triggers: triggers.length > 0 ? triggers : [name.toLowerCase()],
        steps,
        previousFileName: body.previousFileName,
      });

      return NextResponse.json({ success: true, skill: saved });
    }

    if (action === "delete") {
      const id = (body.id || "").trim();
      if (!id) {
        return NextResponse.json({ success: false, error: "Skill ID is required." }, { status: 400 });
      }
      if (body.kind === "web") {
        const ok = deleteSemanticSkill(id);
        return NextResponse.json({ success: ok, error: ok ? undefined : "Web skill not found." });
      }
      const res = deleteSkill(id);
      return NextResponse.json({
        success: res.deleted,
        name: res.name,
        error: res.deleted ? undefined : "Skill not found.",
      });
    }

    if (action === "run") {
      const id = (body.id || "").trim();
      if (!id) {
        return NextResponse.json({ success: false, error: "Skill ID is required to run." }, { status: 400 });
      }
      const skill = getSkillByIdentifier(id);
      if (!skill) {
        return NextResponse.json({ success: false, error: `Skill "${id}" not found.` }, { status: 404 });
      }
      const report = await executeSkill(skill, {
        channel: "web",
        inputText: typeof body.prompt === "string" ? body.prompt : undefined,
      });
      return NextResponse.json({ success: true, report });
    }

    if (action === "generate") {
      const prompt = (body.prompt || "").trim();
      if (!prompt) {
        return NextResponse.json(
          { success: false, error: "Describe what you want the skill to do." },
          { status: 400 }
        );
      }
      const suggestion = await suggestSkill(prompt);
      if (!suggestion) {
        return NextResponse.json(
          { success: false, error: "Could not generate a skill draft. Try describing the steps more specifically." },
          { status: 422 }
        );
      }
      return NextResponse.json({ success: true, suggestion });
    }

    if (action === "promote") {
      const lessonId = (body.lessonId || "").trim();
      if (!lessonId) {
        return NextResponse.json({ success: false, error: "lessonId is required." }, { status: 400 });
      }
      const res = await promoteLessonToSkill(lessonId);
      return NextResponse.json(res, { status: res.success ? 200 : 400 });
    }

    return NextResponse.json({ success: false, error: `Unsupported action: ${action}` }, { status: 400 });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
