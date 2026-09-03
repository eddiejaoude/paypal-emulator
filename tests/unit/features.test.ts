import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { FeatureMatrix } from "@/components/docs/feature-matrix";
import {
  FEATURE_AREAS,
  FEATURES,
  FEATURES_BY_AREA,
  LANDING_CARDS,
} from "@/lib/features";

/**
 * `lib/features.ts` exists to stop the landing page and the docs matrix from
 * drifting: the grid renders the highlighted subset, the matrix renders all of
 * it. These are the invariants that make that guarantee real — a hand-written
 * second list can satisfy none of them.
 *
 * The pages are statically prerendered, so `next build` executes these modules
 * and the running server never does; e2e coverage cannot reach them. That is
 * why the matrix is rendered here rather than only asserted through Playwright
 * (e2e/docs.spec.ts drives the real page).
 */

describe("the shared feature list", () => {
  it("partitions every feature into exactly one area", () => {
    const grouped = FEATURES_BY_AREA.flatMap((g) => g.features);
    expect(grouped).toHaveLength(FEATURES.length);
    expect(new Set(grouped)).toEqual(new Set(FEATURES));
    expect(FEATURES_BY_AREA.map((g) => g.area)).toEqual([...FEATURE_AREAS]);
    // An empty area would render a table head with no rows.
    for (const group of FEATURES_BY_AREA) {
      expect(group.features.length).toBeGreaterThan(0);
    }
  });

  it("keeps titles unique, so a matrix row identifies one feature", () => {
    const titles = FEATURES.map((f) => f.title);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it("points every feature at a route that exists", () => {
    for (const { title, href } of FEATURES) {
      expect(href, title).toMatch(/^\/(docs|dashboard)(\/|$)/);
      expect(routeExists(href), `${title} → ${href}`).toBe(true);
    }
  });

  it("derives the landing grid from the highlighted features", () => {
    const highlighted = FEATURES.filter((f) => f.landing !== undefined);
    expect(LANDING_CARDS).toHaveLength(highlighted.length);
    expect(highlighted.length).toBeGreaterThan(0);

    // Narrative order, not list order — that is what `landing.order` is for.
    const orders = highlighted.map((f) => f.landing!.order);
    expect(new Set(orders).size).toBe(orders.length);
    expect(LANDING_CARDS.map((c) => c.title)).toEqual(
      [...highlighted]
        .sort((a, b) => a.landing!.order - b.landing!.order)
        .map((f) => f.landing!.title),
    );

    // Every card's copy and target come from its feature, so a card can never
    // describe something the matrix has not got a row for.
    for (const card of LANDING_CARDS) {
      const source = highlighted.find((f) => f.landing!.title === card.title);
      expect(source, card.title).toBeDefined();
      expect(card.desc).toBe(source!.landing!.desc);
      expect(card.href).toBe(source!.landing!.href ?? source!.href);
      expect(routeExists(card.href), card.href).toBe(true);
    }
  });
});

describe("the rendered matrix", () => {
  const html = renderToStaticMarkup(createElement(FeatureMatrix));

  it("renders one row per feature, linked to its page", () => {
    for (const { title, summary, href } of FEATURES) {
      expect(html, title).toContain(`>${escapeHtml(title)}<`);
      expect(html, title).toContain(escapeHtml(summary));
      expect(html, title).toContain(`href="${href}"`);
    }
  });

  it("renders every area as a linkable section heading", () => {
    for (const area of FEATURE_AREAS) {
      expect(html, area).toContain(`>${escapeHtml(area)}<`);
    }
    // Nothing generates heading slugs in this MDX pipeline, so the ids the
    // component sets itself are the only way to link an area.
    expect(html).toContain('id="the-offline-emulator"');
    expect(html).toContain('id="environments-operations"');
  });
});

/** Does an in-app path resolve to a real App Router page? */
function routeExists(href: string): boolean {
  const dir = resolve(__dirname, "../../app", href.replace(/^\//, ""));
  return ["page.tsx", "page.mdx"].some((f) => existsSync(resolve(dir, f)));
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}
