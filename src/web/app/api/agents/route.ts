import { NextResponse } from "next/server";
import {
  getAgentsHubSnapshot,
  createCustomAgent,
  updateCustomAgent,
  deleteCustomAgent,
  addEvolutionRule,
  deleteEvolutionRule,
  cancelLiveAgent,
} from "../../../../orchestration/agentTelemetry.js";
import { decomposeAndRunParallel } from "../../../../orchestration/dynamicSwarm.js";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return NextResponse.json({
      success: true,
      data: getAgentsHubSnapshot(),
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
      name?: string;
      role?: string;
      systemPrompt?: string;
      model?: string;
      id?: string;
      goal?: string;
      rule?: string;
      feedbackType?: "positive" | "correction" | "auto_lesson";
    };

    switch (body.action) {
      case "create_agent": {
        if (!body.name?.trim() || !body.role?.trim()) {
          return NextResponse.json({ success: false, error: "Name and role are required" }, { status: 400 });
        }
        const created = createCustomAgent({
          name: body.name,
          role: body.role,
          systemPrompt: body.systemPrompt?.trim() || `You are ${body.name} (${body.role}). Reply clearly in Hinglish.`,
          model: body.model || "qwen3:4b",
        });
        return NextResponse.json({ success: true, data: created });
      }
      case "update_agent": {
        if (!body.id) {
          return NextResponse.json({ success: false, error: "Agent id required" }, { status: 400 });
        }
        const updated = updateCustomAgent(body.id, {
          name: body.name,
          role: body.role,
          systemPrompt: body.systemPrompt,
          model: body.model,
        });
        if (!updated) {
          return NextResponse.json({ success: false, error: "Custom agent not found" }, { status: 404 });
        }
        return NextResponse.json({ success: true, data: updated });
      }
      case "delete_agent": {
        if (!body.id) {
          return NextResponse.json({ success: false, error: "Agent id required" }, { status: 400 });
        }
        return NextResponse.json({ success: true, data: { deleted: deleteCustomAgent(body.id) } });
      }
      case "cancel_agent": {
        if (!body.id) {
          return NextResponse.json({ success: false, error: "Agent id required" }, { status: 400 });
        }
        return NextResponse.json({ success: true, data: { cancelled: cancelLiveAgent(body.id) } });
      }
      case "teach_rule": {
        if (!body.rule?.trim()) {
          return NextResponse.json({ success: false, error: "Rule text is required" }, { status: 400 });
        }
        const saved = addEvolutionRule(body.rule, body.feedbackType ?? "correction", "agents-hub");
        return NextResponse.json({ success: true, data: saved });
      }
      case "delete_rule": {
        if (!body.id) {
          return NextResponse.json({ success: false, error: "Rule id required" }, { status: 400 });
        }
        return NextResponse.json({ success: true, data: { deleted: deleteEvolutionRule(body.id) } });
      }
      case "run_swarm": {
        if (!body.goal?.trim()) {
          return NextResponse.json({ success: false, error: "Goal is required" }, { status: 400 });
        }
        const swarmRes = await decomposeAndRunParallel(body.goal, { maxConcurrency: 2 });
        return NextResponse.json({ success: true, data: swarmRes });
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
