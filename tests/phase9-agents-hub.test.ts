import { describe, test, expect } from "bun:test";
import {
  getAgentsHubSnapshot,
  createCustomAgent,
  deleteCustomAgent,
  addEvolutionRule,
  subscribeAgentEvents,
  type AgentTimelineEvent,
} from "../src/orchestration/agentTelemetry.js";
import { decomposeAndRunParallel } from "../src/orchestration/dynamicSwarm.js";

describe("Live Agents Hub & Self-Evolving Intelligence", () => {
  test("creates and deletes permanent custom specialist agents and updates Intelligence XP", () => {
    const before = getAgentsHubSnapshot();
    const created = createCustomAgent({
      name: "Test Study Buddy",
      role: "DSA Quiz Tutor",
      systemPrompt: "Ask short DSA questions in Hinglish.",
      model: "qwen2.5:1.5b",
    });

    const afterCreate = getAgentsHubSnapshot();
    expect(afterCreate.customAgents.some((a) => a.id === created.id)).toBe(true);
    expect(afterCreate.intelligence.xp).toBeGreaterThan(before.intelligence.xp);

    expect(deleteCustomAgent(created.id)).toBe(true);
    const afterDelete = getAgentsHubSnapshot();
    expect(afterDelete.customAgents.some((a) => a.id === created.id)).toBe(false);
  });

  test("addEvolutionRule persists learned rule and emits live timeline event", () => {
    const seen: AgentTimelineEvent[] = [];
    const unsub = subscribeAgentEvents((ev) => seen.push(ev));
    try {
      const rule = addEvolutionRule("Always keep Hinglish answers crisp and bulleted", "correction", "test");
      expect(rule.id).toContain("rule_");
      expect(seen.some((e) => e.type === "learned")).toBe(true);
    } finally {
      unsub();
    }
  });

  test("decomposeAndRunParallel broadcasts live spawned & completed telemetry to Agents Hub", async () => {
    const events: AgentTimelineEvent[] = [];
    const unsub = subscribeAgentEvents((ev) => events.push(ev));
    try {
      const res = await decomposeAndRunParallel("summarize pdf aur check git status", {
        usesLlm: false,
        maxConcurrency: 2,
        customExecutor: async (task) => `Done: ${task}`,
      });
      expect(res.succeeded).toBe(2);
      expect(events.filter((e) => e.type === "spawned").length).toBeGreaterThanOrEqual(2);
      expect(events.filter((e) => e.type === "completed").length).toBeGreaterThanOrEqual(2);
    } finally {
      unsub();
    }
  });
});
