/**
 * The two path rules that decide WHICH file a measured line is charged to
 * (#223). Both are invisible in a coverage number and expensive to find: they
 * only show up as a per-file row in a 6-minute merged report.
 *
 * `app/dashboard/@modal/(...)approve/page.tsx` reached the source map as
 * `app/dashboard/%40modal/(...)approve/page.tsx`. That key passes
 * `isMeasuredSource`, so its real 3/3 coverage was reported — under a name no
 * file has. The merge's `all` walk keys off DISK paths, could not match it,
 * and injected the true path at 0% beside it: one file, counted twice, and
 * `app/**` charged five uncovered lines for a route the e2e suite drives.
 *
 * The MDX rule is the same failure from the other side: `isMeasuredSource`
 * documents that .mdx doc pages are prose, not logic, but Turbopack names the
 * compiled module of an MDX page that lands in a shared SSR chunk
 * `page.mdx.tsx` — and that name is not `.mdx`, so one of the eighteen docs
 * pages was measured and seventeen were not.
 */
import { describe, expect, it } from "vitest";
import {
  isMeasuredSource,
  normalizeTurbopackSourcePath,
} from "../../scripts/coverage-common.mjs";

describe("normalizeTurbopackSourcePath", () => {
  it("decodes the escapes App Router conventions put in a path segment", () => {
    // Charge the lines to the file that exists, or the merge counts it twice.
    expect(
      normalizeTurbopackSourcePath(
        "app/dashboard/%40modal/%28...%29approve/page.tsx",
      ),
    ).toBe("app/dashboard/@modal/(...)approve/page.tsx");
  });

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
    // A decoded `%2F` would fabricate a directory boundary, moving the file
    // into a scope (`lib/**`, `app/**`) it does not belong to.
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
  it("measures an intercepted route under its decoded path", () => {
    expect(isMeasuredSource("app/dashboard/@modal/(...)approve/page.tsx")).toBe(
      true,
    );
  });

  it("rejects an MDX doc page under either name Turbopack gives it", () => {
    expect(isMeasuredSource("app/docs/modes/page.mdx")).toBe(false);
    expect(isMeasuredSource("app/docs/features/page.mdx.tsx")).toBe(false);
  });

  it("still measures the .tsx pages either exclusion could swallow", () => {
    expect(isMeasuredSource("app/docs/layout.tsx")).toBe(true);
    expect(isMeasuredSource("app/page.tsx")).toBe(true);
  });
});
