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
// The configs are vitest.config.mts and vitest.contract.config.mts, imported
// with a `.mjs` specifier: TypeScript resolves `.mjs` to the `.mts` source,
// an extensionless specifier does not resolve, and Vite maps it the same way.
// coverage-run-scope.test.ts and coverage-source-paths.test.ts do the same.
import defaultConfig from "@/vitest.config.mjs";
import contractConfig from "@/vitest.contract.config.mjs";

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
    expect(scripts["test:contract"]).toContain("vitest.contract.config.mts");
    for (const name of ["test", "test:unit", "pretest", "test:ui"]) {
      expect(scripts[name] ?? "").not.toContain("contract");
    }
  });
});

/** Every alias in a config, as comparable `find -> replacement` strings. */
function aliases(config: typeof defaultConfig): string[] {
  const alias = config.resolve?.alias;
  if (alias === undefined) return [];
  const entries = Array.isArray(alias)
    ? alias.map((entry) => [String(entry.find), entry.replacement] as const)
    : Object.entries(alias);
  return entries.map(([find, replacement]) => `${find} -> ${replacement}`);
}

/** Those of them that point at a stub under tests/. */
function stubAliases(config: typeof defaultConfig): string[] {
  return aliases(config)
    .filter((entry) => entry.includes("/tests/stubs/"))
    .sort();
}

/** The setup files every offline project loads, so the policy ones. */
function sharedOfflineSetupFiles(): string[] {
  const perProject = (defaultConfig.test?.projects ?? []).map((project) =>
    typeof project === "object" && project !== null && "test" in project
      ? [project.test?.setupFiles ?? []].flat()
      : [],
  );
  expect(perProject.length).toBeGreaterThan(1);
  const [first = [], ...rest] = perProject;
  return first.filter((file) => rest.every((files) => files.includes(file)));
}

describe("the contract runner's isolation", () => {
  // The runner that carries real sandbox credentials must not be the one
  // runner without the #285 and #286 guards, which is what it was until #304.
  // tests/contract/data-dir-guards.contract.ts proves they are live; this
  // holds the two lists together, because a fourth guard added to
  // vitest.config.mts and forgotten here would be a hole nothing else reports
  // until the next credentialed run.
  it("resolves every specifier the offline projects do, to the same stub", () => {
    // The whole list, not the entries whose filename happens to end
    // `-guard.ts`: a fourth guard added to vitest.config.mts under any other
    // name would otherwise pass this comparison, and the hole it opened would
    // wait for the next credentialed run (found in review of #305). The two
    // configs' alias lists are identical today, so the strong assertion is
    // also the true one.
    expect(aliases(contractConfig)).toEqual(aliases(defaultConfig));

    // Held separately, because the assertion above passes for two configs
    // that both stopped aliasing the guards, and because the object form
    // cannot express an anchored regex: a contract config reverted to it
    // fails here with the regex against the bare key.
    const offline = stubAliases(defaultConfig);
    expect(offline.length).toBeGreaterThan(1);
    expect(stubAliases(contractConfig)).toEqual(offline);
  });

  it("loads the setup policy both offline projects load", () => {
    const shared = sharedOfflineSetupFiles();
    const contractSetup = [contractConfig.test?.setupFiles ?? []].flat();

    expect(shared.length).toBeGreaterThan(0);
    for (const file of shared) {
      expect(
        contractSetup,
        `${file} is loaded by every offline project and not by the contract runner`,
      ).toContain(file);
    }
  });
});
