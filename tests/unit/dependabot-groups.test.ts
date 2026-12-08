/**
 * The dependency lines that must move together, held from both ends (#851).
 *
 * `.github/dependabot.yml` groups `next` with `@next/*` and its eslint
 * config, and `react` with `react-dom` and their types. On 2026-10-05
 * Dependabot still opened `@next/mdx` in the production group (#829) apart
 * from the next bump (#827), because dependabot-core can hand a package two
 * groups match to the more specific one, and a group with no patterns
 * outscores a wildcard. Otherwise only group order keeps a name out of a
 * second PR. So the config is read here and every dependency of every
 * manifest it watches is asked which groups claim it, with the same rules
 * dependabot-core applies: one, always, whatever the order or the scoring.
 *
 * One per kind of run, that is. A group's `applies-to` says whether version
 * updates or security updates use it, and a run is handed only its own kind,
 * so the two sets are checked apart. Security updates used no group at all
 * until #1495, and on 2026-12-07 opened one PR per package and directory
 * (#1473, #1474). Both entries, npm and github-actions, now have a security
 * group, and every dependency is held to exactly one of each kind.
 *
 * The second half is the pins themselves. PayPal Emulator and the three
 * example apps pin `react` and `react-dom` exact, to one version. A grouped
 * PR that moves only some of the eight, or swaps a pin for a range, fails
 * the pre-push gate here instead of shipping two Reacts.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { isRecord } from "@/lib/type-guards";

const ROOT = resolve(__dirname, "../..");
/** Every directory dependabot watches, in the order the config lists them. */
const WATCHED_DIRS = [
  "/",
  "/examples/nextjs-checkout",
  "/examples/nextjs-login",
  "/examples/nextjs-subscriptions",
] as const;

type DependencyType = "production" | "development";
type AppliesTo = "version-updates" | "security-updates";

interface Group {
  name: string;
  appliesTo: AppliesTo;
  patterns: readonly string[] | undefined;
  excludePatterns: readonly string[];
  dependencyType: DependencyType | undefined;
}

interface Dependency {
  directory: string;
  name: string;
  type: DependencyType;
  spec: string;
}

function stringList(value: unknown, what: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string"))
    throw new Error(`${what} is not a list of strings`);
  return value;
}

/** One `updates` entry of dependabot.yml: its directories and groups, parsed. */
function update(ecosystem: "npm" | "github-actions"): {
  directories: string[];
  groups: Group[];
} {
  const config: unknown = parse(
    readFileSync(resolve(ROOT, ".github/dependabot.yml"), "utf8"),
  );
  if (!isRecord(config) || !Array.isArray(config.updates))
    throw new Error("dependabot.yml has no `updates` list");
  const entry = config.updates
    .filter(isRecord)
    .find((e) => e["package-ecosystem"] === ecosystem);
  if (!entry || !isRecord(entry.groups))
    throw new Error(`dependabot.yml has no ${ecosystem} entry with \`groups\``);

  const groups = Object.entries(entry.groups).map(([name, rules]): Group => {
    if (!isRecord(rules)) throw new Error(`group ${name} is not a mapping`);
    const type = rules["dependency-type"];
    if (type !== undefined && type !== "production" && type !== "development")
      throw new Error(`group ${name} has dependency-type ${String(type)}`);
    // The github-actions checks below pass no dependency type, a reading of
    // the test's own (dependabot-core asks the dependency whether it is a
    // production one, for every ecosystem), so a type there is refused
    // rather than modeled.
    if (ecosystem !== "npm" && type !== undefined)
      throw new Error(`${ecosystem} group ${name} sets dependency-type`);
    // dependabot-core's DependencyGroup defaults a missing applies-to to
    // version-updates.
    const appliesTo = rules["applies-to"] ?? "version-updates";
    if (appliesTo !== "version-updates" && appliesTo !== "security-updates")
      throw new Error(`group ${name} has applies-to ${String(appliesTo)}`);
    return {
      name,
      appliesTo,
      patterns: stringList(rules.patterns, `${name}.patterns`),
      excludePatterns:
        stringList(rules["exclude-patterns"], `${name}.exclude-patterns`) ?? [],
      dependencyType: type,
    };
  });
  return {
    directories:
      stringList(entry.directories, `${ecosystem}.directories`) ?? [],
    groups,
  };
}

/**
 * The groups a run of one kind is handed: `DependencyGroupEngine.from_job_config`
 * keeps the security-updates groups for a security run and the
 * version-updates ones otherwise, so a name in one of each is not a
 * duplicate.
 * https://github.com/dependabot/dependabot-core/blob/fa4269e73b825f77578f742635423b4f2ad9ea72/updater/lib/dependabot/dependency_group_engine.rb
 */
function groupsFor(groups: readonly Group[], kind: AppliesTo): Group[] {
  return groups.filter((g) => g.appliesTo === kind);
}

/**
 * dependabot-core's `WildcardMatcher.match?`: case-insensitive, whole name,
 * `*` for any run of characters and nothing else special.
 * https://github.com/dependabot/dependabot-core/blob/fda701f49c7d6ba5807e98a06549fdb935e3bd2e/common/lib/wildcard_matcher.rb
 */
function matches(pattern: string, name: string): boolean {
  const source = pattern
    .toLowerCase()
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`).test(name.toLowerCase());
}

/**
 * `DependencyGroup#contains?`: an exclusion wins outright, then the patterns
 * (none means every name) and the dependency type must both match. A
 * `type` of undefined stands for an entry `update` refuses `dependency-type`
 * in, so every group there passes the type check, as one without
 * `dependency-type` does in dependabot-core.
 * https://github.com/dependabot/dependabot-core/blob/fda701f49c7d6ba5807e98a06549fdb935e3bd2e/common/lib/dependabot/dependency_group.rb
 */
function contains(
  group: Group,
  name: string,
  type: DependencyType | undefined,
): boolean {
  if (group.excludePatterns.some((p) => matches(p, name))) return false;
  const named = group.patterns?.some((p) => matches(p, name)) ?? true;
  return named && (group.dependencyType ?? type) === type;
}

function claimants(
  groups: readonly Group[],
  name: string,
  type: DependencyType | undefined,
): string[] {
  return groups.filter((g) => contains(g, name, type)).map((g) => g.name);
}

function manifest(directory: string): Record<string, unknown> {
  const json: unknown = JSON.parse(
    readFileSync(resolve(ROOT, `.${directory}`, "package.json"), "utf8"),
  );
  if (!isRecord(json)) throw new Error(`${directory} package.json`);
  return json;
}

function dependencies(directory: string): Dependency[] {
  const json = manifest(directory);
  const fields = [
    ["dependencies", "production"],
    ["devDependencies", "development"],
  ] as const;
  return fields.flatMap(([field, type]) => {
    const section = json[field];
    if (section === undefined) return [];
    if (!isRecord(section))
      throw new Error(`${directory} ${field} is not a mapping`);
    return Object.entries(section).map(([name, spec]) => {
      if (typeof spec !== "string")
        throw new Error(`${directory} ${field}.${name} is not a string`);
      return { directory, name, type, spec };
    });
  });
}

/**
 * Every dependency of the manifests in `directories` that `groups` claim
 * other than once, as `<directory> <name> (<type>): <groups>`.
 */
function misgrouped(
  directories: readonly string[],
  groups: readonly Group[],
): string[] {
  return directories
    .flatMap(dependencies)
    .map((dep) => ({ dep, claimed: claimants(groups, dep.name, dep.type) }))
    .filter(({ claimed }) => claimed.length !== 1)
    .map(
      ({ dep, claimed }) =>
        `${dep.directory} ${dep.name} (${dep.type}): ${claimed.join(", ") || "none"}`,
    );
}

/**
 * Every action a workflow uses, by the `owner/repo` name Dependabot tracks:
 * the ref and any path inside the repository dropped, local actions and
 * Docker images skipped.
 */
function workflowActions(): string[] {
  const dir = resolve(ROOT, ".github/workflows");
  const names = readdirSync(dir)
    .filter((file) => /\.ya?ml$/.test(file))
    .flatMap((file) => {
      const workflow: unknown = parse(readFileSync(resolve(dir, file), "utf8"));
      if (!isRecord(workflow) || !isRecord(workflow.jobs))
        throw new Error(`${file} has no \`jobs\``);
      return Object.values(workflow.jobs).flatMap((job) => {
        if (!isRecord(job))
          throw new Error(`${file} has a job that is not a mapping`);
        const steps = Array.isArray(job.steps)
          ? job.steps.filter(isRecord)
          : [];
        return [job.uses, ...steps.map((step) => step.uses)];
      });
    })
    .filter((uses): uses is string => typeof uses === "string")
    .filter((uses) => !uses.startsWith("./") && !uses.startsWith("docker://"))
    .map((uses) => uses.replace(/@.*$/, "").split("/").slice(0, 2).join("/"));
  return [...new Set(names)];
}

/**
 * An exact npm version: `major.minor.patch`, optionally a prerelease and
 * build tag (semver.org 2.0.0, items 9 and 10). Anything npm would resolve
 * as a range is not one.
 */
function isExactVersion(spec: string): boolean {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(
    spec,
  );
}

describe("dependabot-groups: the matcher mirrors dependabot-core", () => {
  it.each([
    ["@next/*", "@next/mdx", true],
    ["@next/*", "@next/bundle-analyzer", true],
    ["next", "next", true],
    ["react", "React", true],
    ["*", "anything", true],
    ["@next/*", "next", false],
    ["@next/*", "@nextjs/foo", false],
    ["react", "react-dom", false],
    ["react", "preact", false],
    ["eslint-config-next", "eslint-config-next-x", false],
    ["@types/react", "@types/react-dom", false],
  ])("%s against %s is %s", (pattern, name, expected) => {
    expect(matches(pattern, name)).toBe(expected);
  });
});

describe("dependabot-groups: .github/dependabot.yml", () => {
  const { directories, groups } = update("npm");
  const versionGroups = groupsFor(groups, "version-updates");
  const securityGroups = groupsFor(groups, "security-updates");

  // #833, #983 and #1227: one entry, so the groups and their exclusions cover
  // every example too.
  it("watches PayPal Emulator and every example app from one npm entry", () => {
    expect(directories).toEqual([...WATCHED_DIRS]);
  });

  it("claims every dependency of every watched manifest in exactly one version-update group", () => {
    expect(misgrouped(directories, versionGroups)).toEqual([]);
  });

  // #1495: so a run's security fixes for all four directories share one PR.
  it("claims every dependency of every watched manifest in exactly one security-update group", () => {
    expect(misgrouped(directories, securityGroups)).toEqual([]);
  });

  // The 2026-12-07 advisories (#1473, #1474) were on packages no manifest
  // names, so a security group that listed names would have missed both.
  it.each([["cross-spawn"], ["minimatch"]])(
    "puts the transitive %s in one security-update group",
    (name) => {
      expect(claimants(securityGroups, name, "production")).toHaveLength(1);
      expect(claimants(securityGroups, name, "development")).toHaveLength(1);
    },
  );

  // The check above from the other side: the security group claims every
  // name too, so the split must not hide a real duplicate among the version
  // groups.
  it("reports a package two version-update groups claim", () => {
    const duplicate: Group = {
      name: "duplicate",
      appliesTo: "version-updates",
      patterns: ["next"],
      excludePatterns: [],
      dependencyType: undefined,
    };
    expect(
      misgrouped(["/"], groupsFor([...groups, duplicate], "version-updates")),
    ).toContain("/ next (production): next, duplicate");
  });

  it.each([
    ["next", "production", "next"],
    ["@next/mdx", "production", "next"],
    ["eslint-config-next", "development", "next"],
    ["react", "production", "react"],
    ["react-dom", "production", "react"],
    ["@types/react", "development", "react"],
    ["@types/react-dom", "development", "react"],
  ] as const)("puts %s (%s) in the %s group alone", (name, type, group) => {
    expect(claimants(versionGroups, name, type)).toEqual([group]);
  });

  // Names neither manifest has today, or a known one moved to the other
  // field: the exclusions are by name, so neither type group can claim a
  // next or react package whichever field it lands in.
  it.each([
    ["@next/bundle-analyzer", "development", "next"],
    ["@next/third-parties", "production", "next"],
    ["next", "development", "next"],
    ["eslint-config-next", "production", "next"],
    ["react", "development", "react"],
    ["@types/react", "production", "react"],
  ] as const)(
    "puts %s in the %s field in the %s group alone",
    (name, type, group) => {
      expect(claimants(versionGroups, name, type)).toEqual([group]);
    },
  );

  it("leaves an unrelated package to its dependency type group", () => {
    expect(claimants(versionGroups, "tailwind-merge", "production")).toEqual([
      "production-dependencies",
    ]);
    expect(claimants(versionGroups, "vitest", "development")).toEqual([
      "dev-dependencies",
    ]);
  });
});

describe("dependabot-groups: the github-actions entry", () => {
  const { groups } = update("github-actions");
  const actions = workflowActions();

  // Without it the check below passes on an empty list.
  it("finds the actions the workflows use", () => {
    expect(actions).toContain("actions/checkout");
  });

  it.each(["version-updates", "security-updates"] as const)(
    "claims every action the workflows use in exactly one %s group",
    (kind) => {
      const offenders = actions
        .map((name) => ({
          name,
          claimed: claimants(groupsFor(groups, kind), name, undefined),
        }))
        .filter(({ claimed }) => claimed.length !== 1)
        .map(({ name, claimed }) => `${name}: ${claimed.join(", ") || "none"}`);
      expect(offenders).toEqual([]);
    },
  );
});

describe("dependabot-groups: an exact version", () => {
  it.each([["19.3.1"], ["0.0.1"], ["19.3.0-canary-abc.1"], ["1.2.3+build.5"]])(
    "accepts %s",
    (spec) => {
      expect(isExactVersion(spec)).toBe(true);
    },
  );

  it.each([
    ["^19.3.1"],
    ["~19.3.1"],
    [">=19.3.1"],
    ["19.x"],
    ["19"],
    ["19.3"],
    ["19.3.1 || 19.3.2"],
    ["19.3.1 - 19.3.2"],
    ["latest"],
    ["*"],
    [""],
    [" 19.3.1"],
    ["npm:react@19.3.1"],
    ["v19.3.1"],
  ])("refuses %j", (spec) => {
    expect(isExactVersion(spec)).toBe(false);
  });
});

describe("dependabot-groups: react pins in PayPal Emulator and every example app", () => {
  const pins = WATCHED_DIRS.flatMap((directory) =>
    dependencies(directory)
      .filter((dep) => dep.name === "react" || dep.name === "react-dom")
      .map((dep) => ({ key: `${directory} ${dep.name}`, spec: dep.spec })),
  );

  it("pins react and react-dom in all four, as runtime dependencies", () => {
    expect(pins.map((pin) => pin.key)).toEqual(
      WATCHED_DIRS.flatMap((directory) => [
        `${directory} react`,
        `${directory} react-dom`,
      ]),
    );
  });

  it("pins all eight exact, to one version", () => {
    const paypalEmulatorReact = pins.find((pin) => pin.key === "/ react")?.spec;
    expect(paypalEmulatorReact).toBeDefined();
    expect(pins.filter((pin) => !isExactVersion(pin.spec))).toEqual([]);
    expect(Object.fromEntries(pins.map((pin) => [pin.key, pin.spec]))).toEqual(
      Object.fromEntries(pins.map((pin) => [pin.key, paypalEmulatorReact])),
    );
  });
});
