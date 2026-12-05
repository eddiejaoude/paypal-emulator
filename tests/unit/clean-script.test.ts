/**
 * Tests for `npm run clean` (scripts/clean.mjs).
 *
 * The script deletes directories, so what it must NOT delete is the contract
 * that matters: `.paypal-emulator/` holds developer data that cannot be
 * fetched again, `.paypal-emulator-e2e/` belongs to the e2e servers, any other
 * `.paypal-emulator-*` dir is not the script's to judge, and the repository
 * root carries tracked files whose names start like a target
 * (`coverage-floors.json`). Each case seeds a throwaway root, never the
 * checkout, so a regression cannot reach real data.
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
  const root = mkdtempSync(join(tmpdir(), "paypal-emulator-clean-"));
  roots.push(root);
  for (const dir of dirs) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, "inside.txt"), "synthetic");
  }
  for (const file of files) writeFileSync(join(root, file), "synthetic");
  return root;
}

describe("npm run clean", () => {
  it("removes every listed output directory and keeps every .paypal-emulator dir", () => {
    const root = seed({
      dirs: [
        ".next",
        "out",
        "coverage",
        ".coverage",
        "playwright-report",
        "test-results",
        ".tmp-catalog-unit",
        ".tmp-lockfile-unit",
        ".paypal-emulator",
        ".paypal-emulator-probe",
        ".paypal-emulator-e2e",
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
      "out",
      "playwright-report",
      "test-results",
    ]);
    expect(readdirSync(root).sort()).toEqual([
      ".env.local",
      ".paypal-emulator",
      ".paypal-emulator-e2e",
      ".paypal-emulator-probe",
      "app",
      "package.json",
    ]);
    expect(existsSync(join(root, ".paypal-emulator-probe", "inside.txt"))).toBe(
      true,
    );
    expect(existsSync(join(root, ".paypal-emulator", "inside.txt"))).toBe(true);
  });

  it("removes nothing and reports nothing when no target exists", () => {
    const root = seed({ dirs: [".paypal-emulator-probe"] });

    expect(clean(root)).toEqual([]);
    expect(readdirSync(root)).toEqual([".paypal-emulator-probe"]);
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
