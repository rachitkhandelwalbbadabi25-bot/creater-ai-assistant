// Route updated for CUA native execution, autonomous social DOM operator & session isolation
import { processMessageStreaming } from "@graph/supervisor.js";
import { initDatabase } from "@memory/db.js";
import { loadPersistedSettings } from "@config/settings.js";
import { startNewConversationSession } from "@memory/shortTerm.js";
import { conversationStateEngine } from "../../../../conversation/state/ConversationStateEngine.js";
import { clearTaskContext } from "../../../../conversation/taskContextStore.js";
import { clearPendingActionApproval } from "../../../../conversation/pendingIntentStore.js";
import { startScheduler } from "@proactive/scheduler.js";

// Ensure database, persisted cloud/model settings, and scheduler background loop are initialized lazily in web runtime
let runtimeInitialized = false;
function ensureWebRuntimeInitialized() {
  if (runtimeInitialized) return;
  runtimeInitialized = true;
  try {
    initDatabase();
    loadPersistedSettings();
    startScheduler();
  } catch {}
}

export async function POST(req: Request) {
  ensureWebRuntimeInitialized();
  try {
    const body = (await req.json()) as {
      message?: string;
      sessionId?: string;
      action?: string;
      channel?: "web" | "voice";
    };

    if (body.action === "reset") {
      clearTaskContext("web", body.sessionId);
      clearTaskContext("voice", body.sessionId);
      clearPendingActionApproval("web", body.sessionId);
      clearPendingActionApproval("voice", body.sessionId);
      const nextSessionId = startNewConversationSession("web", body.sessionId);
      conversationStateEngine.resetSession("web", nextSessionId);
      if (nextSessionId !== body.sessionId) {
        clearTaskContext("web", nextSessionId);
        clearTaskContext("voice", nextSessionId);
        clearPendingActionApproval("web", nextSessionId);
        clearPendingActionApproval("voice", nextSessionId);
      }
      return new Response(JSON.stringify({ ok: true, sessionId: nextSessionId }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    const message = (body.message ?? "").trim();
    if (!message) {
      return new Response(JSON.stringify({ error: "Message cannot be empty" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const sessionId = body.sessionId;
    const channel = body.channel === "voice" ? "voice" : "web";

    const stream = new ReadableStream({
      async start(controller) {
        let closed = false;
        const safeEnqueue = (text: string) => {
          if (closed || req.signal.aborted) return;
          try {
            controller.enqueue(new TextEncoder().encode(text));
          } catch {
            closed = true;
          }
        };
        const onAbort = () => {
          closed = true;
        };
        req.signal.addEventListener("abort", onAbort, { once: true });

        try {
          await processMessageStreaming(message, channel, safeEnqueue, sessionId, req.signal);
          if (!closed) {
            closed = true;
            controller.close();
          }
        } catch (error: unknown) {
          console.error("Streaming error:", error);
          if (!closed) {
            closed = true;
            controller.error(error);
          }
        } finally {
          req.signal.removeEventListener("abort", onAbort);
        }
      },
      cancel() {
        // Client disconnected cleanly; stop enqueuing chunks
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
      },
    });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return new Response(JSON.stringify({ error: errorMessage }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
}
