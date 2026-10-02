import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import {
  TimelineKindPill,
  timelineKindStyles,
} from "@/components/dashboard/timeline-kind-pill";
import type { CustomerTimelineEvent } from "@/lib/paypal";
import { colorLayer, over, ratio, srgb } from "../support/contrast";

/**
 * Every kind pill on a customer's timeline has to stay readable (#674). The
 * webhook pill shipped at 4.23:1 as axe measured it, and nothing noticed
 * because the axe audit of the customer page followed the first row, whose
 * timeline has no webhook.
 *
 * Each case RENDERS the pill and measures the classes it painted, so a
 * recolour fails here rather than passing against a copy of the table. The
 * kinds come from the table's own keys, which its `Record` type forces to
 * cover every kind, so a new kind is measured the moment it can render.
 */
const KINDS = Object.keys(
  timelineKindStyles,
) as CustomerTimelineEvent["kind"][];

/** The timeline card every pill sits on (app/dashboard/customers/[slug]). */
const CARD = "zinc-900";

afterEach(cleanup);

describe("customer timeline kind pills (#674)", () => {
  it.each(KINDS)("the %s pill's label clears 4.5:1 over the card", (kind) => {
    const pill = render(<TimelineKindPill kind={kind} />).container
      .firstElementChild;
    if (!pill) throw new Error(`${kind}: nothing rendered`);
    expect(pill.textContent).toBe(kind);

    const fill = colorLayer(pill.className, "bg");
    const bg = over(srgb(fill.shade), srgb(CARD), fill.alpha);
    const text = colorLayer(pill.className, "text");
    const measured = ratio(over(srgb(text.shade), bg, text.alpha), bg);
    expect(
      measured,
      `${kind}: ${measured.toFixed(2)}:1`,
    ).toBeGreaterThanOrEqual(4.5);
  });
});
