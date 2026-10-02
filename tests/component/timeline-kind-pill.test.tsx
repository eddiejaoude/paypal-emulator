import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { TimelineKindPill } from "@/components/dashboard/timeline-kind-pill";
import type { CustomerTimelineEvent } from "@/lib/paypal";
import { colorLayer, over, ratio, srgb } from "../support/contrast";

/**
 * Every kind pill on a customer's timeline has to stay readable (#674). The
 * webhook pill shipped at 4.23:1 as axe measured it, and nothing noticed
 * because the axe audit of the customer page followed the first row, whose
 * timeline has no webhook.
 *
 * Each case RENDERS the pill and measures the classes it painted, so a
 * recolour fails here rather than passing against a copy of the table.
 */
const KINDS: CustomerTimelineEvent["kind"][] = [
  "payment",
  "subscription",
  "webhook",
];

/** The timeline card every pill sits on (app/dashboard/customers/[slug]). */
const CARD = "zinc-900";

const COLOUR = /^(?:border|bg|text)-[a-z]+-\d+(?:\/\d+)?$/;

/**
 * One colour layer of the pill. Only colour classes go to `colorLayer`, which
 * takes the first `text-*` it meets, and the pill leads with `text-[9px]`.
 */
function layer(classes: string, prefix: "bg" | "text") {
  const colours = classes.split(/\s+/).filter((cls) => COLOUR.test(cls));
  return colorLayer(colours.join(" "), prefix);
}

afterEach(cleanup);

describe("customer timeline kind pills (#674)", () => {
  it.each(KINDS)("the %s pill's label clears 4.5:1 over the card", (kind) => {
    const pill = render(<TimelineKindPill kind={kind} />).container
      .firstElementChild;
    if (!pill) throw new Error(`${kind}: nothing rendered`);
    expect(pill.textContent).toBe(kind);

    const fill = layer(pill.className, "bg");
    const bg = over(srgb(fill.shade), srgb(CARD), fill.alpha);
    const text = layer(pill.className, "text");
    const measured = ratio(over(srgb(text.shade), bg, text.alpha), bg);
    expect(
      measured,
      `${kind}: ${measured.toFixed(2)}:1`,
    ).toBeGreaterThanOrEqual(4.5);
  });
});
