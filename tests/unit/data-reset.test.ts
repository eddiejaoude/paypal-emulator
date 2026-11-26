/**
 * The one description of the reset every surface reads (lib/data-reset.ts,
 * #1258 and #924): the seed parser the route, the action and the MCP tool
 * share, and the docs section that has to say what the Settings card says.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseResetSeed,
  RESET_CATEGORIES,
  RESET_TABLES,
} from "@/lib/data-reset";

describe("parseResetSeed", () => {
  it.each([
    ["absent", undefined, "samples"],
    ["null, as URLSearchParams answers a missing key", null, "samples"],
    ["samples", "samples", "samples"],
    ["none", "none", "none"],
  ])("reads %s", (_name, value, expected) => {
    expect(parseResetSeed(value)).toBe(expected);
  });

  it.each([
    ["an unknown word", "bogus"],
    ["an empty string", ""],
    ["the right word in the wrong case", "None"],
    ["padding", " none"],
    ["a number", 0],
    ["a list", ["none"]],
  ])("refuses %s", (_name, value) => {
    expect(parseResetSeed(value)).toBeNull();
  });
});

describe("what the reset deletes", () => {
  it("gives every category at least one table, so none is named for nothing", () => {
    const used = new Set<string>(Object.values(RESET_TABLES));
    expect(
      Object.keys(RESET_CATEGORIES).filter((category) => !used.has(category)),
    ).toEqual([]);
  });

  it("is named, category by category, in the Modes docs' Reset all data", () => {
    const modes = readFileSync(
      join(process.cwd(), "app", "docs", "modes", "page.mdx"),
      "utf8",
    );
    const start = modes.indexOf("\n## Reset all data\n");
    expect(start).toBeGreaterThan(-1);
    const end = modes.indexOf("\n## ", start + 1);
    const section = modes.slice(start, end === -1 ? undefined : end);
    expect(section.length).toBeGreaterThan(0);
    for (const words of Object.values(RESET_CATEGORIES)) {
      expect(section, words).toContain(words);
    }
    for (const kept of [
      "the data of the sandbox profiles you are not in",
      "your sandbox apps and their credentials",
      "saved workflows",
      "shared settings",
    ]) {
      expect(section, kept).toContain(kept);
    }
  });
});
