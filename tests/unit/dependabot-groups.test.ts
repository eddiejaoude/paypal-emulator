/**
 * The dependency lines that must move together, held from both ends (#851).
 *
 * `.github/dependabot.yml` groups `next` with `@next/*` and its eslint
 * config, and `react` with `react-dom` and their types. On 2026-10-05
 * Dependabot still opened `@next/mdx` in the production group (#829) apart
 * from the next bump (#827), because dependabot-core can hand a package two
 * groups match to the more specific one, and a group with no patterns
 * outscores a wildcard. Otherwise only group order keeps a name out of a
 * second PR. So the config is read here and every dependency of both
 * manifests it watches is asked which groups claim it, with the same rules
 * dependabot-core applies: one, always, whatever the order or the scoring.
 *
 * The second half is the pins themselves. PayPal Emulator and both example
 * apps pin `react` and `react-dom` exact, to one version. A grouped PR that
 * moves only one of the six, or swaps a pin for a range, fails the pre-push
 * gate here instead of shipping two Reacts.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { isRecord } from "@/lib/type-guards";

const ROOT = resolve(__dirname, "../..");
const DEMO_DIR = "/examples/nextjs-checkout";
const SUBSCRIPTIONS_DIR = "/examples/nextjs-subscriptions";

type DependencyType = "production" | "development";

interface Group {
  name: string;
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

/** The npm entry of dependabot.yml: its directories and groups, parsed. */
function npmUpdate(): { directories: string[]; groups: Group[] } {
  const config: unknown = parse(
    readFileSync(resolve(ROOT, ".github/dependabot.yml"), "utf8"),
  );
  if (!isRecord(config) || !Array.isArray(config.updates))
    throw new Error("dependabot.yml has no `updates` list");
  const npm = config.updates
    .filter(isRecord)
    .find((entry) => entry["package-ecosystem"] === "npm");
  if (!npm || !isRecord(npm.groups))
    throw new Error("dependabot.yml has no npm entry with `groups`");

  const groups = Object.entries(npm.groups).map(([name, rules]): Group => {
    if (!isRecord(rules)) throw new Error(`group ${name} is not a mapping`);
    const type = rules["dependency-type"];
    if (type !== undefined && type !== "production" && type !== "development")
      throw new Error(`group ${name} has dependency-type ${String(type)}`);
    return {
      name,
      patterns: stringList(rules.patterns, `${name}.patterns`),
      excludePatterns:
        stringList(rules["exclude-patterns"], `${name}.exclude-patterns`) ?? [],
      dependencyType: type,
    };
  });
  return {
    directories: stringList(npm.directories, "npm.directories") ?? [],
    groups,
  };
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
 * (none means every name) and the dependency type must both match.
 * https://github.com/dependabot/dependabot-core/blob/fda701f49c7d6ba5807e98a06549fdb935e3bd2e/common/lib/dependabot/dependency_group.rb
 */
function contains(group: Group, name: string, type: DependencyType): boolean {
  if (group.excludePatterns.some((p) => matches(p, name))) return false;
  const named = group.patterns?.some((p) => matches(p, name)) ?? true;
  return named && (group.dependencyType ?? type) === type;
}

function claimants(
  groups: readonly Group[],
  name: string,
  type: DependencyType,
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
  const { directories, groups } = npmUpdate();

  // #833: one entry, so the groups and their exclusions cover the example
  // apps too (#1227 added the second).
  it("watches PayPal Emulator and both example apps from one npm entry", () => {
    expect(directories).toEqual(["/", DEMO_DIR, SUBSCRIPTIONS_DIR]);
  });

  it("claims every dependency of every manifest in exactly one group", () => {
    const offenders = directories
      .flatMap(dependencies)
      .map((dep) => ({ dep, groups: claimants(groups, dep.name, dep.type) }))
      .filter(({ groups: claimed }) => claimed.length !== 1)
      .map(
        ({ dep, groups: claimed }) =>
          `${dep.directory} ${dep.name} (${dep.type}): ${claimed.join(", ") || "none"}`,
      );
    expect(offenders).toEqual([]);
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
    expect(claimants(groups, name, type)).toEqual([group]);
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
      expect(claimants(groups, name, type)).toEqual([group]);
    },
  );

  it("leaves an unrelated package to its dependency type group", () => {
    expect(claimants(groups, "tailwind-merge", "production")).toEqual([
      "production-dependencies",
    ]);
    expect(claimants(groups, "vitest", "development")).toEqual([
      "dev-dependencies",
    ]);
  });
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

describe("dependabot-groups: react pins in PayPal Emulator and the example apps", () => {
  const pins = (["/", DEMO_DIR, SUBSCRIPTIONS_DIR] as const).flatMap(
    (directory) =>
      dependencies(directory)
        .filter((dep) => dep.name === "react" || dep.name === "react-dom")
        .map((dep) => ({ key: `${directory} ${dep.name}`, spec: dep.spec })),
  );

  it("pins react and react-dom in all three, as runtime dependencies", () => {
    expect(pins.map((pin) => pin.key)).toEqual([
      "/ react",
      "/ react-dom",
      `${DEMO_DIR} react`,
      `${DEMO_DIR} react-dom`,
      `${SUBSCRIPTIONS_DIR} react`,
      `${SUBSCRIPTIONS_DIR} react-dom`,
    ]);
  });

  it("pins all six exact, to one version", () => {
    const paypalEmulatorReact = pins.find((pin) => pin.key === "/ react")?.spec;
    expect(paypalEmulatorReact).toBeDefined();
    expect(pins.filter((pin) => !isExactVersion(pin.spec))).toEqual([]);
    expect(Object.fromEntries(pins.map((pin) => [pin.key, pin.spec]))).toEqual(
      Object.fromEntries(pins.map((pin) => [pin.key, paypalEmulatorReact])),
    );
  });
});
