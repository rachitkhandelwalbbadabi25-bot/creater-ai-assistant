import { NextResponse } from "next/server";
import {
  getOrCreateWebhookToken,
  verifyWebhookToken,
  recordWebhookEvent,
  listWebhookEvents,
} from "../../../../proactive/webhookHub.js";
import { tryHandlePowerTool } from "../../../../graph/powerToolBridge.js";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return NextResponse.json({
      success: true,
      data: {
        token: getOrCreateWebhookToken(),
        endpoint: "/api/webhook",
        events: listWebhookEvents(25),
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
    const headerToken = request.headers.get("x-creater-token") ?? new URL(request.url).searchParams.get("token");
    if (!verifyWebhookToken(headerToken)) {
      return NextResponse.json({ success: false, error: "Invalid or missing x-creater-token" }, { status: 401 });
    }

    const body = (await request.json().catch(() => ({}))) as {
      source?: string;
      event?: string;
      command?: string;
      payload?: unknown;
    };

    let actionTaken = "Recorded event";
    let commandReply: string | undefined;

    if (body.command?.trim()) {
      const handled = await tryHandlePowerTool(body.command.trim());
      if (handled.handled) {
        actionTaken = `Executed command: ${body.command.trim()}`;
        commandReply = handled.reply;
      } else {
        actionTaken = `Queued command: ${body.command.trim()}`;
      }
    }

    const rec = recordWebhookEvent({
      source: body.source ?? "webhook",
      event: body.event ?? "trigger",
      payload: body.payload ?? body,
      actionTaken,
    });

    return NextResponse.json({
      success: true,
      data: { event: rec, reply: commandReply },
    });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
