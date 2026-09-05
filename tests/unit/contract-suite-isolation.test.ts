/**
 * The offline suites and the sandbox contract suite must never pick each
 * other up.
 *
 * `npm run test:unit` (and the pre-commit hook, and CI) must stay offline and
 * credential-free: a contract file that leaked into the default Vitest config
 * would read `.env.contract.local` and call PayPal from a pull request. And
 * `npm run test:contract` must not re-run 1500 unit tests before it starts.
 *
 * Both directions are checked against the REAL configs and the REAL files on
 * disk, so adding a file to either directory — or renaming a glob — is what
 * this test is measuring, not a copy of the globs.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { matchesGlob } from "node:path";
import defaultConfig from "@/vitest.config";
import contractConfig from "@/vitest.contract.config";

/** Every file under a directory, as a repo-relative posix path. */
function filesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      `${entry.parentPath}/${entry.name}`
        .replace(/\\/g, "/")
        .replace(/^\.\//, ""),
    );
}

/** The include globs of every project in the default config. */
function offlineIncludes(): string[] {
  const projects = defaultConfig.test?.projects ?? [];
  const includes = projects.flatMap((project) =>
    typeof project === "object" && project !== null && "test" in project
      ? (project.test?.include ?? [])
      : [],
  );
  // A default config that stopped declaring includes would make every
  // assertion below vacuously true.
  expect(includes.length).toBeGreaterThan(1);
  return includes;
}

const contractIncludes = contractConfig.test?.include ?? [];

describe("the offline suites", () => {
  it("match no file in tests/contract", () => {
    const contractFiles = filesUnder("tests/contract");
    expect(contractFiles.length).toBeGreaterThan(4);
    for (const file of contractFiles) {
      for (const pattern of offlineIncludes()) {
        expect(
          matchesGlob(file, pattern),
          `${file} would be run by the offline project glob ${pattern}`,
        ).toBe(false);
      }
    }
  });

  it("are not matched by the contract glob", () => {
    for (const file of [
      ...filesUnder("tests/unit"),
      ...filesUnder("tests/component"),
    ]) {
      for (const pattern of contractIncludes) {
        expect(
          matchesGlob(file, pattern),
          `${file} would be run by the contract glob ${pattern}`,
        ).toBe(false);
      }
    }
  });
});

describe("the contract suite", () => {
  it("is reached only through its own config", () => {
    expect(contractIncludes).toEqual(["tests/contract/**/*.contract.ts"]);
    // Its own spec files have to be matched by it, or the suite is a no-op
    // that reports success.
    expect(
      filesUnder("tests/contract").filter((file) =>
        contractIncludes.some((pattern) => matchesGlob(file, pattern)),
      ).length,
    ).toBeGreaterThan(0);
  });

  it("runs no coverage provider, so it cannot move the unit floor", () => {
    expect(contractConfig.test?.coverage).toBeUndefined();
  });

  it("has its own npm script, and the offline ones do not mention it", () => {
    const scripts = (
      JSON.parse(readFileSync("package.json", "utf8")) as {
        scripts: Record<string, string>;
      }
    ).scripts;
    expect(scripts["test:contract"]).toContain("vitest.contract.config.ts");
    for (const name of ["test", "test:unit", "pretest", "test:ui"]) {
      expect(scripts[name] ?? "").not.toContain("contract");
    }
  });
});
