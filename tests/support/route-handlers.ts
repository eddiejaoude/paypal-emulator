import { readdirSync } from "node:fs";
import { join } from "node:path";

const API_DIR = join("app", "api");

/**
 * Every route handler under app/api, as the URL path it answers on mapped to
 * its file: the directory path with `app` and the `route.ts` filename
 * dropped, so `app/api/mock/[...path]/route.ts` reads `/api/mock/[...path]`.
 *
 * Read from the tree rather than listed, so a route added tomorrow is in the
 * map without anyone editing a test. Shared by the two guards that must see
 * the same set: tests/unit/route-coverage.test.ts (a spec claims every route)
 * and tests/unit/route-handler-local-gate.test.ts (every route refuses a
 * tunnelled request, #858).
 */
export function routeHandlers(): Map<string, string> {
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
