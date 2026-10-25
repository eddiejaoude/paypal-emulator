import { describe, expect, it } from "vitest";
import { render, cleanup } from "@testing-library/react";
import { hueStyles, chipStyles } from "@/components/ui/badge";
import { InvoiceStatusChip } from "@/components/dashboard/invoice-status-chip";
import {
  PayoutBatchStatusChip,
  PayoutItemStatusChip,
} from "@/components/dashboard/payout-status-chip";
import { HandlerCoverage } from "@/components/dashboard/handler-coverage";
import type { CoverageRow, CoverageStatus } from "@/lib/coverage";

/**
 * #188 replaced five hand-rolled status→colour maps with one hue table, on the
 * promise that no chip changed colour. This is what makes that promise
 * checkable: every literal below is the class string the chip carried on the
 * commit before the refactor (0ddc78b), read out of the file it lived in, and
 * each case RENDERS the real component and compares what it actually paints.
 *
 * Rendering is the point. The first version of this test listed the
 * status→hue mapping beside the component's own and compared hue outputs —
 * and passed with PAID mapped to `waiting`, DRAFT flattened onto `inert`, and
 * the coverage legend's opaque grey swapped for the translucent one. A copy of
 * a mapping agrees with a wrong mapping. Only the rendered className closes
 * the loop.
 *
 * It is a component test rather than a screenshot because none of these four
 * surfaces (invoices, payouts, the handler-coverage legend) is under a visual
 * baseline — nothing else in the suite can see these colours at all.
 */

/** Class order is not colour: Tailwind resolves from the stylesheet. */
function utilities(cls: string): string[] {
  return cls.split(/\s+/).filter(Boolean).sort();
}

/** The colour utilities of the one chip `ui` rendered. */
function paintOf(container: HTMLElement, selector = "span"): string[] {
  const el = container.querySelector(selector);
  if (!el) throw new Error(`nothing matched ${selector}`);
  return utilities(el.className).filter((c) =>
    /^(border|bg|text)-(green|amber|red|orange|violet|blue|zinc)-/.test(c),
  );
}

function expectPaint(
  rendered: HTMLElement,
  before: string,
  label: string,
  selector?: string,
) {
  expect(paintOf(rendered, selector), label).toEqual(
    utilities(before).filter((c) => /^(border|bg|text)-/.test(c)),
  );
}

describe("the five status→colour maps collapse to one (#188)", () => {
  /** components/dashboard/invoice-status-chip.tsx @ 0ddc78b */
  it("keeps every invoice chip's colour", () => {
    const before = {
      DRAFT: "border-zinc-700 bg-zinc-800/60 text-zinc-300",
      SENT: "border-amber-900/50 bg-amber-950/40 text-amber-400",
      PARTIALLY_PAID: "border-blue-900/50 bg-blue-950/40 text-blue-400",
      PAID: "border-green-900/50 bg-green-950/40 text-green-400",
      CANCELLED: "border-zinc-700 bg-zinc-800/60 text-zinc-400",
    } as const;
    for (const [status, cls] of Object.entries(before)) {
      const { container } = render(
        <InvoiceStatusChip status={status as keyof typeof before} />,
      );
      expectPaint(container, cls, status);
      cleanup();
    }
  });

  /** payout-status-chip.tsx @ 0ddc78b — BATCH_CHIP */
  it("keeps every payout batch chip's colour", () => {
    const before = {
      PENDING: "border-zinc-700 bg-zinc-800/60 text-zinc-300",
      PROCESSING: "border-amber-900/50 bg-amber-950/40 text-amber-400",
      SUCCESS: "border-green-900/50 bg-green-950/40 text-green-400",
      DENIED: "border-red-900/50 bg-red-950/40 text-red-400",
    } as const;
    for (const [status, cls] of Object.entries(before)) {
      const { container } = render(
        <PayoutBatchStatusChip status={status as keyof typeof before} />,
      );
      expectPaint(container, cls, status, "button");
      cleanup();
    }
  });

  /** payout-status-chip.tsx @ 0ddc78b — ITEM_CHIP */
  it("keeps every payout item chip's colour", () => {
    const before = {
      PENDING: "border-zinc-700 bg-zinc-800/60 text-zinc-300",
      SUCCESS: "border-green-900/50 bg-green-950/40 text-green-400",
      FAILED: "border-red-900/50 bg-red-950/40 text-red-400",
      // PayPal blocking a payout is the payout failing. The `blocked` hue is
      // PayPal Emulator's own refusal to forward a webhook — a different claim, and
      // orange; this chip has always been red.
      BLOCKED: "border-red-900/50 bg-red-950/40 text-red-400",
      UNCLAIMED: "border-amber-900/50 bg-amber-950/40 text-amber-400",
      RETURNED: "border-zinc-700 bg-zinc-800/60 text-zinc-400",
    } as const;
    for (const [status, cls] of Object.entries(before)) {
      const { container } = render(
        <PayoutItemStatusChip status={status as keyof typeof before} />,
      );
      expectPaint(container, cls, status, "button");
      cleanup();
    }
  });

  /** handler-coverage.tsx @ 0ddc78b — STATUS_CHIP */
  it("keeps every handler-coverage verdict's colour", () => {
    const before: Record<CoverageStatus, string> = {
      covered: "border-green-900/50 bg-green-950/40 text-green-400",
      failing: "border-red-900/50 bg-red-950/40 text-red-400",
      unforwarded: "border-amber-900/50 bg-amber-950/40 text-amber-400",
      blocked: "border-orange-900/50 bg-orange-950/40 text-orange-400",
      // The one verdict on the badge surface: OPAQUE zinc-800 where the other
      // four are translucent, which over this panel's zinc-900 is a visibly
      // lighter grey.
      never: "border-zinc-700 bg-zinc-800 text-zinc-400",
    };
    const row = (status: CoverageStatus): CoverageRow => ({
      type: `EVENT.${status.toUpperCase()}`,
      description: "d",
      critical: false,
      status,
      seen: 1,
      accepted: 1,
      attempted: 1,
      blocked: 0,
      lastAcceptedAt: null,
      simulatable: true,
      hint: null,
    });
    const statuses = Object.keys(before) as CoverageStatus[];
    const { container } = render(
      <HandlerCoverage
        hasForwardTarget
        report={{
          rows: statuses.map(row),
          coveredCount: 1,
          trackedCount: statuses.length,
          untracked: [],
        }}
      />,
    );
    // `data-status`, not document order: a simulatable row renders its chip
    // as a <Link> and the rest as a <span>, so a positional selector reads
    // the wrong element the moment the fixture changes.
    for (const status of statuses) {
      const chip = container.querySelector(
        `[data-testid="coverage-chip"][data-status="${status}"]`,
      );
      expect(chip, `no chip rendered for ${status}`).not.toBeNull();
      expect(
        utilities(chip!.className).filter((c) =>
          /^(border|bg|text)-(green|amber|red|orange|zinc)-/.test(c),
        ),
        status,
      ).toEqual(
        utilities(before[status]).filter((c) => /^(border|bg|text)-/.test(c)),
      );
    }
    // …and the legend beside them, which paints from the same table.
    const swatches = container.querySelectorAll("li > span[aria-hidden]");
    expect(swatches.length, "one legend swatch per verdict present").toBe(
      statuses.length,
    );
  });

  it("keeps the two greys apart, which is why `queued` exists", () => {
    // Flattening DRAFT/PENDING onto `inert` is the tempting simplification;
    // it would darken the label of every not-started-yet chip by one step.
    expect(chipStyles["queued"]).not.toBe(chipStyles["inert"]);
    expect(chipStyles["queued"]).toContain("text-zinc-300");
    expect(chipStyles["inert"]).toContain("text-zinc-400");
  });

  it("says the same thing on both surfaces for every hue", () => {
    // A hue whose chip went green while its badge stayed red would be two
    // vocabularies again, wearing one name.
    const family = (cls: string) =>
      cls.match(/text-([a-z]+)-\d+/)?.[1] ?? "none";
    for (const hue of Object.keys(hueStyles) as (keyof typeof hueStyles)[]) {
      expect(family(chipStyles[hue]), hue).toBe(family(hueStyles[hue].badge));
    }
  });
});
