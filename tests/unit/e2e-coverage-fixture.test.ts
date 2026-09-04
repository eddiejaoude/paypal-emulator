/**
 * Every e2e spec must take its `test` from e2e/support/coverage-fixture.
 *
 * That module's `test` overrides the `page` fixture to start and stop V8
 * coverage, which is the only way the browser half of the suite reaches the
 * merged report. A spec that imports `test` from "@playwright/test" still
 * passes, still drives the UI, and contributes nothing: every client-side line
 * it exercises reads as uncovered, so the 80% patch gate fails the author of
 * the component rather than the author of the spec. #93 was that bug — 36 of
 * the 39 specs had quietly opted out.
 *
 * The rule is mechanical, so it is enforced mechanically here rather than left
 * to review.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { at } from "../support/at";

const E2E_DIR = path.resolve(__dirname, "../../e2e");

/** The module every spec must get `test` (and `expect`) from. */
const FIXTURE_MODULE = "support/coverage-fixture";

const HOW_TO_FIX =
  'import { test, expect } from "./support/coverage-fixture";' +
  ' (types may still come from "@playwright/test": ' +
  'import type { Page } from "@playwright/test";)';

/** Every *.spec.ts under e2e/, repo-relative, sorted. */
const specFiles = (dir: string): string[] => {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...specFiles(full));
    else if (entry.name.endsWith(".spec.ts")) out.push(full);
  }
  return out.sort();
};

/**
 * The named bindings of every VALUE import from `module` in `source`, i.e.
 * ignoring `import type { … }` — a type-only import pulls in no runtime `test`
 * and is exactly how the specs still name Page/APIRequestContext.
 */
const valueImportsFrom = (source: string, module: string): string[] => {
  const names: string[] = [];
  const pattern = /import\s+(type\s+)?\{([^}]*)\}\s+from\s+"([^"]+)";/g;
  for (const match of source.matchAll(pattern)) {
    // Groups 2 and 3 are not optional in the pattern, so a match always
    // carries them; the defaults are what says so without asserting.
    const [, typeOnly, clause = "", from = ""] = match;
    if (typeOnly || !from.endsWith(module)) continue;
    for (const raw of clause.split(",")) {
      const name = raw.trim().replace(/^type\s+/, "");
      // `test as base` — the local alias is what the spec actually calls.
      if (name) names.push(at(name.split(/\s+as\s+/), 0));
    }
  }
  return names;
};

const specs = specFiles(E2E_DIR).map((file) => ({
  name: path.relative(E2E_DIR, file),
  source: readFileSync(file, "utf8"),
}));

describe("e2e specs and the coverage fixture", () => {
  it("finds the e2e specs", () => {
    // A broken walk would make every assertion below vacuously true.
    expect(specs.length).toBeGreaterThan(30);
  });

  it.each(specs)("$name imports test from the fixture", ({ name, source }) => {
    const fromPlaywright = valueImportsFrom(source, "@playwright/test");
    expect(
      fromPlaywright,
      `${name} imports {${fromPlaywright.join(", ")}} from "@playwright/test". ` +
        `Browser coverage is collected by the fixture's test, so use ${HOW_TO_FIX}`,
    ).not.toContain("test");

    expect(
      valueImportsFrom(source, FIXTURE_MODULE),
      `${name} does not import test from "${FIXTURE_MODULE}". Use ${HOW_TO_FIX}`,
    ).toContain("test");
  });
});
