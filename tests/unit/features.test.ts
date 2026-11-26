import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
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
 * The matrix is also rendered here, beside e2e/docs.spec.ts driving the real
 * page. Since #870 the docs render per request, so e2e coverage reaches these
 * modules too; this render is not there for coverage. It checks what the spec
 * does not (each row's summary, each area's heading id) and needs no server.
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

  /**
   * The class of bug a per-row assertion cannot catch: a *missing* row. The
   * matrix calls itself the complete inventory, so a docs page that no feature
   * points at is a shipped capability with no row — which is how
   * `/docs/keyboard` and `/docs/command-palette` went unlisted. What is exempt
   * is what describes the set rather than a capability in it: the index, the
   * matrix itself, and the `/docs/examples/**` walkthroughs of the sample
   * applications under `examples/`, which are built ON PayPal Emulator's features and
   * add none.
   */
  it("references every docs page from at least one feature", () => {
    const referenced = new Set(FEATURES.map((f) => f.href));
    const routes = docsRoutes();
    // A broken walk would otherwise pass this test by finding nothing.
    expect(routes.length).toBeGreaterThan(10);
    for (const route of routes) {
      expect(referenced.has(route), `no feature points at ${route}`).toBe(true);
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

  /**
   * A card may retitle its feature for the homepage, but never with another
   * feature's name. The scripted scenarios card was titled "Journeys" while
   * linking /docs/scenarios, and "Recorded journeys" is a different feature
   * with its own page (#1019).
   *
   * One direction only: the card title inside another feature's title. An
   * equality check would not have caught "Journeys" against "Recorded
   * journeys", and the reverse direction would flag the legitimate
   * "Idempotency, disputes & more" card against the "Disputes" feature.
   */
  it("never titles a card with another feature's name", () => {
    for (const source of FEATURES) {
      if (source.landing === undefined) continue;
      const cardTitle = source.landing.title.toLowerCase();
      for (const other of FEATURES) {
        if (other === source) continue;
        expect(other.title.toLowerCase(), source.landing.title).not.toContain(
          cardTitle,
        );
      }
    }
  });

  /**
   * Each landing card is one `<Link>` named by its whole content, title and
   * description alike, so an arrow in either is read out as "right arrow"
   * inside a link name (#866). The copy-arrows gate reads JSX, and this copy
   * reaches the page through `{f.desc}`, where it cannot see it.
   */
  it("keeps arrow glyphs out of the landing cards, whose copy names a link", () => {
    for (const card of LANDING_CARDS) {
      expect(`${card.title} ${card.desc}`, card.title).not.toMatch(
        /[\u2190\u2192\u2197]/,
      );
    }
  });

  /**
   * The two surfaces that describe the grid — the homepage and the matrix
   * page — must COUNT the cards, never remember the number. "The landing page
   * shows nine cards" was written when there were nine and would have stayed
   * put through a tenth; `check:docs` reads links and routes, not numbers in
   * prose. So the guard is on the sources themselves: a written-out count
   * beside "card"/"cards" fails here, and the only way to satisfy it is
   * `LANDING_CARDS.length` (#178).
   */
  it("counts the landing cards instead of naming a number", () => {
    // Digits or the number words a sentence would spell out, immediately
    // before "card"/"cards" — the shape of every claim of this kind.
    const writtenCount =
      /\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:feature\s+)?cards?\b/i;
    for (const file of ["app/page.tsx", "app/docs/features/page.mdx"]) {
      const source = readFileSync(resolve(__dirname, "../..", file), "utf8");
      expect(writtenCount.exec(source)?.[0], file).toBeUndefined();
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

/**
 * Does an in-app path resolve to a real App Router page?
 *
 * The query is dropped first: three features point at a Settings tab
 * (`?tab=maintenance`), which is answered by the same page.tsx the bare path
 * is — the parameter only chooses which of its sections the reader lands on.
 * Directory lookup, so a query left on the end would be read as part of the
 * folder name and every such card reported as a dead link.
 */
function routeExists(href: string): boolean {
  const path = href.split("?")[0] ?? href;
  const dir = resolve(__dirname, "../../app", path.replace(/^\//, ""));
  return ["page.tsx", "page.mdx"].some((f) => existsSync(resolve(dir, f)));
}

/**
 * The docs pages a feature is expected to point at: every `app/docs/**` MDX
 * route bar the index, the matrix, the example walkthroughs and the guides —
 * the first two describe the set rather than a capability in it, an example
 * is an application built on the set, and a guide is a task walked through
 * the set (#1259), so a matrix row for either would claim a PayPal Emulator
 * capability that does not exist.
 */
function docsRouteExempt(route: string): boolean {
  return (
    route === "/docs" ||
    route === "/docs/features" ||
    route.startsWith("/docs/examples/") ||
    route.startsWith("/docs/guides/")
  );
}

function docsRoutes(): string[] {
  const root = resolve(__dirname, "../../app/docs");
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((entry) => entry === "page.mdx" || entry.endsWith(`${sep}page.mdx`))
    .map((entry) => {
      const dir = dirname(entry);
      return dir === "." ? "/docs" : `/docs/${dir.split(sep).join("/")}`;
    })
    .filter((route) => !docsRouteExempt(route));
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}
