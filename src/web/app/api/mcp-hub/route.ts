import { NextResponse } from "next/server";
import {
  listMcpHubServers,
  addMcpHubServer,
  toggleMcpHubServer,
  deleteMcpHubServer,
  discoverMcpServerTools,
  callMcpHubTool,
} from "../../../../mcp/universalMcpHub.js";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return NextResponse.json({
      success: true,
      data: { servers: listMcpHubServers() },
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
      id?: string;
      name?: string;
      url?: string;
      authHeader?: string;
      enabled?: boolean;
      toolName?: string;
      arguments?: Record<string, unknown>;
      confirmed?: boolean;
    };

    switch (body.action) {
      case "add": {
        if (!body.name?.trim() || !body.url?.trim()) {
          return NextResponse.json({ success: false, error: "name and url required" }, { status: 400 });
        }
        return NextResponse.json({
          success: true,
          data: addMcpHubServer({ name: body.name, url: body.url, authHeader: body.authHeader }),
        });
      }
      case "toggle": {
        if (!body.id) return NextResponse.json({ success: false, error: "id required" }, { status: 400 });
        return NextResponse.json({
          success: true,
          data: { updated: toggleMcpHubServer(body.id, Boolean(body.enabled)) },
        });
      }
      case "delete": {
        if (!body.id) return NextResponse.json({ success: false, error: "id required" }, { status: 400 });
        return NextResponse.json({
          success: true,
          data: { deleted: deleteMcpHubServer(body.id) },
        });
      }
      case "discover": {
        if (!body.id) return NextResponse.json({ success: false, error: "id required" }, { status: 400 });
        const disc = await discoverMcpServerTools(body.id);
        return NextResponse.json({ success: disc.ok, data: disc });
      }
      case "call": {
        if (!body.id || !body.toolName) {
          return NextResponse.json({ success: false, error: "id and toolName required" }, { status: 400 });
        }
        const res = await callMcpHubTool({
          serverId: body.id,
          toolName: body.toolName,
          arguments: body.arguments,
          confirmed: body.confirmed,
        });
        return NextResponse.json({ success: res.ok, data: res });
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
