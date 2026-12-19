import { describe, test, expect } from "bun:test";
import {
  isSensitiveComposioAction,
  listComposioTools,
  callComposioTool,
} from "../src/mcp/composioBridge.js";
import { handlePhoneRemoteCommand } from "../src/bot/remoteControl.js";
import { listPowerTools } from "../src/tools/powerTools.js";

describe("Phase 7: Composio MCP Bridge & Phone-to-Laptop Remote Control", () => {
  test("Composio safety gate blocks unconfirmed send/delete actions and allows read actions", async () => {
    expect(isSensitiveComposioAction("GMAIL_SEND_EMAIL")).toBe(true);
    expect(isSensitiveComposioAction("NOTION_DELETE_PAGE")).toBe(true);
    expect(isSensitiveComposioAction("GMAIL_LIST_MESSAGES")).toBe(false);
    expect(isSensitiveComposioAction("GOOGLECALENDAR_LIST_EVENTS")).toBe(false);

    const blocked = await callComposioTool(
      "GMAIL_SEND_EMAIL",
      { to: "test@example.com" },
      { mcpUrl: "https://mock.composio.dev/mcp", confirmed: false }
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.requiresConfirmation).toBe(true);

    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              tools: [
                { name: "GMAIL_LIST_MESSAGES", description: "List inbox emails" },
                { name: "GOOGLECALENDAR_LIST_EVENTS", description: "List calendar events" },
              ],
            },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          result: { messages: ["Meeting at 5 PM"] },
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const tools = await listComposioTools({
      mcpUrl: "https://mock.composio.dev/mcp",
      apiKey: "test-key",
      fetchFn: mockFetch,
    });
    expect(tools.length).toBe(2);

    const readCall = await callComposioTool(
      "GMAIL_LIST_MESSAGES",
      { maxResults: 5 },
      { mcpUrl: "https://mock.composio.dev/mcp", fetchFn: mockFetch }
    );
    expect(readCall.ok).toBe(true);
  });

  test("handlePhoneRemoteCommand executes /doctor, /apps, /skills and passes non-commands through", async () => {
    const doctor = await handlePhoneRemoteCommand("/doctor");
    expect(doctor.handled).toBe(true);
    expect(doctor.reply).toContain("Laptop Doctor");
    expect(doctor.reply).toContain("RAM:");

    const apps = await handlePhoneRemoteCommand("/apps");
    expect(apps.handled).toBe(true);
    expect(apps.reply).toContain("Composio MCP");

    const skills = await handlePhoneRemoteCommand("/skills");
    expect(skills.handled).toBe(true);
    expect(skills.reply).toContain("summarize_hinglish");

    const normalChat = await handlePhoneRemoteCommand("kya haal hai bro");
    expect(normalChat.handled).toBe(false);
  });

  test("Power Tools registry includes composio_apps (14 total superpowers)", () => {
    const names = listPowerTools().map((t) => t.name);
    expect(names).toContain("composio_apps");
    expect(names.length).toBeGreaterThanOrEqual(14);
  });
});
