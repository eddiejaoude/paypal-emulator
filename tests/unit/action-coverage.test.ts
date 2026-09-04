import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { at } from "../support/at";

/**
 * Every Server Action must be driven by at least one e2e spec.
 *
 * Ten of them were reachable only from a button nobody clicked (#73 §2.4),
 * and nothing stopped the eleventh from being added the same way: a Server
 * Action is a public entry point that a component, an agent (MCP) or a
 * pasted URL can call, so an unexercised one is an untested API — coverage
 * percentages don't catch it, because the action file itself gets imported
 * and counted either way.
 *
 * The claim is made by the spec, not inferred: a spec names the actions it
 * drives in an `@action <name>` comment, and this test only enforces that the
 * two sets match. It cannot verify that a spec really drives what it claims —
 * that is what review is for — but it does guarantee that a NEW action fails
 * CI until some spec takes responsibility for it, and that a renamed or
 * deleted action leaves no stale claim behind.
 */

/**
 * Every Server Action lives in app/actions — the Settings reset was the last
 * one beside its route, and #182 moved it here. `finds the server actions to
 * check` below pins two known files, so a scan that stopped matching cannot
 * make the rest of this file pass vacuously.
 */
const ACTION_DIRS = ["app/actions"];
const E2E_DIR = "e2e";

/** `export async function name(` / `export function name(` — no other form. */
const EXPORTED_FN = /^export\s+(?:async\s+)?function\s+(\w+)\s*[(<]/gm;
const ACTION_TAG = /@action\s+(\w+)/g;

function serverActionExports(): Map<string, string> {
  const byName = new Map<string, string>();
  const files = ACTION_DIRS.flatMap((dir) =>
    readdirSync(dir)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(dir, f)),
  );

  for (const file of files) {
    const source = readFileSync(file, "utf8");
    // Only "use server" modules: every export in one is a callable endpoint.
    if (!/^\s*["']use server["'];/m.test(source)) continue;
    for (const match of source.matchAll(EXPORTED_FN)) {
      byName.set(at(match, 1), file);
    }
  }
  return byName;
}

function claimedActions(): Map<string, string[]> {
  const byName = new Map<string, string[]>();
  for (const file of readdirSync(E2E_DIR).filter((f) =>
    f.endsWith(".spec.ts"),
  )) {
    const source = readFileSync(join(E2E_DIR, file), "utf8");
    for (const match of source.matchAll(ACTION_TAG)) {
      const specs = byName.get(at(match, 1)) ?? [];
      specs.push(file);
      byName.set(at(match, 1), specs);
    }
  }
  return byName;
}

describe("Server action e2e coverage", () => {
  const exports = serverActionExports();
  const claimed = claimedActions();

  it("finds the server actions to check", () => {
    // A regex that stopped matching would make every assertion below vacuous.
    expect(exports.size).toBeGreaterThan(30);
    expect(exports.get("syncAll")).toBe("app/actions/sync.ts");
    expect(exports.get("resetAllData")).toBe("app/actions/reset.ts");
  });

  it("has a spec claiming every server action", () => {
    const unclaimed = [...exports.keys()]
      .filter((name) => !claimed.has(name))
      .map((name) => `${name} (${exports.get(name)})`)
      .sort();
    expect(unclaimed).toEqual([]);
  });

  it("has no @action tag naming something that is not a server action", () => {
    const stale = [...claimed.entries()]
      .filter(([name]) => !exports.has(name))
      .map(([name, specs]) => `${name} (claimed by ${specs.join(", ")})`)
      .sort();
    expect(stale).toEqual([]);
  });
});
