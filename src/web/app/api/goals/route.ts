import { NextResponse } from "next/server";
import {
  listGoalRuns,
  planTeamGoal,
  executeGoalRun,
  replayGoalFromStep,
} from "../../../../orchestration/goalRunner.js";
import {
  evolveCustomAgentPrompt,
  runDreamModeConsolidation,
} from "../../../../orchestration/promptEvolver.js";
import {
  listDynamicPowerTools,
  createAndTestDynamicTool,
  deleteDynamicPowerTool,
  synthesizeDynamicToolFromSpec,
} from "../../../../tools/selfCodingToolMaker.js";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return NextResponse.json({
      success: true,
      data: {
        goals: listGoalRuns(20),
        dynamicTools: listDynamicPowerTools(),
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
      goal?: string;
      goalId?: string;
      stepIndex?: number;
      editedInstruction?: string;
      parallelTeam?: boolean;
      agentId?: string;
      feedback?: string;
      spec?: string;
      name?: string;
      description?: string;
      trigger?: string;
      code?: string;
      id?: string;
    };

    switch (body.action) {
      case "plan_goal": {
        if (!body.goal?.trim()) {
          return NextResponse.json({ success: false, error: "Goal required" }, { status: 400 });
        }
        return NextResponse.json({ success: true, data: planTeamGoal(body.goal) });
      }
      case "run_goal": {
        if (!body.goalId) {
          return NextResponse.json({ success: false, error: "goalId required" }, { status: 400 });
        }
        const ran = await executeGoalRun(body.goalId, { parallelTeam: Boolean(body.parallelTeam) });
        return NextResponse.json({ success: true, data: ran });
      }
      case "replay_step": {
        if (!body.goalId || typeof body.stepIndex !== "number") {
          return NextResponse.json({ success: false, error: "goalId and stepIndex required" }, { status: 400 });
        }
        const replayed = await replayGoalFromStep(body.goalId, body.stepIndex, body.editedInstruction);
        return NextResponse.json({ success: true, data: replayed });
      }
      case "evolve_agent": {
        if (!body.agentId || !body.feedback?.trim()) {
          return NextResponse.json({ success: false, error: "agentId and feedback required" }, { status: 400 });
        }
        const evolved = await evolveCustomAgentPrompt({
          agentId: body.agentId,
          feedback: body.feedback,
        });
        return NextResponse.json({ success: Boolean(evolved), data: evolved });
      }
      case "dream_mode": {
        const report = await runDreamModeConsolidation();
        return NextResponse.json({ success: true, data: report });
      }
      case "make_tool": {
        if (body.code && body.name) {
          const res = await createAndTestDynamicTool({
            name: body.name,
            description: body.description ?? body.name,
            trigger: body.trigger,
            code: body.code,
          });
          return NextResponse.json({ success: res.ok, data: res });
        }
        if (!body.spec?.trim()) {
          return NextResponse.json({ success: false, error: "spec or name+code required" }, { status: 400 });
        }
        const synth = await synthesizeDynamicToolFromSpec(body.spec);
        return NextResponse.json({ success: synth.ok, data: synth });
      }
      case "delete_dynamic_tool": {
        if (!body.id && !body.name) {
          return NextResponse.json({ success: false, error: "id or name required" }, { status: 400 });
        }
        return NextResponse.json({
          success: true,
          data: { deleted: deleteDynamicPowerTool(body.id ?? body.name ?? "") },
        });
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
