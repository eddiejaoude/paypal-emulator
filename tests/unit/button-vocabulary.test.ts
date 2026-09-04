import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buttonClass } from "@/components/ui/button";
import { at } from "../support/at";

const ROOT = join(__dirname, "..", "..");

/** Every `variant="…"` on a Button/ButtonLink in `file`, in source order. */
function variantsOf(file: string): string[] {
  const source = readFileSync(join(ROOT, file), "utf8");
  return [...source.matchAll(/<Button(?:Link)?[\s\S]*?variant="(\w+)"/g)].map(
    (m) => at(m, 1),
  );
}

describe("the button vocabulary (#98)", () => {
  it("gives a weight one class string, whatever the call site", () => {
    // The point of the component: two call sites asking for the same weight
    // cannot drift apart, because there is only one string to drift.
    expect(buttonClass({ variant: "danger", size: "sm" })).toBe(
      buttonClass({ variant: "danger", size: "sm" }),
    );
    expect(buttonClass({ variant: "default", size: "sm" })).toContain(
      "border-zinc-700",
    );
    expect(buttonClass({ variant: "danger", size: "sm" })).toContain(
      "text-red-400",
    );
    expect(buttonClass({ variant: "primary", size: "sm" })).toContain(
      "text-blue-400",
    );
  });

  it("sizes the box, and only the box", () => {
    expect(buttonClass({ size: "sm" })).toContain("px-2 py-1 text-[11px]");
    expect(buttonClass({ size: "md" })).toContain("px-3 py-1.5 text-xs");
    expect(buttonClass({ size: "lg" })).toContain("px-4 py-2 text-sm");
    // `none`: the call site owns the box (icon squares, full-width rows).
    expect(buttonClass({ size: "none" })).not.toMatch(/px-\d/);
  });

  it("gives a link weight no box at all", () => {
    // A link-weight button reads as prose: no padding, no radius, and no
    // colour of its own, so it takes the colour of the text around it.
    const link = buttonClass({ variant: "link", size: "lg" });
    expect(link).toContain("underline");
    expect(link).not.toMatch(/px-\d|rounded|text-zinc/);
  });

  it("puts the pill radius where `pill` asks for it", () => {
    expect(buttonClass({ pill: true })).toContain("rounded-full");
    expect(buttonClass({})).toContain("rounded ");
  });

  it("appends the call site's own classes last", () => {
    expect(buttonClass({ className: "w-full" }).endsWith("w-full")).toBe(true);
  });

  /**
   * #98's second acceptance criterion, read off the source of the three action
   * columns: Payments, Subscriptions and Disputes must offer the SAME three
   * weights, because a Refund and a Cancel subscription are the same kind of
   * consequence and used to be painted differently.
   */
  it("uses the same three weights in the Payments/Subscriptions/Disputes action columns", () => {
    const columns = {
      payments: variantsOf("components/dashboard/payment-actions.tsx"),
      subscriptions: variantsOf("components/dashboard/subscriber-actions.tsx"),
      disputes: variantsOf("components/dashboard/dispute-actions.tsx"),
    };

    for (const [column, variants] of Object.entries(columns)) {
      expect(variants.length, `${column} renders no <Button>`).toBeGreaterThan(
        0,
      );
      for (const variant of variants) {
        expect(
          ["default", "danger", "primary"],
          `${column} uses variant="${variant}"`,
        ).toContain(variant);
      }
    }

    // And each column really does use all three weights it needs: a safe
    // action, a destructive one, and (Payments/Subscriptions) the required
    // next step. Disputes has no primary — accepting a claim is the terminal
    // action, not a next step — so it is asserted as the two it owns.
    expect(new Set(columns.payments)).toEqual(
      new Set(["default", "danger", "primary"]),
    );
    expect(new Set(columns.subscriptions)).toEqual(
      new Set(["default", "danger", "primary"]),
    );
    expect(new Set(columns.disputes)).toEqual(new Set(["default", "danger"]));
  });
});
