/**
 * The contract e2e/support/navigation.ts rests on (#930, after #508):
 * every `loading.tsx` under app/dashboard roots itself with
 * `data-testid="dashboard-loading"`. `waitForSoftNavigation` and
 * `waitForDashboardSkeleton` wait for that id to leave the page, so a
 * loader without it makes the wait return at once on its route and the
 * next content assertion pays for the server render out of its 5s again.
 *
 * There is no dashboard-wide boundary any more (#1200): the routes that
 * keep one of their own are the ones walked here.
 *
 * Each file is rendered, not scanned as text, so the test proves the id
 * lands on the root element the e2e locator reads.
 */
import { readdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { ComponentType } from "react";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

const DASHBOARD = resolve(__dirname, "../../app/dashboard");

/** Every loading boundary under app/dashboard, as repo-relative paths. */
const LOADING_FILES = readdirSync(DASHBOARD, {
  recursive: true,
  encoding: "utf8",
})
  .filter(
    (entry) => entry === "loading.tsx" || entry.endsWith(`${sep}loading.tsx`),
  )
  .map((entry) => join("app/dashboard", entry.split(sep).join("/")))
  .sort();

describe("the dashboard loading boundaries", () => {
  it("finds the Accounts boundary, so the walk below is not empty", () => {
    expect(LOADING_FILES).toContain("app/dashboard/accounts/loading.tsx");
  });

  it.each(LOADING_FILES)(
    "%s roots itself with data-testid dashboard-loading",
    async (file) => {
      // Imported by path, not statically: the walk is the point, so a
      // boundary added later is covered without editing this file.
      const mod = (await import(resolve(__dirname, "../..", file))) as {
        default: ComponentType;
      };
      const Loading = mod.default;
      const { container, unmount } = render(<Loading />);
      expect(container.childElementCount).toBe(1);
      expect(container.firstElementChild?.getAttribute("data-testid")).toBe(
        "dashboard-loading",
      );
      unmount();
    },
  );
});
