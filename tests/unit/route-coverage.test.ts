import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { at } from "../support/at";

/**
 * Every route handler must be driven by at least one spec that says so.
 *
 * `tests/unit/action-coverage.test.ts` makes this guarantee for Server
 * Actions; a route handler is the same kind of thing — an unauthenticated
 * public entry point anything on the machine can POST to — and it went
 * unmade for them until `POST /api/studio/activity/seen` shipped with no
 * Origin gate and no test naming it (#174). Line coverage does not catch it:
 * a route file gets imported (and counted) by the page that fetches it,
 * whether or not anything asserts what it answers.
 *
 * The claim is made by the spec, not inferred: a spec names the routes it
 * drives in an `@route <url path>` comment — `/api/studio/activity/seen`,
 * dynamic segments spelled as the directory does (`/api/mock/[...path]`) —
 * and this test only enforces that the two sets match. It cannot verify that
 * a spec really drives what it claims; that is what review is for. What it
 * does guarantee is that a NEW route handler fails the unit suite until some
 * spec takes responsibility for it, and that a moved or deleted route leaves
 * no stale claim behind.
 */

const API_DIR = join("app", "api");
const SPEC_DIRS = [
  { dir: "e2e", suffix: ".spec.ts" },
  { dir: join("tests", "unit"), suffix: ".test.ts" },
];

/**
 * This file, which is excluded from the scan: the tag syntax it documents
 * would otherwise register as a claim on a route named `<url`.
 */
const SELF = "route-coverage.test.ts";

/** `@route /api/studio/activity/seen` — the whole path, up to whitespace. */
const ROUTE_TAG = /@route\s+(\S+)/g;

/**
 * Every route handler under app/api, as the URL path it answers on: the
 * directory path with `app` and the `route.ts` filename dropped, so
 * `app/api/mock/[...path]/route.ts` reads `/api/mock/[...path]`.
 */
function routeHandlers(): Map<string, string> {
  const byPath = new Map<string, string>();

  // The URL is built from the segments as they are walked rather than sliced
  // off the file path afterwards: a route handler's URL is exactly its
  // directory chain under app/, dynamic segments included.
  const walk = (dir: string, url: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), `${url}/${entry.name}`);
      } else if (entry.name === "route.ts") {
        byPath.set(url, join(dir, entry.name));
      }
    }
  };
  walk(API_DIR, "/api");

  return byPath;
}

function claimedRoutes(): Map<string, string[]> {
  const byPath = new Map<string, string[]>();
  for (const { dir, suffix } of SPEC_DIRS) {
    const files = readdirSync(dir).filter(
      (file) => file.endsWith(suffix) && file !== SELF,
    );
    for (const file of files) {
      const source = readFileSync(join(dir, file), "utf8");
      for (const match of source.matchAll(ROUTE_TAG)) {
        const specs = byPath.get(at(match, 1)) ?? [];
        specs.push(join(dir, file));
        byPath.set(at(match, 1), specs);
      }
    }
  }
  return byPath;
}

describe("Route handler test coverage", () => {
  const handlers = routeHandlers();
  const claimed = claimedRoutes();

  it("finds the route handlers to check", () => {
    // A walk that stopped finding files would make every assertion below
    // vacuous, and the two shapes that matter are a plain segment and a
    // dynamic one.
    expect(handlers.size).toBeGreaterThan(8);
    expect(handlers.get("/api/studio/activity/seen")).toBe(
      join("app", "api", "studio", "activity", "seen", "route.ts"),
    );
    expect(handlers.get("/api/mock/[...path]")).toBe(
      join("app", "api", "mock", "[...path]", "route.ts"),
    );
  });

  it("has a spec claiming every route handler", () => {
    const unclaimed = [...handlers.keys()]
      .filter((path) => !claimed.has(path))
      .map((path) => `${path} (${handlers.get(path)})`)
      .sort();
    expect(unclaimed).toEqual([]);
  });

  it("has no @route tag naming something that is not a route handler", () => {
    const stale = [...claimed.entries()]
      .filter(([path]) => !handlers.has(path))
      .map(([path, specs]) => `${path} (claimed by ${specs.join(", ")})`)
      .sort();
    expect(stale).toEqual([]);
  });
});
