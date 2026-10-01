import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import {
  EnvironmentChip,
  type Environment,
} from "@/components/ui/environment-chip";
import { hueStyles } from "@/components/ui/badge";
import { TargetChip } from "@/components/dashboard/test-lab/response-console";
import { TargetIndicator } from "@/components/dashboard/target-indicator";
import type { TestLabTarget } from "@/lib/test-lab";
import { colorLayer, over, ratio, srgb, type Rgb } from "../support/contrast";

/**
 * Where a call went has one colour per place on every surface that says so
 * (#270). Before, the Requests view painted the sandbox green and the Test
 * Lab painted it amber, and nothing could notice because each kept its own
 * table.
 *
 * Every case RENDERS the real component and reads the classes it painted.
 * #268 learned why: its first guard compared a mapping against the
 * component's own table and passed, exit 0, with three wrong mappings. A copy
 * of a table agrees with a wrong table. So the families below are written out
 * here rather than read from components/ui/environment-chip.tsx, and a chip
 * mapped to the wrong hue fails against them.
 */
const FAMILY: Record<Environment, string> = {
  emulator: "violet",
  sandbox: "green",
  live: "fuchsia",
  cassette: "teal",
};

const ENVIRONMENTS = Object.keys(FAMILY) as Environment[];
const TEST_LAB_TARGETS: TestLabTarget[] = ["emulator", "sandbox"];

/** The panels a chip or card is drawn over: the page and the cards on it. */
const BACKDROPS = ["zinc-950", "zinc-900"] as const;

const COLOUR = /^(?:border|bg|text)-([a-z]+)-\d+(?:\/\d+)?$/;

/** Every colour family any element in `root` paints its border, fill or text. */
function families(root: Element): Set<string> {
  const found = new Set<string>();
  for (const el of [root, ...root.querySelectorAll("*")]) {
    for (const cls of el.classList) {
      const family = COLOUR.exec(cls)?.[1];
      if (family) found.add(family);
    }
  }
  return found;
}

function only(container: HTMLElement): Element {
  const el = container.firstElementChild;
  if (!el) throw new Error("nothing rendered");
  return el;
}

/**
 * One `<prefix>-<family>-<step>` colour layer of a class string. Only colour
 * classes go to `colorLayer`, which takes the first `text-*` it meets: these
 * chips lead with `text-[10px]` and the card with `text-sm`, both sizes.
 */
function layer(classes: string, prefix: "border" | "bg" | "text") {
  const colours = classes.split(/\s+/).filter((cls) => COLOUR.test(cls));
  return colorLayer(colours.join(" "), prefix);
}

/** `bg-*` composited over `backdrop`, the way the browser paints it. */
function fill(classes: string, backdrop: Rgb): Rgb {
  const { shade, alpha } = layer(classes, "bg");
  return over(srgb(shade), backdrop, alpha);
}

/** `text-*` composited over `bg`, honouring a slash opacity on the text. */
function ink(classes: string, bg: Rgb): Rgb {
  const { shade, alpha } = layer(classes, "text");
  return over(srgb(shade), bg, alpha);
}

afterEach(cleanup);

describe("environment hues (#270)", () => {
  it("paints each environment's chip in its own family, border, fill and text", () => {
    for (const env of ENVIRONMENTS) {
      const chip = only(
        render(<EnvironmentChip target={env}>{env}</EnvironmentChip>).container,
      );
      // All three layers, so a chip that dropped its border or fill is not
      // passed on the strength of its text alone.
      for (const prefix of ["border", "bg", "text"] as const) {
        expect(layer(chip.className, prefix).shade, `${env} ${prefix}`).toMatch(
          new RegExp(`^${FAMILY[env]}-\\d+$`),
        );
      }
      cleanup();
    }
  });

  it("names each Test Lab target in the colour the Requests view gives it", () => {
    for (const target of TEST_LAB_TARGETS) {
      const chip = only(render(<TargetChip target={target} />).container);
      expect([...families(chip)], `console chip, ${target}`).toEqual([
        FAMILY[target],
      ]);
      cleanup();

      const card = only(
        render(
          <TargetIndicator
            target={target}
            mockUrl="http://127.0.0.1:3000/api/mock"
            testId="target"
          />,
        ).container,
      );
      expect([...families(card)], `target card, ${target}`).toEqual([
        FAMILY[target],
      ]);
      cleanup();
    }
  });

  it("keeps the emulator's paint for a target outside the table", () => {
    const emulator = only(
      render(<EnvironmentChip target="emulator">x</EnvironmentChip>).container,
    ).className;
    cleanup();
    // "toString" and "__proto__" are on every object's prototype: a lookup
    // that does not check its own keys hands back a function or an object
    // and paints nothing.
    for (const target of ["", "production", "toString", "__proto__"]) {
      const chip = only(
        render(<EnvironmentChip target={target}>x</EnvironmentChip>).container,
      );
      expect(chip.className, JSON.stringify(target)).toBe(emulator);
      cleanup();
    }
  });

  it("never paints live in an outcome hue, so real money reads as neither success nor failure", () => {
    // Only live is held off the outcome hues. The emulator and the sandbox
    // paint exactly chipStyles.unknown and chipStyles.settled
    // (components/ui/badge.tsx), inherited on purpose: violet means offline
    // everywhere (CONTRIBUTING.md), and green is the sandbox in the sidebar,
    // the connect wizard and the docs. Widening this loop to every
    // environment fails on those two by design.
    const outcomes = new Set<string>();
    for (const { badge } of Object.values(hueStyles)) {
      const family = /\btext-([a-z]+)-/.exec(badge)?.[1];
      if (family) outcomes.add(family);
    }
    expect(outcomes.size).toBe(Object.keys(hueStyles).length);
    const live = only(
      render(<EnvironmentChip target="live">live</EnvironmentChip>).container,
    );
    for (const family of families(live)) {
      expect(outcomes.has(family), family).toBe(false);
    }
  });

  it("keeps blue off the environment chips, as badge-contrast.test.ts keeps it off the badges", () => {
    // The method chip beside every one of these is blue for POST
    // (components/dashboard/request-styles.ts), so a blue environment would
    // read as part of the method rather than as where the call went.
    for (const env of ENVIRONMENTS) {
      const chip = only(
        render(<EnvironmentChip target={env}>{env}</EnvironmentChip>).container,
      );
      expect(chip.className, env).not.toMatch(/\b(sky|indigo|blue|cyan)-/);
      cleanup();
    }
  });

  it("every chip's label clears 4.5:1 over the panels it sits on", () => {
    for (const env of ENVIRONMENTS) {
      const { className } = only(
        render(<EnvironmentChip target={env}>{env}</EnvironmentChip>).container,
      );
      cleanup();
      for (const backdrop of BACKDROPS) {
        const bg = fill(className, srgb(backdrop));
        const measured = ratio(ink(className, bg), bg);
        expect(
          measured,
          `${env} over ${backdrop}: ${measured.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("the target card's title and detail clear 4.5:1 over the page", () => {
    for (const target of TEST_LAB_TARGETS) {
      const { container } = render(
        <TargetIndicator
          target={target}
          mockUrl="http://127.0.0.1:3000/api/mock"
          testId="target"
        />,
      );
      const box = only(container).className;
      const [title, detail] = [...container.querySelectorAll("p")];
      if (!title || !detail) throw new Error(`${target}: no title and detail`);
      cleanup();
      const bg = fill(box, srgb("zinc-950"));
      for (const [name, p] of [
        ["title", title],
        ["detail", detail],
      ] as const) {
        const measured = ratio(ink(p.className, bg), bg);
        expect(
          measured,
          `${target} ${name}: ${measured.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
