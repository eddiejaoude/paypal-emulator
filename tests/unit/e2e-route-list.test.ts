/**
 * `appPageRoutes()` in e2e/support/routes.ts — the route list the
 * accessibility audit walks.
 *
 * The helper shells out to `scripts/check-docs.mjs` and keeps the lines that
 * look like routes. If that walk ever returns nothing — a moved script, a
 * renamed export, a child process that printed to stderr instead — the audit
 * in e2e/a11y.spec.ts would iterate an empty list and report a pass over
 * "every page route in the app". That is the same shape of bug as the `nav a`
 * derivation this helper replaced: a plausible list that silently omits the
 * page carrying the violation.
 *
 * `node:child_process` is the seam, so it is the one thing mocked: an empty
 * walk is not reproducible from the real repo, which is exactly why the guard
 * has to be in the helper rather than in a sibling test that happens to be
 * loud today.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appPageRoutes } from "../../e2e/support/routes";

const child = vi.hoisted(() => ({ execFileSync: vi.fn(() => "") }));
vi.mock("node:child_process", () => child);

beforeEach(() => {
  child.execFileSync.mockReset();
});

describe("appPageRoutes", () => {
  it("returns the printed routes, trimmed", () => {
    child.execFileSync.mockReturnValue(
      "/\n  /setup  \n/dashboard/settings\n\n",
    );

    expect(appPageRoutes()).toEqual(["/", "/setup", "/dashboard/settings"]);
  });

  it("throws rather than hand the audit an empty list", () => {
    child.execFileSync.mockReturnValue("");

    expect(() => appPageRoutes()).toThrow(/no page routes/i);
  });

  it("throws when the walk printed something that is not a route", () => {
    // A child that warned instead of listing. Filtering it out leaves the
    // same empty list, so it has to fail the same way.
    child.execFileSync.mockReturnValue("Warning: could not read app/\n");

    expect(() => appPageRoutes()).toThrow(/no page routes/i);
  });
});
