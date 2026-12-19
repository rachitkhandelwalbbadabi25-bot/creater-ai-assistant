import { NextResponse } from "next/server";
import {
  listChatThreads,
  createChatThread,
  updateChatThread,
  deleteChatThread,
  getThreadMessages,
  appendThreadMessage,
  exportThreadAsMarkdown,
} from "../../../../memory/chatThreads.js";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const threadId = url.searchParams.get("threadId");
    const exportMd = url.searchParams.get("export") === "md";
    const search = url.searchParams.get("q") ?? undefined;

    if (threadId && exportMd) {
      const markdown = exportThreadAsMarkdown(threadId);
      return NextResponse.json({ success: true, data: { threadId, markdown } });
    }
    if (threadId) {
      return NextResponse.json({
        success: true,
        data: { threadId, messages: getThreadMessages(threadId) },
      });
    }
    return NextResponse.json({
      success: true,
      data: { threads: listChatThreads(search) },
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
      title?: string;
      threadId?: string;
      id?: string;
      role?: "user" | "assistant";
      content?: string;
      confidence?: string;
    };

    if (body.action === "append_message" && body.threadId && body.role && body.content) {
      const saved = appendThreadMessage({
        id: body.id,
        threadId: body.threadId,
        role: body.role,
        content: body.content,
        confidence: body.confidence,
      });
      return NextResponse.json({ success: true, data: saved });
    }

    const created = createChatThread(body.title ?? "New Chat", body.threadId);
    return NextResponse.json({ success: true, data: created });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}

export async function PATCH(request: Request) {
  try {
    const body = (await request.json()) as { id?: string; title?: string; pinned?: boolean };
    if (!body.id) {
      return NextResponse.json({ success: false, error: "Thread id required" }, { status: 400 });
    }
    const ok = updateChatThread(body.id, { title: body.title, pinned: body.pinned });
    return NextResponse.json({ success: ok, data: { updated: ok } });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}

export async function DELETE(request: Request) {
  try {
    const url = new URL(request.url);
    const id = url.searchParams.get("id");
    if (!id) {
      return NextResponse.json({ success: false, error: "Thread id required" }, { status: 400 });
    }
    const ok = deleteChatThread(id);
    return NextResponse.json({ success: ok, data: { deleted: ok } });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
