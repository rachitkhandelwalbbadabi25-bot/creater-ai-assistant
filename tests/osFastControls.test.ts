import { describe, test, expect } from "bun:test";
import { parseFastOsControl } from "../src/tools/osFastControls.js";

describe("Fast OS Controls — Typo-Tolerant Volume & Brightness Parser", () => {
  test("matches exact typo 'increaes vlomume to 90' as volume_set 90", () => {
    expect(parseFastOsControl("increaes vlomume to 90")).toEqual({
      type: "volume_set",
      value: 90,
    });
  });

  test("matches natural English/Hinglish volume set commands and typos", () => {
    expect(parseFastOsControl("increase volume to 90")).toEqual({ type: "volume_set", value: 90 });
    expect(parseFastOsControl("decrease volm to 20%")).toEqual({ type: "volume_set", value: 20 });
    expect(parseFastOsControl("raise voulme to 75 bro")).toEqual({ type: "volume_set", value: 75 });
    expect(parseFastOsControl("awaaz 60 kar de")).toEqual({ type: "volume_set", value: 60 });
    expect(parseFastOsControl("volume 150")).toEqual({ type: "volume_set", value: 100 });
  });

  test("matches volume step up/down without explicit number", () => {
    expect(parseFastOsControl("increase volume")).toEqual({ type: "volume_step", delta: 10 });
    expect(parseFastOsControl("increaes vlomume")).toEqual({ type: "volume_step", delta: 10 });
    expect(parseFastOsControl("decrease volume")).toEqual({ type: "volume_step", delta: -10 });
    expect(parseFastOsControl("volume kam karo")).toEqual({ type: "volume_step", delta: -10 });
  });

  test("matches typo-tolerant brightness commands", () => {
    expect(parseFastOsControl("increaes brighness to 80")).toEqual({ type: "brightness_set", value: 80 });
    expect(parseFastOsControl("set brightness to 45%")).toEqual({ type: "brightness_set", value: 45 });
  });

  test("does not falsely capture normal chat messages", () => {
    expect(parseFastOsControl("how do I increase my YouTube subscribers to 90?")).toBeNull();
    expect(parseFastOsControl("write a poem about sound")).toBeNull();
  });
});
