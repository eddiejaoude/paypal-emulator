/**
 * Tests for the documentation drift gate (`npm run check:docs`).
 *
 * The gate is only useful if it FAILS on real drift with a file and a line a
 * contributor can jump to, and stays quiet on the things that look like drift
 * but aren't: a localhost example pointing at the reader's own app, a
 * placeholder discussed in prose, a platform variable no user ever sets.
 * Each case below builds a throwaway repository that isolates one of those.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { checkDocs, staticPageRoutes } from "../../scripts/check-docs.mjs";
import { DOCS_SITE_URL } from "../../lib/docs-site.mjs";

const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A minimal repository: files by relative path. */
function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "paypal-emulator-check-docs-"));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

/** Where the env checks read the Configuration table (#1275). */
const CONFIG_PAGE = "app/docs/configuration/page.mdx";

/**
 * A docs page as check:docs (metadata) accepts it: `source` with a title and
 * description exported AFTER it, so every line a case asserts on keeps its
 * number.
 */
function docsPage(source: string): string {
  return `${source}\nexport const metadata = {\n  title: "Fixture",\n  description: "A fixture page.",\n};\n`;
}

/**
 * A Markdown file the toc check is satisfied with: a title, a contents list
 * of its one `##` section, then that section holding `extra` from line 11.
 */
function outlined(title: string, extra = ""): string {
  return `# ${title}

A fixture.

## Contents

- [Next section](#next-section)

## Next section

${extra}
`;
}

/** A README with a valid contents list and `extra` on line 11. */
function readme(extra = ""): string {
  return outlined("PayPal Emulator", extra);
}

/** A Configuration page whose table documents exactly `names`, from line 7. */
function configPage(names: string[]): string {
  const rows = names.map((n) => `| \`${n}\` | No | Something. |`).join("\n");
  return docsPage(`# Configuration

## Variables

| Variable | Required | Description |
| -------- | -------- | ----------- |
${rows}
`);
}

/** The README and the Configuration page, as `repo()` entries. */
function docs(names: string[], extra = ""): Record<string, string> {
  return { "README.md": readme(extra), [CONFIG_PAGE]: configPage(names) };
}

/**
 * A lib/env-names.mjs listing exactly `names`, in the shape the real one
 * has: the env-known check reads its double-quoted literals as text.
 */
function envNames(names: string[]): string {
  return [
    "export const PAYPAL_EMULATOR_ENV_NAMES = Object.freeze([",
    ...names.map((name) => `  "${name}",`),
    "]);",
  ].join("\n");
}

const problemsOf = (root: string) => checkDocs({ root }).problems;

describe("check:docs — env table", () => {
  it("reports an undocumented process.env read at its file and line", () => {
    const root = repo({
      ...docs(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/env-names.mjs": envNames([
        "PAYPAL_EMULATOR_WIDGET_URL",
        "PAYPAL_EMULATOR_NEW_KNOB",
      ]),
      // Read inside a function: a module-scope read is what the env-lazy
      // check refuses, and each case here is about one check.
      "lib/thing.ts": [
        "export const a = () => process.env.PAYPAL_EMULATOR_WIDGET_URL;",
        "export const b = () => process.env.PAYPAL_EMULATOR_NEW_KNOB;",
      ].join("\n"),
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "env",
      file: "lib/thing.ts",
      line: 2,
    });
    expect(problems[0].message).toBe(
      "PAYPAL_EMULATOR_NEW_KNOB is read here but missing from the Configuration table in app/docs/configuration/page.mdx. Document it or allowlist it in scripts/check-docs.mjs with a reason.",
    );
  });

  it("reports a documented variable nothing reads any more", () => {
    const root = repo({
      ...docs(["PAYPAL_EMULATOR_WIDGET_URL", "PAYPAL_EMULATOR_GONE"]),
      "lib/env-names.mjs": envNames(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/thing.ts":
        "export const a = () => process.env.PAYPAL_EMULATOR_WIDGET_URL;",
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "env",
      file: CONFIG_PAGE,
      line: 8,
    });
    expect(problems[0].message).toContain("PAYPAL_EMULATOR_GONE");
  });

  it("accepts bracket reads and platform variables from the allowlist", () => {
    const root = repo({
      ...docs(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/env-names.mjs": envNames(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/thing.ts":
        'export const a = () => process.env["PAYPAL_EMULATOR_WIDGET_URL"];',
      "scripts/gate.mjs": "const s = process.env.GITHUB_STEP_SUMMARY;",
    });

    expect(problemsOf(root)).toEqual([]);
  });

  it("reads code, not comments that discuss a variable", () => {
    // e2e/support/cloudflared.ts explains the upstream package's own
    // `process.env.CLOUDFLARED_BIN`. Documenting that in PayPal Emulator's
    // Configuration table would be a lie in the other direction, so a
    // comment is prose about a variable and not a read of it.
    const root = repo({
      ...docs(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/env-names.mjs": envNames(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "e2e/support/thing.ts": [
        "/**",
        " * The package reads process.env.SOMEBODY_ELSES_KNOB itself.",
        " */",
        "// and process.env.NOR_THIS_ONE",
        "const a = process.env.PAYPAL_EMULATOR_WIDGET_URL;",
      ].join("\n"),
    });

    expect(problemsOf(root)).toEqual([]);
  });

  it("reads the table on the Configuration page, not a README section", () => {
    // The table moved out of README.md (#1275). A row left behind in a
    // README "Configuration" heading documents nothing: the reference a
    // reader is sent to is /docs/configuration.
    const root = repo({
      "README.md": readme(
        [
          "| Variable | Required | Description |",
          "| -------- | -------- | ----------- |",
          "| `PAYPAL_EMULATOR_WIDGET_URL` | No | Something. |",
        ].join("\n"),
      ),
      "lib/env-names.mjs": envNames(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/thing.ts":
        "export const a = () => process.env.PAYPAL_EMULATOR_WIDGET_URL;",
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "env",
      file: "lib/thing.ts",
      line: 1,
    });
    expect(problems[0].message).toContain(CONFIG_PAGE);
  });

  it("ignores a variable named inside a fence on the Configuration page", () => {
    const root = repo({
      "README.md": readme(),
      [CONFIG_PAGE]: [
        configPage(["PAYPAL_EMULATOR_WIDGET_URL"]),
        "```md",
        "| `PAYPAL_EMULATOR_EXAMPLE_ONLY` | No | An example row. |",
        "```",
      ].join("\n"),
      "lib/env-names.mjs": envNames(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/thing.ts":
        "export const a = () => process.env.PAYPAL_EMULATOR_WIDGET_URL;",
    });

    expect(problemsOf(root)).toEqual([]);
  });
});

describe("check:docs — env-known", () => {
  it("reports a PAYPAL_EMULATOR_* read missing from lib/env-names.mjs", () => {
    const root = repo({
      ...docs(["PAYPAL_EMULATOR_WIDGET_URL", "PAYPAL_EMULATOR_NEW_KNOB"]),
      "lib/env-names.mjs": envNames(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/thing.ts": [
        "export const a = () => process.env.PAYPAL_EMULATOR_WIDGET_URL;",
        "export const b = () => process.env.PAYPAL_EMULATOR_NEW_KNOB;",
      ].join("\n"),
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "env-known",
      file: "lib/thing.ts",
      line: 2,
    });
    expect(problems[0].message).toBe(
      "PAYPAL_EMULATOR_NEW_KNOB is read here but missing from lib/env-names.mjs, so startup would warn that it is unknown. Add it to PAYPAL_EMULATOR_ENV_NAMES.",
    );
  });

  it("reports a listed name nothing reads", () => {
    const root = repo({
      ...docs(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/env-names.mjs": envNames([
        "PAYPAL_EMULATOR_WIDGET_URL",
        "PAYPAL_EMULATOR_GONE",
      ]),
      "lib/thing.ts":
        "export const a = () => process.env.PAYPAL_EMULATOR_WIDGET_URL;",
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "env-known",
      file: "lib/env-names.mjs",
      line: 3,
    });
    expect(problems[0].message).toContain("PAYPAL_EMULATOR_GONE");
  });

  it("treats a missing list as an empty one", () => {
    const root = repo({
      ...docs(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/thing.ts":
        "export const a = () => process.env.PAYPAL_EMULATOR_WIDGET_URL;",
    });

    expect(problemsOf(root).map((p: { check: string }) => p.check)).toEqual([
      "env-known",
    ]);
  });

  it("passes when the list and the reads agree, and ignores other prefixes", () => {
    const root = repo({
      ...docs(["PAYPAL_EMULATOR_WIDGET_URL", "E2E_PORT"]),
      "lib/env-names.mjs": envNames(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/thing.ts":
        "export const a = () => process.env.PAYPAL_EMULATOR_WIDGET_URL;",
      "e2e/support/ports.ts": "export const p = Number(process.env.E2E_PORT);",
    });

    expect(problemsOf(root)).toEqual([]);
  });
});

describe("check:docs — env-lazy", () => {
  /**
   * The class of bug #285 was: a module under lib/, app/ or components/ that
   * answers from the environment as it LOADS has frozen that answer for the
   * whole process. It put the unit suite's fixtures into the developer's live
   * database, and only on the machines that had one.
   */
  const lazyRepo = (files: Record<string, string>) =>
    repo({ ...docs(["PAYPAL_EMULATOR_WIDGET_URL"]), ...files });

  it("reports a module-scope read at its file and line", () => {
    const root = lazyRepo({
      "lib/thing.ts": [
        "export function lazy() {",
        "  return process.env.PAYPAL_EMULATOR_WIDGET_URL;",
        "}",
        "export const eager = process.env.PAYPAL_EMULATOR_WIDGET_URL;",
      ].join("\n"),
    });

    const problems = problemsOf(root).filter((p) => p.check === "env-lazy");

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ file: "lib/thing.ts", line: 4 });
    expect(problems[0].message).toContain("PAYPAL_EMULATOR_WIDGET_URL");
  });

  it("reports the accessor call one step removed from the read", () => {
    // What #285 actually looked like: no `process.env` anywhere near the
    // line, just a path derived from a call that reads it.
    const root = lazyRepo({
      "lib/env-flags.ts": [
        "export function dataDir() {",
        "  return process.env.PAYPAL_EMULATOR_WIDGET_URL ?? '.paypal-emulator';",
        "}",
      ].join("\n"),
      "lib/state-store.ts": [
        "import { dataDir } from './env-flags';",
        "const DATA_DIR = dataDir();",
        "export const STATE_FILE = `${DATA_DIR}/state.json`;",
      ].join("\n"),
    });

    const problems = problemsOf(root).filter((p) => p.check === "env-lazy");

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ file: "lib/state-store.ts", line: 2 });
    expect(problems[0].message).toContain("dataDir()");
    expect(problems[0].message).toContain("lib/env-flags.ts");
  });

  it("follows the chain further than one hop", () => {
    // The shape the audit missed while its accessor set was one hop deep,
    // and it was a real module rather than a hypothetical: sample-events
    // built its fixtures at load through a wire builder that composed links
    // from `getMockPublicUrl()`, and the builder never spells `process.env`,
    // so the freeze was reported as none (found in review of #305). The
    // middle module is the whole test: remove it and the one-hop case above
    // already passes.
    const root = lazyRepo({
      "lib/env.ts": [
        "export function publicUrl() {",
        "  return process.env.PAYPAL_EMULATOR_WIDGET_URL ?? 'http://127.0.0.1';",
        "}",
      ].join("\n"),
      "lib/wire.ts": [
        "import { publicUrl } from './env';",
        "export function buildLink(id: string) {",
        "  return `${publicUrl()}/things/${id}`;",
        "}",
      ].join("\n"),
      "lib/samples.ts": [
        "import { buildLink } from './wire';",
        "export const SAMPLES = [buildLink('one')];",
      ].join("\n"),
    });

    const problems = problemsOf(root).filter((p) => p.check === "env-lazy");

    // Only the module that CALLS at load is reported. `lib/wire.ts` answers
    // from the environment but does it inside a function, which is the whole
    // point of the rule.
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ file: "lib/samples.ts", line: 2 });
    expect(problems[0].message).toContain("buildLink()");
    expect(problems[0].message).toContain("lib/wire.ts");
  });

  it("does not report a module that only calls an accessor lazily", () => {
    // The other half of the fixpoint: joining the accessor set is not itself
    // a finding. A transitive rule that reported every module in the chain
    // would fire on correct code, and a check that fires on correct code is
    // one people delete.
    const root = lazyRepo({
      "lib/env.ts":
        "export function publicUrl() { return process.env.PAYPAL_EMULATOR_WIDGET_URL; }",
      "lib/wire.ts": [
        "import { publicUrl } from './env';",
        "export function buildLink(id: string) {",
        "  return `${publicUrl()}/things/${id}`;",
        "}",
      ].join("\n"),
      "lib/samples.ts": [
        "import { buildLink } from './wire';",
        "export function samples() {",
        "  return [buildLink('one')];",
        "}",
      ].join("\n"),
    });

    expect(problemsOf(root).filter((p) => p.check === "env-lazy")).toEqual([]);
  });

  it("reports a read wrapped in an immediately invoked function", () => {
    // A function that is called where it is written runs at module load like
    // any other statement, so wrapping the read in one changes nothing but
    // the shape of the trap.
    const root = lazyRepo({
      "lib/thing.ts":
        "export const eager = (() => process.env.PAYPAL_EMULATOR_WIDGET_URL)();",
    });

    expect(problemsOf(root).filter((p) => p.check === "env-lazy")).toHaveLength(
      1,
    );
  });

  it("accepts a read inside a class method, and refuses a static field", () => {
    // A method body runs per call; a static field initializer runs when the
    // class is defined, which is module load.
    const root = lazyRepo({
      "lib/thing.ts": [
        "export class Widget {",
        "  static url = process.env.PAYPAL_EMULATOR_WIDGET_URL;",
        "  read() {",
        "    return process.env.PAYPAL_EMULATOR_WIDGET_URL;",
        "  }",
        "}",
      ].join("\n"),
    });

    const problems = problemsOf(root).filter((p) => p.check === "env-lazy");

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ line: 2 });
  });

  it("leaves the one-shot surfaces alone", () => {
    // A script, the e2e harness and a root config each live for one
    // invocation, so a value read as they load cannot outlive the answer it
    // was read for. Only the long-lived process is audited.
    const root = lazyRepo({
      "scripts/gate.mjs": "const s = process.env.PAYPAL_EMULATOR_WIDGET_URL;",
      "e2e/support/ports.ts":
        "export const p = process.env.PAYPAL_EMULATOR_WIDGET_URL;",
      "playwright.config.ts":
        "const c = process.env.PAYPAL_EMULATOR_WIDGET_URL;",
      "lib/thing.ts":
        "export const read = () => process.env.PAYPAL_EMULATOR_WIDGET_URL;",
    });

    expect(problemsOf(root).filter((p) => p.check === "env-lazy")).toEqual([]);
  });
});

describe("check:docs — links, routes and anchors", () => {
  it("reports a relative link to a file that does not exist", () => {
    const root = repo({
      "README.md": readme("See [security](./SECURITY.md) for details."),
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "links",
      file: "README.md",
      line: 11,
    });
    expect(problems[0].message).toContain("./SECURITY.md");
  });

  it("reports an anchor that no heading in the target file produces", () => {
    const root = repo({
      "README.md": readme("See [versions](./SECURITY.md#supported-versions)."),
      "SECURITY.md": "# Security\n\n## Reporting\n",
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0].check).toBe("anchors");
    expect(problems[0].message).toContain("supported-versions");
  });

  it("accepts an anchor once the heading exists, backticks and all", () => {
    const root = repo({
      "README.md": readme("See [versions](./SECURITY.md#supported-versions)."),
      "SECURITY.md": "# Security\n\n## Supported versions\n",
    });

    expect(problemsOf(root)).toEqual([]);
  });

  it("reports a landing-page feature card pointing at a missing route", () => {
    const root = repo({
      "README.md": readme(),
      "app/docs/emulator/page.mdx": docsPage("# Emulator\n"),
      "app/page.tsx": [
        "const FEATURES = [",
        '  { title: "Emulator", href: "/docs/emulator" },',
        '  { title: "Ghost", href: "/docs/ghost" },',
        "];",
      ].join("\n"),
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "routes",
      file: "app/page.tsx",
      line: 3,
    });
    expect(problems[0].message).toContain("/docs/ghost");
  });

  it("follows the card inventory into lib/, not just the page that renders it", () => {
    const root = repo({
      "README.md": readme(),
      "app/docs/emulator/page.mdx": docsPage("# Emulator\n"),
      "lib/features.ts": [
        "export const FEATURES = [",
        '  { title: "Emulator", href: "/docs/emulator" },',
        '  { title: "Matrix", href: "/docs/features" },',
        "];",
      ].join("\n"),
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "routes",
      file: "lib/features.ts",
      line: 3,
    });
  });

  it("resolves dynamic segments, route groups and metadata routes", () => {
    const root = repo({
      "README.md": readme(),
      "app/icon.tsx": "export default function Icon() {}",
      "app/(marketing)/pricing/page.tsx": "export default function P() {}",
      "app/dashboard/payments/[id]/page.tsx": "export default function P() {}",
      "app/nav.tsx": [
        'const links = [{ href: "/icon" }, { href: "/pricing" }];',
        'const one = { href: "/dashboard/payments/abc" };',
      ].join("\n"),
    });

    expect(problemsOf(root)).toEqual([]);
  });

  it("accepts a link to a file under public/, and only a file", () => {
    const root = repo({
      "README.md": readme(
        [
          "![A shot](/images/docs/shot.png)",
          "[The folder](/images/docs)",
          "![A missing shot](/images/docs/gone.png)",
        ].join("\n\n"),
      ),
      "public/images/docs/shot.png": "png",
    });

    const problems = problemsOf(root);

    expect(problems.map((p) => ({ check: p.check, line: p.line }))).toEqual([
      { check: "routes", line: 13 },
      { check: "routes", line: 15 },
    ]);
    expect(problems[0].message).toContain("/images/docs is not a route");
    expect(problems[1].message).toContain("/images/docs/gone.png");
  });

  it("checks a route named in prose, not just linked ones", () => {
    const root = repo({
      "README.md": readme("Sync failures are recorded on /dashboard/logs."),
      "app/dashboard/page.tsx": "export default function P() {}",
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "routes",
      file: "README.md",
      line: 11,
    });
    expect(problems[0].message).toContain("/dashboard/logs");
  });

  it("does not read API base URLs or filesystem paths as page references", () => {
    const root = repo({
      "README.md": readme(
        [
          "Point your client at http://localhost:2999/api/mock and append paths.",
          "Read node_modules/next/dist/docs/01-app before editing.",
        ].join("\n\n"),
      ),
      "app/api/mock/[...path]/route.ts": "export function GET() {}",
    });

    expect(problemsOf(root)).toEqual([]);
  });

  it("checks PayPal Emulator's own localhost examples but leaves the reader's app alone", () => {
    const root = repo({
      "README.md": readme(
        [
          "See [the docs](http://localhost:2999/docs/webhooks).",
          "Forward to [your handler](http://localhost:3000/api/webhooks/paypal).",
          "Read [the spec](https://developer.paypal.com/does-not-exist).",
        ].join("\n\n"),
      ),
      "app/docs/webhooks/page.mdx": docsPage("# Webhooks\n"),
    });

    expect(problemsOf(root)).toEqual([]);

    const broken = repo({
      "README.md": readme("See [the docs](http://localhost:2999/docs/gone)."),
      "app/docs/webhooks/page.mdx": docsPage("# Webhooks\n"),
    });

    expect(problemsOf(broken)).toHaveLength(1);
    expect(problemsOf(broken)[0].check).toBe("routes");
  });

  it("checks a README link to the hosted docs site against app/, offline", () => {
    // The README links the hosted docs so a reader on GitHub can open them
    // (#1451). Those pages are this tree's app/docs routes, so a renamed page
    // or heading has to fail here, as the localhost links it replaced did.
    const site = DOCS_SITE_URL.replace(/\/$/, "");
    const pages = {
      "app/page.tsx": "export default function P() {}",
      "app/docs/modes/page.mdx": docsPage(
        "# Modes\n\n## What leaves your machine\n",
      ),
      "app/dashboard/page.tsx": "export default function P() {}",
      "app/sitemap.ts": "export default function sitemap() {}",
    };
    const root = repo({
      ...pages,
      "README.md": readme(
        [
          `Read [the docs](${site}/) online.`,
          `See [what leaves](${site}/docs/modes/#what-leaves-your-machine).`,
        ].join("\n\n"),
      ),
    });

    expect(problemsOf(root)).toEqual([]);

    const broken = repo({
      ...pages,
      "README.md": readme(
        [
          `See [a page](${site}/docs/gone/).`,
          `See [a heading](${site}/docs/modes/#gone).`,
          `See [no slash](${site}/docs/modes).`,
          `See [the dashboard](${site}/dashboard/).`,
          `See [the sitemap](${site}/sitemap.xml).`,
        ].join("\n\n"),
      ),
    });

    expect(
      problemsOf(broken).map((p) => ({ check: p.check, line: p.line })),
    ).toEqual([
      { check: "routes", line: 11 },
      { check: "anchors", line: 13 },
      { check: "links", line: 15 },
      { check: "routes", line: 17 },
      { check: "routes", line: 19 },
    ]);
    // A metadata route is not published either, and the message says why.
    expect(problemsOf(broken)[4].message).toContain(
      "publishes only the landing page and /docs, so /sitemap.xml is not on it",
    );
  });

  it("resolves a route that carries a query, and audits the rest of the target anyway", () => {
    // The Settings tabs put the selected tab in `?tab=`, which made the
    // header's chaos chip the first href in the repo to carry a query. The
    // gate matched `path?query` whole against the route pattern and reported
    // a page that exists as a route nothing answers.
    const root = repo({
      "README.md": readme(
        "Chaos lives on [Settings](/dashboard/settings?tab=testing).",
      ),
      "app/dashboard/settings/page.tsx": "export default function P() {}",
      "components/chip.tsx":
        'const chip = { href: "/dashboard/settings?tab=testing#chaos" };',
    });

    expect(problemsOf(root)).toEqual([]);

    // The loosening is the query and nothing else: a typo in the path in
    // front of it still fails, or the check would have stopped auditing
    // every href that grew a parameter.
    const typo = repo({
      "README.md": readme(),
      "app/dashboard/settings/page.tsx": "export default function P() {}",
      "components/chip.tsx":
        'const chip = { href: "/dashboard/setting?tab=testing" };',
    });

    const problems = problemsOf(typo);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "routes",
      file: "components/chip.tsx",
      line: 1,
    });
    expect(problems[0].message).toContain("/dashboard/setting?tab=testing");

    // And the anchor behind the query is still checked against the page it
    // names.
    const badAnchor = repo({
      "README.md": readme(
        "See [chaos](/docs/failure-simulation?from=readme#no-such-heading).",
      ),
      "app/docs/failure-simulation/page.mdx": docsPage(
        "# Failure simulation\n\n## Chaos\n",
      ),
    });

    expect(problemsOf(badAnchor)).toHaveLength(1);
    expect(problemsOf(badAnchor)[0].check).toBe("anchors");
  });
});

describe("the app's own route list", () => {
  /**
   * `staticPageRoutes` is what e2e/a11y.spec.ts audits, through
   * e2e/support/routes.ts. It replaced a list read off the rendered `nav a`,
   * which silently omitted every page no nav links to — /dashboard/settings
   * among them, so the accessibility audit had never loaded it.
   */
  it("lists the pages a navigation could miss, and nothing that is not a page", () => {
    const root = repo({
      "README.md": readme(),
      "app/page.tsx": "export default function P() {}",
      "app/setup/page.tsx": "export default function P() {}",
      "app/docs/emulator/page.mdx": docsPage("# Emulator\n"),
      "app/(marketing)/pricing/page.tsx": "export default function P() {}",
      // A page nothing links to is exactly the case that used to vanish.
      "app/dashboard/settings/page.tsx": "export default function P() {}",
      // Not pages: a route handler, a metadata route, and a component beside
      // a page. Auditing any of them with axe would be auditing a response.
      "app/api/mock/route.ts": "export function GET() {}",
      "app/icon.tsx": "export default function Icon() {}",
      "app/dashboard/settings/tabs.ts": "export const T = 1;",
    });

    expect(staticPageRoutes(root)).toEqual([
      "/",
      "/dashboard/settings",
      "/docs/emulator",
      "/pricing",
      "/setup",
    ]);
  });

  it("leaves dynamic routes out, because they have no URL until a spec picks a record", () => {
    const root = repo({
      "README.md": readme(),
      "app/dashboard/payments/page.tsx": "export default function P() {}",
      "app/dashboard/payments/[id]/page.tsx": "export default function P() {}",
      "app/docs/[...slug]/page.tsx": "export default function P() {}",
    });

    expect(staticPageRoutes(root)).toEqual(["/dashboard/payments"]);
  });
});

describe("check:docs — placeholders", () => {
  it("reports an unstamped placeholder inside a command a reader would run", () => {
    const root = repo({
      "README.md": readme(),
      "CONTRIBUTING.md": outlined(
        "Contributing",
        ["```bash", "git clone <repo-url> && cd paypal-emulator", "```"].join(
          "\n",
        ),
      ),
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "placeholders",
      file: "CONTRIBUTING.md",
      line: 12,
    });
  });

  it("ignores a placeholder discussed as a term in prose", () => {
    const root = repo({
      "README.md": readme(),
      "CONTRIBUTING.md": outlined(
        "Contributing",
        "The check rejects `<repo-url>` and `OWNER/REPO`.",
      ),
    });

    expect(problemsOf(root)).toEqual([]);
  });

  it("reports a placeholder left in publishing metadata", () => {
    const root = repo({
      "README.md": readme(),
      "package.json": JSON.stringify(
        {
          name: "paypal-emulator",
          homepage: "https://github.com/OWNER/REPO#readme",
        },
        null,
        2,
      ),
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "placeholders",
      file: "package.json",
    });
  });
});

describe("check:docs — the project tree", () => {
  /** A README whose "Project structure" fence draws `rows`. */
  const withTree = (rows: string[]) =>
    readme(["```", "paypal-emulator/", ...rows, "```"].join("\n"));

  it("reports a path the tree draws that the repository does not have", () => {
    const root = repo({
      "README.md": withTree(["├── proxy.ts", "└── lib/", "    └── gone.ts"]),
      "proxy.ts": "",
      "lib/db.ts": "",
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "tree",
      file: "README.md",
      line: 15,
    });
    expect(problems[0].message).toContain("lib/gone.ts");
  });

  it("reports a file the tree draws as a directory", () => {
    const root = repo({
      "README.md": withTree(["└── proxy.ts/"]),
      "proxy.ts": "",
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ check: "tree", line: 13 });
    expect(problems[0].message).toContain("draws it as a directory");
  });

  it("reports a directory the tree draws without its trailing slash", () => {
    const root = repo({
      "README.md": withTree(["└── lib"]),
      "lib/db.ts": "",
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ check: "tree", line: 13 });
    expect(problems[0].message).toContain("without a trailing slash");
  });

  it("accepts a tree whose every row resolves, nesting included", () => {
    const root = repo({
      "README.md": withTree([
        "├── proxy.ts",
        "├── lib/",
        "│   ├── db.ts",
        "│   └── emulator/",
        "│       └── seed.ts",
        "└── app/",
        "    └── api/",
      ]),
      "proxy.ts": "",
      "lib/db.ts": "",
      "lib/emulator/seed.ts": "",
      "app/api/mock/route.ts": "",
    });

    expect(problemsOf(root)).toEqual([]);
  });

  it("leaves a fence with no root row alone", () => {
    // A fence is a tree because it opens with a root, not because it holds a
    // connector: /docs draws state machines with the same box characters
    // (`└──cancel──▶ CANCELLED`), and those are transitions, not paths.
    const root = repo({
      "README.md": readme(
        [
          "```text",
          "DRAFT ──send──▶ SENT",
          "      └──cancel──▶ CANCELLED",
          "```",
          "",
          "```bash",
          "cp .env.example .env.local",
          "rm -rf .paypal-emulator",
          "```",
        ].join("\n"),
      ),
    });

    expect(problemsOf(root)).toEqual([]);
  });

  it("reports a tree rooted somewhere other than the clone, and says how to exempt it", () => {
    // The escape hatch is ALLOWLIST.tree, keyed by this root row. Empty
    // today, which is why the failure has to name it.
    const root = repo({
      "README.md": readme(
        ["```", ".paypal-emulator/", "└── offline.db", "```"].join("\n"),
      ),
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ check: "tree", line: 13 });
    expect(problems[0].message).toContain(".paypal-emulator/");
  });

  it("reads the tree where CONTRIBUTING.md draws it", () => {
    // The project tree moved from README.md to CONTRIBUTING.md (#1275). A
    // stale row there fails exactly as it did in the README.
    const root = repo({
      "README.md": readme(),
      "CONTRIBUTING.md": outlined(
        "Contributing",
        ["```", "paypal-emulator/", "├── proxy.ts", "└── gone.ts", "```"].join(
          "\n",
        ),
      ),
      "proxy.ts": "",
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "tree",
      file: "CONTRIBUTING.md",
      line: 14,
    });
    expect(problems[0].message).toContain("gone.ts");
  });
});

describe("check:docs — counted claims", () => {
  const action = (name: string) =>
    `"use server";\n\nexport async function ${name}() {}\n`;

  it("reports a number the tree no longer answers", () => {
    const root = repo({
      "README.md": readme(
        "The tree has 3 Server Action modules, one per page's mutations.",
      ),
      "app/actions/sync.ts": action("syncAll"),
      "app/actions/order.ts": action("createOrder"),
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "counts",
      file: "README.md",
      line: 11,
    });
    expect(problems[0].message).toContain("there are 2");
  });

  it("accepts the number the tree does answer", () => {
    const root = repo({
      "README.md": readme("Two of them: 2 Server Action modules."),
      "app/actions/sync.ts": action("syncAll"),
      "app/actions/order.ts": action("createOrder"),
    });

    expect(problemsOf(root)).toEqual([]);
  });

  it("counts the modules carrying the directive, not the files beside them", () => {
    // app/actions/result.ts is the shared result helper under
    // `server-only`: it lives there and is not a Server Action, so a number
    // that counted it would not mean what the sentence says.
    const root = repo({
      "README.md": readme("One action: 1 Server Action modules."),
      "app/actions/sync.ts": action("syncAll"),
      "app/actions/result.ts":
        'import "server-only";\n\nexport type ActionResult = { ok: boolean };\n',
    });

    expect(problemsOf(root)).toEqual([]);
  });

  it("sees the directive through a comment on its own line", () => {
    // A miscount here would MISDIRECT: the failure names a number, and the
    // next author writes it down. So a trailing `// …` on the directive, or
    // an inline block before it, must not hide it.
    const root = repo({
      "README.md": readme("Both count: 2 Server Action modules."),
      "app/actions/sync.ts": '"use server"; // the sync actions\n',
      "app/actions/order.ts": '/* eslint-disable */ "use server";\n',
    });

    expect(problemsOf(root)).toEqual([]);
  });

  it("counts the pages under app/docs, and not a metadata route beside them", () => {
    const root = repo({
      "README.md": readme("The docs are an index plus 2 pages."),
      "app/docs/page.mdx": docsPage("# Docs\n"),
      "app/docs/webhooks/page.mdx": docsPage("# Webhooks\n"),
      "app/docs/modes/page.mdx": docsPage("# Modes\n"),
      // Answers /docs/icon, so the route table holds it — but nobody reads
      // it as a page.
      "app/docs/icon.tsx": "export default function Icon() {}\n",
    });

    expect(problemsOf(root)).toEqual([]);
  });

  it("checks a number CONTRIBUTING.md states, now that the tree lives there", () => {
    const root = repo({
      "README.md": readme(),
      "CONTRIBUTING.md": outlined(
        "Contributing",
        "The docs are an index plus 3 pages.",
      ),
      "app/docs/page.mdx": docsPage("# Docs\n"),
      "app/docs/modes/page.mdx": docsPage("# Modes\n"),
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "counts",
      file: "CONTRIBUTING.md",
      line: 11,
    });
    expect(problems[0].message).toContain("there are 1");
  });
});

describe("check:docs — contents lists", () => {
  /** A file whose contents list links `entries`, followed by `sections`. */
  const file = (entries: string[], sections: string[]) =>
    [
      "# Title",
      "",
      "## Contents",
      "",
      ...entries.map((slug) => `- [${slug}](#${slug})`),
      "",
      ...sections.flatMap((heading) => [`## ${heading}`, "", "Text.", ""]),
    ].join("\n");

  const tocProblems = (files: Record<string, string>) =>
    problemsOf(repo(files)).filter((p: { check: string }) => p.check === "toc");

  it("accepts a list that links every ## section in order", () => {
    expect(
      tocProblems({
        "README.md": file(["start", "two-words"], ["Start", "Two words"]),
        "CONTRIBUTING.md": file(["setup"], ["Setup"]),
      }),
    ).toEqual([]);
  });

  it("reports a file with no contents list", () => {
    const problems = tocProblems({
      "README.md": readme(),
      "CONTRIBUTING.md": "# Contributing\n\n## Setup\n\nText.\n",
    });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ file: "CONTRIBUTING.md", line: 1 });
    expect(problems[0].message).toContain('"## Contents"');
  });

  it("reports a ## section the list leaves out, at the section", () => {
    const problems = tocProblems({
      "README.md": file(["start"], ["Start", "Testing"]),
    });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ file: "README.md", line: 11 });
    expect(problems[0].message).toContain("#testing");
  });

  it("reports an entry that is not a ## section after the list", () => {
    const problems = tocProblems({
      "README.md": file(["start", "gone"], ["Start"]),
    });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ file: "README.md", line: 6 });
    expect(problems[0].message).toContain("#gone");
  });

  it("reports the right entries in the wrong order", () => {
    const problems = tocProblems({
      "README.md": file(["testing", "start"], ["Start", "Testing"]),
    });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ file: "README.md", line: 3 });
    expect(problems[0].message).toContain("#start, #testing");
  });

  it("reports anything in the list that is not one link to a section", () => {
    const listed = file(["start"], ["Start"]).replace(
      "- [start](#start)\n",
      [
        "- [start](#start)",
        "Read these in order.",
        "- [Docs](https://example.com/docs)",
        "- [start](#start) and [start](#start)",
        "",
      ].join("\n"),
    );
    const problems = tocProblems({ "README.md": listed });

    expect(problems.map((p: { line: number }) => p.line)).toEqual([6, 7, 8]);
    expect(problems[0].message).toContain("only list items");
  });
});

describe("check:docs — line length", () => {
  const lengthProblems = (files: Record<string, string>) =>
    problemsOf(repo(files)).filter(
      (p: { check: string }) => p.check === "line-length",
    );

  it("accepts a line of exactly 1000 characters", () => {
    expect(
      lengthProblems({
        "README.md": readme("x".repeat(1000)),
        "CONTRIBUTING.md": outlined("Contributing", "x".repeat(1000)),
      }),
    ).toEqual([]);
  });

  it("reports a line of 1001 characters, in either file", () => {
    const problems = lengthProblems({
      "README.md": readme("x".repeat(1001)),
      "CONTRIBUTING.md": outlined("Contributing", "x".repeat(1001)),
    });

    expect(problems).toHaveLength(2);
    expect(problems.map((p: { file: string }) => p.file).sort()).toEqual([
      "CONTRIBUTING.md",
      "README.md",
    ]);
    expect(problems[0]).toMatchObject({ line: 11 });
    expect(problems[0].message).toContain("1001 characters");
  });

  it("counts characters, not UTF-16 code units", () => {
    // An arrow or an emoji in a docs line is one character to a reader.
    expect(
      lengthProblems({ "README.md": readme("→".repeat(999) + "😀") }),
    ).toEqual([]);
  });

  it("leaves other docs alone", () => {
    expect(
      lengthProblems({
        "README.md": readme(),
        "app/docs/modes/page.mdx": `# Modes\n\n${"x".repeat(1500)}\n`,
      }),
    ).toEqual([]);
  });
});

describe("check:docs — docs page metadata (#1434)", () => {
  const metadataProblems = (files: Record<string, string>) =>
    problemsOf(repo({ "README.md": readme(), ...files })).filter(
      (p: { check: string }) => p.check === "metadata",
    );

  it("accepts a page with its own title and description", () => {
    expect(
      metadataProblems({ "app/docs/modes/page.mdx": docsPage("# Modes\n") }),
    ).toEqual([]);
  });

  it("reports a page with no metadata, the index and a nested page alike", () => {
    const problems = metadataProblems({
      "app/docs/page.mdx": "# Docs\n",
      "app/docs/guides/run-in-ci/page.mdx": "# Run in CI\n",
    });

    expect(problems.map((p: { file: string }) => p.file).sort()).toEqual([
      "app/docs/guides/run-in-ci/page.mdx",
      "app/docs/page.mdx",
    ]);
    expect(problems[0]).toMatchObject({ line: 1 });
    expect(problems[0].message).toContain("exports no `metadata`");
  });

  it("reports a missing or empty field at the metadata's line, one finding each", () => {
    const problems = metadataProblems({
      "app/docs/modes/page.mdx": [
        'import { X } from "./x";',
        "",
        "export const metadata = {",
        '  title: "",',
        "};",
        "",
        "# Modes",
      ].join("\n"),
    });

    expect(
      problems.map((p: { line: number; message: string }) => [
        p.line,
        p.message.split(".")[0],
      ]),
    ).toEqual([
      [3, "`metadata` has no title"],
      [3, "`metadata` has no description"],
    ]);
  });

  it("does not take a description from the page body for the metadata's", () => {
    const problems = metadataProblems({
      "app/docs/modes/page.mdx": [
        "export const metadata = {",
        '  title: "Modes",',
        "};",
        "",
        "# Modes",
        "",
        'Set `description: "x"` in your config.',
      ].join("\n"),
    });

    expect(problems).toHaveLength(1);
    expect(problems[0].message).toContain("no description");
  });

  it("leaves Markdown outside app/docs, and non-page MDX inside it, alone", () => {
    expect(
      metadataProblems({
        "docs/contributing/coverage.md": "# Coverage\n",
        "app/docs/snippets/intro.mdx": "Shared text.\n",
      }),
    ).toEqual([]);
  });
});

describe("check:docs — .env.example", () => {
  // Fixtures here are built on a variable with no allowlist entry of its
  // own: an exempted name would prove the exemption in
  // scripts/check-docs.mjs rather than the check.
  it("reports a documented variable the example file never offers", () => {
    const root = repo({
      ...docs(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/env-names.mjs": envNames(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/thing.ts":
        "export const a = () => process.env.PAYPAL_EMULATOR_WIDGET_URL;",
      ".env.example": "# Nothing to see here.\n",
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "env-example",
      file: CONFIG_PAGE,
      line: 7,
    });
    expect(problems[0].message).toContain("PAYPAL_EMULATOR_WIDGET_URL");
  });

  it("reports a variable the example file offers with no row of its own", () => {
    const root = repo({
      ...docs(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/env-names.mjs": envNames(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/thing.ts":
        "export const a = () => process.env.PAYPAL_EMULATOR_WIDGET_URL;",
      ".env.example":
        "PAYPAL_EMULATOR_WIDGET_URL=\nPAYPAL_EMULATOR_MYSTERY=1\n",
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "env-example",
      file: ".env.example",
      line: 2,
    });
    expect(problems[0].message).toContain("PAYPAL_EMULATOR_MYSTERY");
  });

  it("counts a commented-out variable as offered", () => {
    // Most of the file is commented out on purpose — an unset variable is
    // what makes PayPal Emulator run offline — so a row is "offered" when the reader
    // can find and uncomment it.
    const root = repo({
      ...docs(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/env-names.mjs": envNames(["PAYPAL_EMULATOR_WIDGET_URL"]),
      "lib/thing.ts":
        "export const a = () => process.env.PAYPAL_EMULATOR_WIDGET_URL;",
      ".env.example":
        "# PAYPAL_EMULATOR_WIDGET_URL=https://widgets.example.com\n",
    });

    expect(problemsOf(root)).toEqual([]);
  });

  it("accepts the variables the allowlist keeps out of the example file", () => {
    // PAYPAL_EMULATOR_URL is read by the catalog CLI and PAYPAL_CONTRACT_* from
    // .env.contract.local: neither is copied to .env.local, and both carry a
    // reason in the allowlist.
    const root = repo({
      ...docs(["PAYPAL_EMULATOR_URL"]),
      "scripts/catalog.mjs": "const u = process.env.PAYPAL_EMULATOR_URL;",
      "lib/env-names.mjs": envNames(["PAYPAL_EMULATOR_URL"]),
      ".env.example": "# PAYPAL_CONTRACT_CLIENT_ID=\n",
    });

    expect(problemsOf(root)).toEqual([]);
  });
});

describe("check:docs — the audited env surface", () => {
  it("reads e2e/ and the root configs, not only lib, app and scripts", () => {
    const root = repo({
      "README.md": readme(),
      "e2e/support/ports.ts": "export const p = Number(process.env.E2E_PORT);",
      "lib/env-names.mjs": envNames(["PAYPAL_EMULATOR_NEW_KNOB"]),
      "playwright.config.ts": "const c = process.env.PAYPAL_EMULATOR_NEW_KNOB;",
    });

    const problems = problemsOf(root);

    expect(problems.map((p: { file: string }) => p.file).sort()).toEqual([
      "e2e/support/ports.ts",
      "playwright.config.ts",
    ]);
    expect(problems.every((p: { check: string }) => p.check === "env")).toBe(
      true,
    );
  });
});

describe("check:docs — architecture citations", () => {
  const SPEC = "docs/architecture/runtime.architecture.json";
  const CITATIONS = "docs/architecture/runtime.citations.json";
  /** Four lines: the sandbox base is on line 3. */
  const ENV_TS = [
    "export function getApiBase(): string {",
    "  if (offline) return mock;",
    '  return "https://api-m.sandbox.paypal.com";',
    "}",
    "",
  ].join("\n");
  const BASE = 'return "https://api-m.sandbox.paypal.com";';

  type Source = {
    path: string;
    line?: number;
    end_line?: number;
    label?: string;
  };

  /**
   * One component citing `sources`, with `matches` as its sidecar (or no
   * sidecar at all when `matches` is null). Pretty-printed as the real spec
   * is, so the first source's label lands on line 10.
   */
  const diagram = (
    sources: Source[],
    matches: Record<string, unknown> | null = {
      sandbox: { "Sandbox API base": BASE },
    },
  ) =>
    repo({
      "README.md": readme(),
      "lib/env.ts": ENV_TS,
      [SPEC]: JSON.stringify(
        { components: [{ id: "sandbox", sources }] },
        null,
        2,
      ),
      ...(matches ? { [CITATIONS]: JSON.stringify(matches, null, 2) } : {}),
    });
  const cite = (over: Partial<Source> = {}): Source => ({
    path: "lib/env.ts",
    line: 3,
    end_line: 3,
    label: "Sandbox API base",
    ...over,
  });

  it("accepts a range that contains its match string, and counts it", () => {
    const root = diagram([cite({ line: 1, end_line: 4 })]);

    const result = checkDocs({ root });

    expect(result.problems).toEqual([]);
    expect(result.counts.citations).toBe(1);
  });

  it("accepts a single-line citation with no end_line", () => {
    const root = diagram([
      { path: "lib/env.ts", line: 3, label: "Sandbox API base" },
    ]);

    expect(problemsOf(root)).toEqual([]);
  });

  it("reports a range that drifted off its match string, at the citation, naming where the text is now", () => {
    const root = diagram([cite({ line: 1, end_line: 2 })]);

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      check: "architecture",
      file: SPEC,
      line: 10,
    });
    expect(problems[0].message).toContain("lib/env.ts:1-2");
    expect(problems[0].message).toContain("no longer contains");
    expect(problems[0].message).toContain("lib/env.ts has it at line 3");
  });

  it("reports a match string the cited file no longer has anywhere", () => {
    const root = diagram([cite()], {
      sandbox: { "Sandbox API base": "return LIVE_BASE;" },
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0].message).toContain("no longer has it anywhere");
  });

  it.each([
    [
      "end_line one past the last line",
      cite({ line: 3, end_line: 5 }),
      "has 4 lines",
    ],
    [
      "line after end_line",
      cite({ line: 3, end_line: 2 }),
      "ends before it starts",
    ],
    ["line 0", cite({ line: 0, end_line: 3 }), "whole numbers from 1"],
    [
      "a file that does not exist",
      cite({ path: "lib/gone.ts" }),
      "not a file in the repository",
    ],
    ["a directory", cite({ path: "lib" }), "not a file in the repository"],
    [
      "no line, which would span the whole file",
      cite({ line: undefined, end_line: undefined }),
      "with no line",
    ],
  ])("reports a citation with %s", (_, source, message) => {
    const problems = problemsOf(diagram([source]));

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ check: "architecture", file: SPEC });
    expect(problems[0].message).toContain(message);
  });

  it("accepts end_line on the file's last line", () => {
    expect(problemsOf(diagram([cite({ line: 3, end_line: 4 })]))).toEqual([]);
  });

  it("reports a citation with no match string, and a match string with no citation", () => {
    const root = diagram([cite()], {
      sandbox: { "Sandbox base": BASE },
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatchObject({ file: SPEC, line: 10 });
    expect(problems[0].message).toContain("with no match string");
    expect(problems[1]).toMatchObject({ file: CITATIONS, line: 3 });
    expect(problems[1].message).toContain("belongs to no citation");
  });

  it("reports a citation with no label to key its match string by", () => {
    const root = diagram([{ path: "lib/env.ts", line: 3, end_line: 3 }], {});

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ check: "architecture", file: SPEC });
    expect(problems[0].message).toContain("with no label");
  });

  it("reports a component id the sidecar maps to a non-object once, on its own line", () => {
    const root = diagram([cite(), cite({ label: "Sandbox base, again" })], {
      sandbox: BASE,
    });

    const problems = problemsOf(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ file: CITATIONS, line: 2 });
    expect(problems[0].message).toContain(
      '"sandbox" must be an object of source label to match string',
    );
  });

  it("reports a diagram that cites sources but has no citations file", () => {
    const problems = problemsOf(diagram([cite()], null));

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ file: SPEC, line: 1 });
    expect(problems[0].message).toContain(`${CITATIONS} does not exist`);
  });
});
