import { NextResponse } from "next/server";
import { getAutonomyState, setAutonomyLevel, type AutonomyLevel } from "../../../../runtime/autonomy.js";
import {
  getCustomWakePhrases,
  setCustomWakePhrases,
  listVoiceMacros,
  saveVoiceMacro,
  deleteVoiceMacro,
} from "../../../../voice/voiceMacros.js";
import {
  listTrackedMemories,
  saveTrackedMemory,
  setMemoryPinned,
  runForgettingCurveSweep,
} from "../../../../memory/memoryDecay.js";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return NextResponse.json({
      success: true,
      data: {
        autonomy: getAutonomyState(),
        wakePhrases: getCustomWakePhrases(),
        voiceMacros: listVoiceMacros(),
        trackedMemories: listTrackedMemories({ limit: 40 }),
      },
    });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as {
      action?: string;
      level?: AutonomyLevel;
      phrases?: string[];
      phrase?: string;
      steps?: string[];
      id?: string;
      content?: string;
      category?: string;
      pinned?: boolean;
    };

    switch (body.action) {
      case "set_autonomy": {
        if (body.level !== "safe" && body.level !== "copilot" && body.level !== "full_auto") {
          return NextResponse.json({ success: false, error: "Invalid autonomy level" }, { status: 400 });
        }
        return NextResponse.json({ success: true, data: setAutonomyLevel(body.level) });
      }
      case "set_wake_phrases": {
        return NextResponse.json({
          success: true,
          data: { wakePhrases: setCustomWakePhrases(body.phrases ?? []) },
        });
      }
      case "save_voice_macro": {
        if (!body.phrase?.trim() || !Array.isArray(body.steps) || body.steps.length === 0) {
          return NextResponse.json({ success: false, error: "Phrase and steps required" }, { status: 400 });
        }
        return NextResponse.json({
          success: true,
          data: saveVoiceMacro({ id: body.id, phrase: body.phrase, steps: body.steps }),
        });
      }
      case "delete_voice_macro": {
        if (!body.id) {
          return NextResponse.json({ success: false, error: "Macro id required" }, { status: 400 });
        }
        return NextResponse.json({ success: true, data: { deleted: deleteVoiceMacro(body.id) } });
      }
      case "save_memory": {
        if (!body.content?.trim()) {
          return NextResponse.json({ success: false, error: "Memory content required" }, { status: 400 });
        }
        return NextResponse.json({
          success: true,
          data: saveTrackedMemory({
            content: body.content,
            category: body.category,
            pinned: body.pinned,
          }),
        });
      }
      case "pin_memory": {
        if (!body.id) {
          return NextResponse.json({ success: false, error: "Memory id required" }, { status: 400 });
        }
        return NextResponse.json({
          success: true,
          data: { updated: setMemoryPinned(body.id, Boolean(body.pinned)) },
        });
      }
      case "sweep_memory": {
        return NextResponse.json({ success: true, data: runForgettingCurveSweep() });
      }
      default:
        return NextResponse.json({ success: false, error: `Unknown action: ${String(body.action)}` }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
