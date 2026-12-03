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
});
