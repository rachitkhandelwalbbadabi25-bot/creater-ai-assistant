import { describe, expect, test } from "bun:test";
import { loadAllSkills, saveSkill, findMatchingSkill, deleteSkill, getSkillByIdentifier } from "../src/skills/manager.js";
import { executeSkill } from "../src/skills/runner.js";

describe("Skills Manager & Runner", () => {
  test("creates, matches, executes, updates, and deletes a custom skill", async () => {
    const uniqueName = `Verify Skill ${Date.now()}`;
    const trigger = `verify skill trigger ${Date.now()}`;

    const created = saveSkill({
      name: uniqueName,
      description: "Automated verification skill",
      category: "filesystem",
      triggers: [trigger],
      steps: ['fs.list_directory({ "path": "./src/skills" })'],
    });

    try {
      expect(created.name).toBe(uniqueName);
      expect(created.fileName.endsWith(".md")).toBe(true);

      const all = loadAllSkills();
      expect(all.some((s) => s.name === uniqueName)).toBe(true);

      const byId = getSkillByIdentifier(created.id);
      expect(byId?.name).toBe(uniqueName);

      const matchedByTrigger = findMatchingSkill(`hey please ${trigger} right now`);
      expect(matchedByTrigger?.name).toBe(uniqueName);

      const matchedExplicit = findMatchingSkill(`/skill ${uniqueName}`);
      expect(matchedExplicit?.name).toBe(uniqueName);

      const report = await executeSkill(created, { channel: "web" });
      expect(report.success).toBe(true);
      expect(report.stepResults.length).toBe(1);
      expect(report.stepResults[0]?.status).toBe("success");
      expect(report.stepResults[0]?.output).toContain("manager.ts");
    } finally {
      const deleted = deleteSkill(created.id);
      expect(deleted.deleted).toBe(true);
    }
  });

  test("exposes all 14 built-in ready-made skills without hijacking normal chat", async () => {
    const all = loadAllSkills();
    const builtins = all.filter((s) => s.source === "builtin");
    expect(builtins.length).toBeGreaterThanOrEqual(14);
    expect(all.some((s) => s.id === "fabric_extract_wisdom")).toBe(true);
    expect(all.some((s) => s.id === "fabric_summarize_hinglish")).toBe(true);
    expect(all.some((s) => s.id === "builtin_system-health-check")).toBe(true);

    // Explicit slash & /skill invocations match cleanly
    expect(findMatchingSkill("/extract_wisdom some article text")?.id).toBe("fabric_extract_wisdom");
    expect(findMatchingSkill("/skill summarize_hinglish summarize this")?.id).toBe("fabric_summarize_hinglish");
    expect(findMatchingSkill("system health check")?.id).toBe("builtin_system-health-check");

    // Normal casual chat must NOT be hijacked by built-in Fabric skills
    expect(findMatchingSkill("write an email to my manager about leave")).toBeNull();
    expect(findMatchingSkill("review my code please")).toBeNull();
  });
});
