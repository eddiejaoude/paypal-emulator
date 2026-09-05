/**
 * The path rules that decide WHICH file a measured line is charged to (#223).
 * They are invisible in a coverage percentage and expensive to find: a wrong
 * key only shows up as a per-file row in a 6-minute merged report.
 *
 * `app/dashboard/@modal/(...)approve/page.tsx` reached the source map as
 * `app/dashboard/%40modal/(...)approve/page.tsx`. That key passes
 * `isMeasuredSource`, so its real 3/3 coverage was reported — under a name no
 * file has. The merge's `all` walk keys off DISK paths, could not match it,
 * and injected the true path at 0% beside it: one file, counted twice, and
 * `app/**` charged five uncovered lines for a route the e2e suite drives.
 *
 * Turbopack encodes App Router segment syntax generally — parallel routes
 * (`@slot`), intercepting routes (`(.)`, `(..)`, `(...)`), route groups
 * `(name)`, dynamic segments `[id]`, `[...path]`, `[[...slug]]` — and monocart
 * runs the path through `decodeURI()` before the `sourcePath` hook, which
 * decodes `%5B %5D %28 %29` but leaves the RFC 2396 reserved set
 * (`; / ? : @ & = + $ , #`) alone. `@` is the only one of those App Router
 * uses, so `@modal` was the sole casualty — a property of `decodeURI`, not of
 * the maps, which carry `%5B...path%5D` too. Hence a decode over escapes
 * rather than a rule about `@`: the reserved set is the trap, and the next
 * convention to land in it must not need this bug found again.
 *
 * The MDX rule is the same failure from the other side: `isMeasuredSource`
 * documents that .mdx doc pages are prose, not logic, but Turbopack names the
 * compiled module of an MDX page in a shared SSR chunk `page.mdx.tsx`, which
 * is not `.mdx` — so one of eighteen docs pages was measured and seventeen
 * were not.
 *
 * And the guard that would have caught all of it on day one: a measured key
 * must name a file that exists.
 */
import { describe, expect, it } from "vitest";
import {
  isMeasuredSource,
  normalizeTurbopackSourcePath,
  parseLcov,
  unresolvedSources,
} from "../../scripts/coverage-common.mjs";

/** The App Router path shapes Turbopack percent-encodes, one per convention. */
const APP_ROUTER_PATHS = [
  "app/dashboard/@modal/(...)approve/page.tsx",
  "app/dashboard/@feed/default.tsx",
  "app/(marketing)/pricing/page.tsx",
  "app/photos/(.)view/[id]/page.tsx",
  "app/feed/(..)profile/page.tsx",
  "app/api/mock/[...path]/route.ts",
  "app/docs/[[...slug]]/page.tsx",
];

/**
 * What Turbopack does to those paths: percent-encode the segment syntax. The
 * fix has to hold for all of it, not just the escapes `decodeURI` leaves.
 */
const encode = (path: string) =>
  path.replace(
    /[@()[\]]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

describe("normalizeTurbopackSourcePath", () => {
  it.each(APP_ROUTER_PATHS)(
    "resolves the encoded and decoded forms of %s to one key",
    (path) => {
      // Two keys for one file is the bug: the phantom carries the coverage and
      // the real path gets injected at 0% beside it.
      expect(normalizeTurbopackSourcePath(encode(path))).toBe(path);
      expect(normalizeTurbopackSourcePath(path)).toBe(path);
    },
  );

  it("still strips the client chunks' [project]/ prefix (#93)", () => {
    // The browser half's whole contribution used to be dropped on this.
    expect(
      normalizeTurbopackSourcePath("[project]/components/ui/route-modal.tsx"),
    ).toBe("components/ui/route-modal.tsx");
  });

  it("strips the prefix and decodes in one pass", () => {
    expect(normalizeTurbopackSourcePath("[project]/app/%40feed/page.tsx")).toBe(
      "app/@feed/page.tsx",
    );
  });

  it("never invents a path segment out of an escape", () => {
    // A decoded `%2F` would fabricate a directory boundary, which can move a
    // file into a scope (`lib/**`, `app/**`) it does not belong to.
    expect(normalizeTurbopackSourcePath("app/a%2Fb/page.tsx")).toBe(
      "app/a%2Fb/page.tsx",
    );
    expect(normalizeTurbopackSourcePath("app/a%20b/page.tsx")).toBe(
      "app/a%20b/page.tsx",
    );
  });

  it("survives a path that is not valid percent-encoding", () => {
    // `decodeURIComponent` throws on a lone `%`, which would abort the whole
    // report rather than mis-name one file.
    expect(normalizeTurbopackSourcePath("app/100%/page.tsx")).toBe(
      "app/100%/page.tsx",
    );
  });
});

describe("isMeasuredSource", () => {
  it.each(APP_ROUTER_PATHS)("measures %s under its decoded path", (path) => {
    expect(isMeasuredSource(path)).toBe(true);
  });

  it("rejects an MDX doc page under either name Turbopack gives it", () => {
    // app/docs/features/page.mdx is the real file; the `.tsx` name is the
    // compiled module of that same prose.
    expect(isMeasuredSource("app/docs/modes/page.mdx")).toBe(false);
    expect(isMeasuredSource("app/docs/features/page.mdx.tsx")).toBe(false);
  });

  it("measures a .tsx file that merely looks like a compiled MDX module", () => {
    // The rule keys off the `.mdx` beside it, so code named `x.mdx.tsx` — with
    // no prose behind it — is never excluded by the widened pattern.
    expect(isMeasuredSource("components/docs/render.mdx.tsx")).toBe(true);
  });

  it("still measures the .tsx pages either exclusion could swallow", () => {
    expect(isMeasuredSource("app/docs/layout.tsx")).toBe(true);
    expect(isMeasuredSource("app/page.tsx")).toBe(true);
  });
});

describe("unresolvedSources", () => {
  const report = (...paths: string[]) =>
    parseLcov(
      paths.map((p) => `SF:${p}\nDA:1,1\nend_of_record`).join("\n") + "\n",
    );

  it("names the keys that resolve to no file", () => {
    const files = report(
      "app/dashboard/%40modal/(...)approve/page.tsx",
      "app/docs/features/page.mdx.tsx",
      "app/page.tsx",
    );

    expect(unresolvedSources(files, (p) => p === "app/page.tsx")).toEqual([
      "app/dashboard/%40modal/(...)approve/page.tsx",
      "app/docs/features/page.mdx.tsx",
    ]);
  });

  it("is silent when every key names a file", () => {
    expect(unresolvedSources(report("app/page.tsx"), () => true)).toEqual([]);
  });

  it("resolves against the real tree by default", () => {
    // The gate calls it with one argument, so the default `fs.existsSync` seam
    // is the one that has to work: a phantom key must be caught without a
    // caller remembering to pass anything.
    expect(
      unresolvedSources(report("app/page.tsx", "app/never-existed.tsx")),
    ).toEqual(["app/never-existed.tsx"]);
  });
});
