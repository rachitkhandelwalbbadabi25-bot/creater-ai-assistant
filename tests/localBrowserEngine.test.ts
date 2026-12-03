import { describe, expect, test } from "bun:test";
import { chromium } from "playwright";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  detectChallengeFromMeta,
  formatCompactTree,
  indexInteractiveElements,
  type DomSnapshot,
} from "../src/mcp/browser/domIndexer.js";
import { executeBrowserBatch } from "../src/mcp/browser/browserPrimitives.js";
import {
  buildDeterministicFormBatch,
  buildBrowserActionJsonSchema,
  findUnfilledRequiredFields,
} from "../src/mcp/browser/localFormEngine.js";

describe("Phase 2: Bulletproof Local Browser & Form Engine", () => {
  test("detectChallengeFromMeta catches CAPTCHA frames and Cloudflare titles", () => {
    const cf = detectChallengeFromMeta("Just a moment...", ["https://example.com"]);
    expect(cf.detected).toBe(true);
    expect(cf.kind).toBe("challenge_title");

    const recaptcha = detectChallengeFromMeta("Apply Now", [
      "https://example.com/apply",
      "https://www.google.com/recaptcha/api2/anchor?k=123",
    ]);
    expect(recaptcha.detected).toBe(true);
    expect(recaptcha.kind).toBe("captcha_frame");

    const invisible = detectChallengeFromMeta("Apply Now", [
      "https://www.google.com/recaptcha/api2/anchor?size=invisible",
    ]);
    expect(invisible.detected).toBe(false);

    const normal = detectChallengeFromMeta("Job Application", ["https://example.com"]);
    expect(normal.detected).toBe(false);
  });

  test("buildDeterministicFormBatch matches standard fields with 0 LLM calls and respects idempotency", () => {
    const snapshot: DomSnapshot = {
      url: "https://example.com/apply",
      title: "Apply",
      source: "cdp_axtree",
      challenge: { detected: false },
      formattedTree: "",
      compactTree: "",
      elements: [
        { ref: "@e1", tag: "input", role: "textbox", name: "Full Name", type: "text", value: "", required: true },
        { ref: "@e2", tag: "input", role: "textbox", name: "Email Address", type: "email", value: "", required: true },
        { ref: "@e3", tag: "select", role: "combobox", name: "Country", value: "", options: ["India", "USA", "UK"] },
        { ref: "@e4", tag: "input", role: "checkbox", name: "I agree to terms", type: "checkbox", checked: false, required: true },
        { ref: "@e5", tag: "input", role: "textbox", name: "Upload Resume", type: "file", value: "" },
        { ref: "@e6", tag: "button", role: "button", name: "Submit Application" },
      ],
    };

    const plan = buildDeterministicFormBatch(snapshot, {
      name: "Rachit",
      email: "rachit@example.com",
      country: "India",
      terms: "true",
      resume: "C:\\resume.pdf",
    });

    expect(plan.matchedKeys).toEqual(["name", "email", "country", "terms", "resume"]);
    expect(plan.unmatchedKeys).toEqual([]);
    expect(plan.actions.map((a) => `${a.action}:${a.target}`)).toEqual([
      "fill:@e1",
      "fill:@e2",
      "select:@e3",
      "check:@e4",
      "upload:@e5",
    ]);
    expect(plan.submitButton?.ref).toBe("@e6");

    // Verify Hard Verification Gate flags empty required fields
    expect(findUnfilledRequiredFields(snapshot).map((e) => e.ref)).toEqual(["@e1", "@e2", "@e4"]);

    // Verify compact serializer produces ultra-short local-LLM lines
    const compact = formatCompactTree(snapshot.elements);
    expect(compact).toContain('e1|textbox|Full Name|val=""|req');
    expect(compact).toContain("e3|select|Country");
    expect(compact).toContain("opts=[India,USA,UK]");
  });

  test("buildBrowserActionJsonSchema locks target enum to valid current refs", () => {
    const schema = buildBrowserActionJsonSchema(["@e1", "@e2", "@e3"]) as any;
    const targetEnum: string[] = schema.properties.actions.items.properties.target.enum;
    expect(targetEnum).toContain("@e1");
    expect(targetEnum).toContain("@e2");
    expect(targetEnum).toContain("@e3");
    expect(targetEnum).not.toContain("@e99");
  });

  test("live Playwright: indexes iframe + auto-dismisses cookie overlay + fills full form in 1 batch", async () => {
    const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
    const tmpFile = path.join(os.tmpdir(), `creater-test-resume-${Date.now()}.txt`);
    fs.writeFileSync(tmpFile, "Sample Resume Content", "utf8");

    try {
      const page = await browser.newPage();
      const iframeHtml = encodeURIComponent(
        `<!doctype html><html><body><label for="gh">GitHub Profile</label><input id="gh" type="url" placeholder="https://github.com/..." /></body></html>`
      );
      await page.setContent(`<!doctype html>
        <html>
          <head><title>Internship Form</title></head>
          <body>
            <div id="cookie-banner" class="cookie-modal overlay" style="position:fixed;inset:0;background:rgba(0,0,0,0.8);z-index:9999;display:flex;align-items:center;justify-content:center;">
              <button id="accept-cookies" onclick="document.getElementById('cookie-banner').remove()">Accept All</button>
            </div>
            <form id="app-form" onsubmit="event.preventDefault(); document.getElementById('status').textContent='SUBMITTED';">
              <label for="fullname">Full Name</label>
              <input id="fullname" type="text" required />
              <label for="email">Email</label>
              <input id="email" type="email" required />
              <label for="country">Country</label>
              <select id="country">
                <option value="">Choose</option>
                <option value="in">India</option>
                <option value="us">USA</option>
              </select>
              <label><input id="agree" type="checkbox" required /> I agree to terms</label>
              <label for="cv">Upload Resume</label>
              <input id="cv" type="file" />
              <button type="submit">Submit</button>
            </form>
            <iframe src="data:text/html,${iframeHtml}" style="width:400px;height:100px;"></iframe>
            <div id="status">PENDING</div>
          </body>
        </html>`);

      const snapshot = await indexInteractiveElements(page, "fill internship application form", 40, {
        preferCdpAxTree: true,
      });

      expect(snapshot.challenge.detected).toBe(false);
      // Should find main form fields AND the iframe GitHub input
      expect(snapshot.elements.some((e) => e.name.toLowerCase().includes("full name"))).toBe(true);
      expect(snapshot.elements.some((e) => e.name.toLowerCase().includes("country") && e.options?.includes("India"))).toBe(true);
      expect(snapshot.elements.some((e) => e.name.toLowerCase().includes("github") && (e.frameIndex ?? 0) > 0)).toBe(true);

      const plan = buildDeterministicFormBatch(snapshot, {
        name: "Rachit",
        email: "rachit@example.com",
        country: "India",
        terms: "true",
        resume: tmpFile,
        github: "https://github.com/rachit",
      });

      expect(plan.actions.length).toBe(6);

      // Execute all 6 form actions in a single batch (cookie banner gets auto-dismissed!)
      const batchRes = await executeBrowserBatch(page, [
        ...plan.actions,
        { action: "click", target: plan.submitButton!.ref },
      ]);
      expect(batchRes.ok).toBe(true);
      expect(batchRes.completed).toBe(7);

      const finalState = await page.evaluate(() => ({
        name: (document.getElementById("fullname") as HTMLInputElement).value,
        email: (document.getElementById("email") as HTMLInputElement).value,
        country: (document.getElementById("country") as HTMLSelectElement).value,
        agree: (document.getElementById("agree") as HTMLInputElement).checked,
        fileCount: (document.getElementById("cv") as HTMLInputElement).files?.length ?? 0,
        status: document.getElementById("status")?.textContent,
        bannerGone: !document.getElementById("cookie-banner"),
      }));

      expect(finalState).toEqual({
        name: "Rachit",
        email: "rachit@example.com",
        country: "in",
        agree: true,
        fileCount: 1,
        status: "SUBMITTED",
        bannerGone: true,
      });

      // Verify iframe input was also filled
      const childFrame = page.frames()[1]!;
      const ghVal = await childFrame.evaluate(() => (document.getElementById("gh") as HTMLInputElement).value);
      expect(ghVal).toBe("https://github.com/rachit");
    } finally {
      await browser.close();
      fs.unlinkSync(tmpFile);
    }
  }, 20000);
});
