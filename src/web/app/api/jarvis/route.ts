import { NextResponse } from "next/server";
import { initDatabase } from "@memory/db.js";
import { getRamSnapshot } from "../../../../runtime/ramGuard.js";
import { getVectorBackendInfo } from "@memory/vector.js";
import { llmSemanticCache } from "@llm/semanticCache.js";
import {
  listPowerTools,
  invokePowerTool,
  updatePowerToolSettings,
  resetPowerToolSettings,
} from "@tools/powerTools.js";
import { listFabricPatterns } from "@skills/fabricPatterns.js";
import { getComposioStatus } from "../../../../mcp/composioBridge.js";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    initDatabase();
    return NextResponse.json({
      success: true,
      data: {
        ram: getRamSnapshot(),
        vectorStore: getVectorBackendInfo(),
        semanticCache: llmSemanticCache.getStats(),
        composio: getComposioStatus(),
        powerTools: listPowerTools(),
        fabricSkills: listFabricPatterns(),
      },
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    initDatabase();
    const body = (await request.json()) as {
      tool?: string;
      args?: Record<string, unknown>;
    };
    if (!body?.tool) {
      return NextResponse.json({ success: false, error: "Missing tool name" }, { status: 400 });
    }
    const result = await invokePowerTool(body.tool, body.args ?? {});
    return NextResponse.json({ success: result.ok, data: result });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    initDatabase();
    const body = (await request.json()) as {
      tool?: string;
      enabled?: boolean;
      customDescription?: string | null;
      customTrigger?: string | null;
    };
    if (!body?.tool) {
      return NextResponse.json({ success: false, error: "Missing tool name" }, { status: 400 });
    }
    const updated = updatePowerToolSettings(body.tool, {
      enabled: body.enabled,
      customDescription: body.customDescription,
      customTrigger: body.customTrigger,
    });
    if (!updated) {
      return NextResponse.json({ success: false, error: `Unknown tool: ${body.tool}` }, { status: 404 });
    }
    return NextResponse.json({ success: true, data: updated });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  try {
    initDatabase();
    const url = new URL(request.url);
    const tool = url.searchParams.get("tool");
    if (!tool) {
      return NextResponse.json({ success: false, error: "Missing tool query param" }, { status: 400 });
    }
    const ok = resetPowerToolSettings(tool);
    return NextResponse.json({ success: ok, data: { tool, reset: ok } });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
