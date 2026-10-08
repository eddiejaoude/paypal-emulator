/**
 * Tests for `npm run clean` (scripts/clean.mjs).
 *
 * The script deletes directories, so what it must NOT delete is the contract
 * that matters: `.studio/` holds developer data that cannot be fetched again,
 * `.studio-e2e/` (and any legacy flat `.studio-*` dir) belongs to the e2e
 * servers, and the repository root carries tracked files whose names start
 * like a target (`coverage-floors.json`). Each case seeds a throwaway root,
 * never the checkout, so a regression cannot reach real data.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clean } from "../../scripts/clean.mjs";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A throwaway root holding the given directories (each with a file inside) and files. */
function seed({
  dirs = [],
  files = [],
}: {
  dirs?: string[];
  files?: string[];
}): string {
  const root = mkdtempSync(join(tmpdir(), "studio-clean-"));
  roots.push(root);
  for (const dir of dirs) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, "inside.txt"), "synthetic");
  }
  for (const file of files) writeFileSync(join(root, file), "synthetic");
  return root;
}

describe("npm run clean", () => {
  it("removes every listed output directory and keeps .studio and .studio-* data dirs", () => {
    const root = seed({
      dirs: [
        ".next",
        "coverage",
        ".coverage",
        "playwright-report",
        "test-results",
        ".tmp-catalog-unit",
        ".tmp-lockfile-unit",
        ".studio",
        ".studio-probe",
        ".studio-e2e",
        "app",
      ],
      files: [".env.local", "package.json"],
    });

    expect(clean(root)).toEqual([
      ".coverage",
      ".next",
      ".tmp-catalog-unit",
      ".tmp-lockfile-unit",
      "coverage",
      "playwright-report",
      "test-results",
    ]);
    expect(readdirSync(root).sort()).toEqual([
      ".env.local",
      ".studio",
      ".studio-e2e",
      ".studio-probe",
      "app",
      "package.json",
    ]);
    expect(existsSync(join(root, ".studio-probe", "inside.txt"))).toBe(true);
    expect(existsSync(join(root, ".studio", "inside.txt"))).toBe(true);
  });

  it("removes nothing and reports nothing when no target exists", () => {
    const root = seed({ dirs: [".studio-probe"] });

    expect(clean(root)).toEqual([]);
    expect(readdirSync(root)).toEqual([".studio-probe"]);
  });

  it("keeps names that only resemble a target, and files that carry a target's name", () => {
    const root = seed({
      dirs: [".tmp", "tmp-scratch", "coverage-old", ".next.bak", "e2e"],
      files: ["coverage-floors.json", ".tmp-notes", "test-results"],
    });
    mkdirSync(join(root, "e2e", "coverage"));

    expect(clean(root)).toEqual([]);
    expect(readdirSync(root).sort()).toEqual([
      ".next.bak",
      ".tmp",
      ".tmp-notes",
      "coverage-floors.json",
      "coverage-old",
      "e2e",
      "test-results",
      "tmp-scratch",
    ]);
    expect(existsSync(join(root, "e2e", "coverage"))).toBe(true);
  });
});
