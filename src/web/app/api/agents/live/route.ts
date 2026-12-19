import {
  getAgentsHubSnapshot,
  subscribeAgentEvents,
} from "../../../../../orchestration/agentTelemetry.js";

export const dynamic = "force-dynamic";

/**
 * Live SSE stream for the `/agents` Control Room UI.
 * Pushes real-time agent spawns, completions, errors, and newly learned rules.
 */
export async function GET(request: Request) {
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    start(controller) {
      const send = (event: string, data: unknown) => {
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          // stream closed
        }
      };

      // Initial snapshot
      send("snapshot", getAgentsHubSnapshot());

      const unsubscribe = subscribeAgentEvents((ev) => {
        send("agent_event", ev);
        send("snapshot", getAgentsHubSnapshot());
      });

      const heartbeat = setInterval(() => {
        send("ping", { at: Date.now() });
      }, 15_000);

      request.signal.addEventListener("abort", () => {
        clearInterval(heartbeat);
        unsubscribe();
        try {
          controller.close();
        } catch {
          // already closed
        }
      });
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
