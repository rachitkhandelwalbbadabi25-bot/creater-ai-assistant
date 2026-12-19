import { initDatabase } from "@memory/db.js";
import { invokePowerTool } from "@tools/powerTools.js";
import { splitCompoundTasks, inferSpecialistRole } from "../../../../../orchestration/dynamicSwarm.js";

export const dynamic = "force-dynamic";

/**
 * Live Server-Sent Events (SSE) endpoint for `/jarvis` dashboard.
 * Streams real-time step updates as parallel sub-agents or Power Tools execute.
 */
export async function POST(request: Request) {
  initDatabase();
  const body = (await request.json()) as {
    tool?: string;
    args?: Record<string, unknown>;
  };

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, payload: unknown) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`));
      };

      const toolName = body?.tool ?? "";
      if (!toolName) {
        send("error", { error: "Missing tool name" });
        controller.close();
        return;
      }

      const startMs = Date.now();
      send("status", { stage: "starting", tool: toolName, at: new Date().toISOString() });

      if (toolName === "run_parallel_swarm" && typeof body.args?.goal === "string") {
        const subTasks = splitCompoundTasks(body.args.goal);
        const workers = subTasks.map((t, idx) => ({
          id: idx + 1,
          ...inferSpecialistRole(t),
          task: t,
        }));
        send("workers", { count: workers.length, workers });
      }

      try {
        const result = await invokePowerTool(toolName, body.args ?? {});
        send("done", {
          ok: result.ok,
          tool: toolName,
          durationMs: Date.now() - startMs,
          result: result.result,
          error: result.error,
        });
      } catch (err) {
        send("error", {
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        controller.close();
      }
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
