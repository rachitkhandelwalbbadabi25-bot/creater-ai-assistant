import { describe, expect, test } from "bun:test";
import { getAutonomyLevel, setAutonomyLevel, requiresConfirmationForRisk } from "../src/runtime/autonomy.js";
import {
  compressConversationContext,
  evaluateResponseConfidence,
  generateWithAutoEscalation,
} from "../src/llm/cascadeAndFactGuard.js";
import {
  saveTrackedMemory,
  setMemoryPinned,
  runForgettingCurveSweep,
} from "../src/memory/memoryDecay.js";
import { parseFastOsControl, tryHandleFastOsControl } from "../src/tools/osFastControls.js";
import {
  setCustomWakePhrases,
  getCustomWakePhrases,
  saveVoiceMacro,
  matchVoiceMacro,
  deleteVoiceMacro,
} from "../src/voice/voiceMacros.js";
import {
  createChatThread,
  appendThreadMessage,
  getThreadMessages,
  exportThreadAsMarkdown,
  deleteChatThread,
} from "../src/memory/chatThreads.js";
import { planTeamGoal, executeGoalRun, replayGoalFromStep } from "../src/orchestration/goalRunner.js";
import { evolveCustomAgentPrompt, runDreamModeConsolidation } from "../src/orchestration/promptEvolver.js";
import { createCustomAgent, deleteCustomAgent } from "../src/orchestration/agentTelemetry.js";
import {
  createAndTestDynamicTool,
  runDynamicPowerTool,
  deleteDynamicPowerTool,
} from "../src/tools/selfCodingToolMaker.js";
import { runDesktopAutonomousAction } from "../src/tools/desktopAutonomousAgent.js";
import { runVisibleBrowserCopilot } from "../src/tools/browserCopilot.js";
import { addMcpHubServer, listMcpHubServers, deleteMcpHubServer } from "../src/mcp/universalMcpHub.js";
import { getOrCreateWebhookToken, verifyWebhookToken, recordWebhookEvent } from "../src/proactive/webhookHub.js";
import { getWifiMeshInfo, verifyMeshPin, addDropZoneItem, deleteDropZoneItem } from "../src/network/wifiMesh.js";
import { generateBattlePlanRadar } from "../src/proactive/battlePlanRadar.js";

describe("Ultimate 25-Feature Master Pack (Waves 1–4)", () => {
  test("Wave 1: Autonomy Slider (#75), Context Compressor (#36), Auto-Escalation (#84), Fact Guard (#70)", async () => {
    setAutonomyLevel("safe");
    expect(getAutonomyLevel()).toBe("safe");
    expect(requiresConfirmationForRisk("write")).toBe(true);
    setAutonomyLevel("full_auto");
    expect(requiresConfirmationForRisk("destructive")).toBe(false);
    setAutonomyLevel("copilot");

    const longMsgs = Array.from({ length: 14 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `Message ${i}: ${"x".repeat(420)}`,
    }));
    const comp = compressConversationContext(longMsgs, { maxTotalChars: 2000, keepRecent: 4 });
    expect(comp.compressed).toBe(true);
    expect(comp.savedChars).toBeGreaterThan(500);

    const guard = evaluateResponseConfidence("hello", "Here is ```unclosed code");
    expect(guard.confidence).toBe("uncertain");

    let callCount = 0;
    const esc = await generateWithAutoEscalation({
      userPrompt: "test",
      messages: [{ role: "user", content: "test" }],
      fastModel: "fast-1.5b",
      smartModel: "smart-3b",
      chatFn: async ({ model }) => {
        callCount++;
        return model === "fast-1.5b" ? "I am not sure ```broken" : "Clean verified answer from smart model.";
      },
    });
    expect(callCount).toBe(2);
    expect(esc.escalated).toBe(true);
    expect(esc.modelUsed).toBe("smart-3b");
    expect(esc.factGuard.confidence).not.toBe("uncertain");
  });

  test("Wave 1: Memory Decay/Pin (#77), OS Controls (#49), Voice Studio (#61), Multi-Chat Threads (#12)", async () => {
    const m = saveTrackedMemory({ content: "Rachit prefers Bun + TypeScript", pinned: false });
    expect(setMemoryPinned(m.id, true)).toBe(true);
    const sweep = runForgettingCurveSweep();
    expect(sweep.pinnedCount).toBeGreaterThanOrEqual(1);

    expect(parseFastOsControl("volume 45 kar")?.type).toBe("volume_set");
    expect(parseFastOsControl("brightness 70")?.type).toBe("brightness_set");
    const dryOs = await tryHandleFastOsControl("mute", { dryRun: true });
    expect(dryOs.handled).toBe(true);

    setCustomWakePhrases(["hey creater", "oye jarvis"]);
    expect(getCustomWakePhrases()).toContain("oye jarvis");
    const vm = saveVoiceMacro({ phrase: "test night mode", steps: ["brightness 25", "volume 15"] });
    expect(matchVoiceMacro("test night mode")?.id).toBe(vm.id);
    expect(deleteVoiceMacro(vm.id)).toBe(true);

    const th = createChatThread("Wave 1 Thread");
    appendThreadMessage({ threadId: th.id, role: "user", content: "Hi bro" });
    appendThreadMessage({ threadId: th.id, role: "assistant", content: "Hello!" });
    expect(getThreadMessages(th.id).length).toBe(2);
    expect(exportThreadAsMarkdown(th.id)).toContain("Wave 1 Thread");
    expect(deleteChatThread(th.id)).toBe(true);
  });

  test("Wave 2: Goal Mode (#16), Time-Travel Checkpoints (#34), Prompt Evolver (#33), Dream (#57), Tool Maker (#17)", async () => {
    const planned = planTeamGoal("Task A and Task B", false);
    expect(planned.steps.length).toBe(2);

    const ran = await executeGoalRun(planned.id, {
      executor: async (step) => `Done: ${step.title}`,
    });
    expect(ran.status).toBe("done");
    expect(ran.steps[1].output).toContain("Done:");

    const replayed = await replayGoalFromStep(
      planned.id,
      1,
      "Edited Task B",
      async (step) => `Replayed: ${step.title}`
    );
    expect(replayed.steps[1].title).toBe("Edited Task B");
    expect(replayed.steps[1].output).toBe("Replayed: Edited Task B");

    const custom = createCustomAgent({ name: "EvoTest", role: "Helper", systemPrompt: "Be helpful" });
    const evo = await evolveCustomAgentPrompt({
      agentId: custom.id,
      feedback: "Always reply in 2 crisp Hinglish bullets",
      useLlm: false,
    });
    expect(evo?.promoted).toBe(true);
    expect(deleteCustomAgent(custom.id)).toBe(true);

    const dream = await runDreamModeConsolidation();
    expect(dream.summary).toContain("Dream Mode");

    const made = await createAndTestDynamicTool({
      name: "double_num",
      description: "Doubles a number",
      trigger: "/double",
      code: "return Number(input) * 2;",
      sampleInput: 21,
    });
    expect(made.ok).toBe(true);
    expect(made.testResult).toBe(42);
    const execDyn = await runDynamicPowerTool("/double", 15);
    expect(execDyn.ok).toBe(true);
    expect(execDyn.value).toBe(30);
    expect(deleteDynamicPowerTool("double_num")).toBe(true);
  });

  test("Wave 3 & 4: Desktop Agent (#31), Browser Co-Pilot (#21), MCP Hub (#35), Webhook (#69), Wi-Fi Mesh (#43/#53), Radar (#44)", async () => {
    setAutonomyLevel("safe");
    const blockedDesktop = await runDesktopAutonomousAction({ action: "click_element", targetName: "OK" });
    expect(blockedDesktop.requiresConfirmation).toBe(true);
    setAutonomyLevel("copilot");
    const dryDesktop = await runDesktopAutonomousAction({ action: "click_element", targetName: "OK", dryRun: true });
    expect(dryDesktop.ok).toBe(true);

    const browse = await runVisibleBrowserCopilot("mechanical keyboard", { dryRun: true });
    expect(browse.ok).toBe(true);
    expect(browse.markdownTable).toContain("| # |");

    const srv = addMcpHubServer({ name: "DemoMCP", url: "http://127.0.0.1:9999/mcp" });
    expect(listMcpHubServers().some((s) => s.id === srv.id)).toBe(true);
    expect(deleteMcpHubServer(srv.id)).toBe(true);

    const tok = getOrCreateWebhookToken();
    expect(verifyWebhookToken(tok)).toBe(true);
    const whEv = recordWebhookEvent({ source: "tasker", event: "ping", payload: { ok: 1 }, actionTaken: "logged" });
    expect(whEv.source).toBe("tasker");

    const mesh = getWifiMeshInfo(3000);
    expect(verifyMeshPin(mesh.pin)).toBe(true);
    const drop = addDropZoneItem({ sender: "phone", kind: "link", content: "https://example.com" });
    expect(drop.kind).toBe("link");
    expect(deleteDropZoneItem(drop.id)).toBe(true);

    const radar = await generateBattlePlanRadar();
    expect(radar.actions.length).toBeGreaterThan(0);
    expect(radar.summary).toContain("Battle Plan Radar");
  });
});
