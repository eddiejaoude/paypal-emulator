import { readdirSync } from "node:fs";
import path from "node:path";
import type { PlaywrightTestConfig } from "@playwright/test";

/**
 * Which of the suite's web servers a `playwright test` invocation needs (#539).
 *
 * Playwright's `webServer` list is global: every entry boots before any test,
 * whichever projects and files the command line picked. So a one-spec check
 * paid the full suite's startup, twelve `next start` processes included. This
 * module turns the command line into the set of servers the selected spec
 * files can reach, and the config hands Playwright only those.
 *
 * Nothing here is a second table of which server a project uses. It is all
 * read off the config that launches them:
 *
 *   • a spec file belongs to the project whose testMatch / testIgnore claim
 *     it, exactly as Playwright assigns it;
 *   • that project needs the server on its `use.baseURL` port;
 *   • a spec that ALSO addresses another server absolutely (error-boundary
 *     proving the switch server 404s, poll-mode driving the tunnel server)
 *     names those ports in the config's CROSS_SERVER_SPECS, the one
 *     hand-kept table, which tests/unit/e2e-server-selection.test.ts checks
 *     against every spec's imports from ./ports;
 *   • a server needs every server its own environment points at (a PayPal Emulator's
 *     PAYPAL_EMULATOR_PAYPAL_API_BASE fake, its PAYPAL_EMULATOR_FORWARD_URL sink), so a
 *     dependency follows from the env that creates it.
 *
 * The failure mode is always "too many servers", never too few: anything this
 * module cannot read (not the Playwright CLI, UI mode, a pattern it does not
 * model) falls back to the full list, which is also what a bare
 * `playwright test` gets. So the pre-push gate and CI are unchanged.
 */

type WebServer = Extract<
  NonNullable<PlaywrightTestConfig["webServer"]>,
  readonly unknown[]
>[number];
type Project = NonNullable<PlaywrightTestConfig["projects"]>[number];

/** What `playwright test` was asked to run: its --project names and test filters. */
export type TestSelection = {
  /** `--project` values as typed; undefined when none was given */
  projects: string[] | undefined;
  /** positional test filters before any `--`, as typed (`file.spec.ts:42`) */
  testFilters: string[];
};

/**
 * The `playwright test` options that consume a value, by every spelling the
 * CLI accepts, read from @playwright/test 1.64's option table
 * (node_modules/playwright/lib/program.js, `testOptions`).
 *
 *   one       `<value>`: always takes the next argument (or `=value`)
 *   optional  `[value]`: takes the next argument unless it starts with `-`
 *   variadic  `<value...>`: takes arguments until one starts with `-`
 *
 * It matters because the argument after one of these is NOT a test filter. An
 * option missing from here would make its value read as a filter, narrowing
 * the servers to that string's matches: a real under-start. The unit test
 * compares this table with Playwright's own parser, so an upgrade that adds a
 * value-taking option fails there rather than in someone's focused run.
 */
export const TEST_OPTION_ARITY: Readonly<
  Record<string, "one" | "optional" | "variadic">
> = {
  "--add-reporter": "one",
  "--browser": "one",
  "-c": "one",
  "--config": "one",
  "--debug": "optional",
  "--global-timeout": "one",
  "-g": "one",
  "--grep": "one",
  "-G": "one",
  "--grep-invert": "one",
  "--last-failed-file": "one",
  "--max-failures": "one",
  "--only-changed": "optional",
  "--output": "one",
  "--project": "variadic",
  "--repeat-each": "one",
  "--reporter": "one",
  "--retries": "one",
  "--run-agents": "one",
  "--shard": "one",
  "--shuffle": "optional",
  "--test-list": "one",
  "--test-list-invert": "one",
  "--timeout": "one",
  "--trace": "one",
  "--tsconfig": "one",
  "--ui-host": "one",
  "--ui-port": "one",
  "-u": "optional",
  "--update-snapshots": "optional",
  "--update-source-method": "one",
  "-j": "one",
  "--workers": "one",
};

/**
 * UI mode lets the developer tick other projects after the servers are up,
 * so it always gets the full list.
 */
const UI_OPTIONS: Record<string, true> = {
  "--ui": true,
  "--ui-host": true,
  "--ui-port": true,
};

/**
 * The script paths `playwright test` runs as: the `.bin/playwright` link npx
 * resolves to, and the two `cli.js` files it can point at. A process whose
 * argv[1] is none of these (a Vitest run importing the config, a Playwright
 * test worker loading it) is not choosing servers.
 */
const PLAYWRIGHT_CLI =
  /(?:^|[\\/])(?:playwright|@playwright[\\/]test[\\/]cli\.js|playwright[\\/]cli\.js)$/;

/**
 * Reads `playwright test`'s selection out of `argv`, following the CLI's own
 * parsing (commander): `--project=a` takes one value and `--project a b`
 * takes values up to the next dash argument; a short cluster like `-xj1` is
 * `-x -j 1`; and everything after `--` is ignored, as Playwright ignores it
 * for filtering (program.js, `postDashCount`).
 *
 * Returns undefined, meaning "start every server", when this process is not
 * the Playwright CLI running `test`, or when it is in UI mode.
 */
export function readTestSelection(
  argv: readonly string[],
): TestSelection | undefined {
  if (!PLAYWRIGHT_CLI.test(argv[1] ?? "") || argv[2] !== "test") {
    return undefined;
  }
  let projects: string[] | undefined;
  const testFilters: string[] = [];
  const rest = argv.slice(3);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? "";
    if (arg === "--") break;
    if (!arg.startsWith("-")) {
      testFilters.push(arg);
      continue;
    }
    let flag = arg;
    let inline: string | undefined;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        flag = arg.slice(0, eq);
        inline = arg.slice(eq + 1);
      }
    } else {
      // A short cluster: boolean flags up to the first one that takes a
      // value, whose value is the rest of the cluster when there is any.
      let j = 1;
      flag = `-${arg[j] ?? ""}`;
      while (!TEST_OPTION_ARITY[flag] && j + 1 < arg.length) {
        j++;
        flag = `-${arg[j] ?? ""}`;
      }
      if (j + 1 < arg.length) inline = arg.slice(j + 1);
    }
    if (UI_OPTIONS[flag]) return undefined;
    const arity = TEST_OPTION_ARITY[flag];
    if (!arity) continue;
    const values: string[] = [];
    if (inline !== undefined) {
      values.push(inline);
    } else if (arity === "one") {
      if (i + 1 < rest.length) values.push(rest[++i] ?? "");
    } else {
      while (
        i + 1 < rest.length &&
        !(rest[i + 1] ?? "").startsWith("-") &&
        (arity === "variadic" || values.length === 0)
      ) {
        values.push(rest[++i] ?? "");
      }
    }
    if (flag === "--project") projects = [...(projects ?? []), ...values];
  }
  return { projects, testFilters };
}

/** Escapes every regular-expression metacharacter so `text` matches literally. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Playwright's `--project` matching (runner `filterProjects`): case-insensitive,
 * whole name, with `*` as the only wildcard.
 */
export function projectSelected(
  filter: readonly string[],
  name: string,
): boolean {
  const lower = name.toLocaleLowerCase();
  return filter.some((wanted) => {
    const pattern = wanted.toLocaleLowerCase();
    if (!pattern.includes("*")) return pattern === lower;
    const source = pattern.split("*").map(escapeRegExp).join(".*");
    return new RegExp(`^${source}$`, "i").test(lower);
  });
}

/**
 * Playwright's RegExp file test (util `createFileMatcher`): the absolute path
 * as the OS spells it, then, where the separator is `\`, the same path with
 * `/` separators. That second pass is what lets `e2e/disputes.spec.ts` match
 * `C:\repo\e2e\disputes.spec.ts` on Windows, so it is mirrored here wherever
 * Playwright applies it: the command line's filters and a project's
 * testMatch / testIgnore.
 */
function regExpMatchesFile(re: RegExp, absolutePath: string): boolean {
  const forms =
    path.sep === "\\"
      ? [absolutePath, absolutePath.split(path.sep).join("/")]
      : [absolutePath];
  return forms.some((form) => {
    re.lastIndex = 0;
    return re.test(form);
  });
}

/**
 * Playwright's positional test filters (common `createFiltersFromArguments`):
 * a trailing `:line[:column]` is dropped, `/re/flags` is a literal regular
 * expression, and anything else is itself a case-insensitive regular
 * expression, all tested against the absolute file path.
 */
export function fileSelected(
  filters: readonly string[],
  absolutePath: string,
): boolean {
  if (filters.length === 0) return true;
  return filters.some((filter) => {
    const file = /^(.*?):(\d+):?(\d+)?$/.exec(filter)?.[1] ?? filter;
    const literal = /^\/(.*)\/([gi]*)$/.exec(file);
    const re = literal
      ? new RegExp(literal[1] ?? "", literal[2])
      : new RegExp(file, "i");
    return regExpMatchesFile(re, absolutePath);
  });
}

/** Playwright's default testMatch, `**\/*.@(spec|test).?(c|m)[jt]s?(x)`. */
const DEFAULT_TEST_FILE = /\.(?:spec|test)\.(?:c|m)?[jt]sx?$/;

function listTestFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" ? [] : listTestFiles(full);
    }
    return DEFAULT_TEST_FILE.test(entry.name) ? [full] : [];
  });
}

/**
 * Whether `pattern` (a project's testMatch or testIgnore) matches `file`. Only
 * RegExp patterns are modelled, because they are all this config uses; a glob
 * string counts as matching, which can only add servers, never drop one.
 */
function patternMatches(pattern: Project["testMatch"], file: string): boolean {
  const patterns = Array.isArray(pattern) ? pattern : [pattern];
  return patterns.some(
    (p) => !(p instanceof RegExp) || regExpMatchesFile(p, file),
  );
}

function owns(project: Project, file: string): boolean {
  const matched =
    project.testMatch === undefined || patternMatches(project.testMatch, file);
  const ignored =
    project.testIgnore !== undefined &&
    patternMatches(project.testIgnore, file);
  return matched && !ignored;
}

function portOf(url: string | undefined): number | undefined {
  if (!url) return undefined;
  try {
    const port = Number(new URL(url).port);
    return port > 0 ? port : undefined;
  } catch (cause) {
    if (cause instanceof TypeError) return undefined; // not a URL at all
    throw cause;
  }
}

/** Every web server the config declares, as the array Playwright reads. */
export function webServersOf(config: PlaywrightTestConfig): WebServer[] {
  const { webServer } = config;
  if (webServer === undefined) return [];
  return Array.isArray(webServer) ? [...webServer] : [webServer];
}

/**
 * The web servers `selection` needs, in the config's order. With no selection,
 * or one with neither a project nor a test filter, that is all of them.
 *
 * `configDir` is the directory of the config file, which Playwright resolves
 * `testDir` against whatever the working directory is (so
 * `cd e2e && playwright test -c ..` narrows too). `crossServerSpecs` maps a
 * spec's file name to the ports it addresses beyond its project's own server.
 */
export function selectWebServers(
  config: PlaywrightTestConfig,
  configDir: string,
  crossServerSpecs: Readonly<Record<string, readonly number[]>>,
  selection: TestSelection | undefined,
): WebServer[] {
  const all = webServersOf(config);
  if (
    !selection ||
    (selection.projects === undefined && selection.testFilters.length === 0)
  ) {
    return all;
  }
  const projects = (config.projects ?? []).filter(
    (project) =>
      selection.projects === undefined ||
      projectSelected(selection.projects, project.name ?? ""),
  );
  // A --project that names nothing: Playwright refuses it with its own
  // "Project(s) ... not found" before any server starts, so this list is
  // never used. Full, so that is true whatever Playwright does.
  if (projects.length === 0) return all;

  const testDir = path.resolve(configDir, config.testDir ?? ".");
  const wanted = new Set<number>();
  for (const file of listTestFiles(testDir)) {
    if (!fileSelected(selection.testFilters, file)) continue;
    const owners = projects.filter((project) => owns(project, file));
    if (owners.length === 0) continue;
    for (const owner of owners) {
      const port = portOf(owner.use?.baseURL);
      if (port !== undefined) wanted.add(port);
    }
    for (const port of crossServerSpecs[path.basename(file)] ?? []) {
      wanted.add(port);
    }
  }

  // Close over what each wanted server's environment dials.
  const byPort = new Map(all.map((server) => [portOf(server.url), server]));
  const queue = [...wanted];
  while (queue.length > 0) {
    const server = byPort.get(queue.pop());
    for (const value of Object.values(server?.env ?? {})) {
      const port = portOf(value);
      if (port !== undefined && !wanted.has(port)) {
        wanted.add(port);
        queue.push(port);
      }
    }
  }
  return all.filter((server) => wanted.has(portOf(server.url) ?? -1));
}
