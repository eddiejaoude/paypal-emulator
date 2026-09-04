/**
 * `useHydrated` — the swap that lets a client component render a value the
 * server cannot possibly agree with (#24).
 *
 * The sidebar's activity feed is the case: "3m ago" is `Date.now()` minus a
 * timestamp, so the server and the browser produce different text whenever a
 * minute ticks between the server render and hydration, and React has to
 * repair the DOM it was handed. Only a real hydration can show that, which is
 * why this lives in the component project: `renderToString` for the server's
 * HTML, `hydrateRoot` over it, and `onRecoverableError` as the witness.
 *
 * The last test is the control — the same row WITHOUT the hook, which is what
 * the sidebar used to be. It has to report the mismatch, or nothing above is
 * evidence of anything.
 */
import { describe, expect, it } from "vitest";
import { act, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { useHydrated } from "@/lib/use-hydrated";

// React's own "this is a test" switch. @testing-library sets it inside
// `render()`; this file drives `hydrateRoot` directly, and without it React
// warns that `act` is unsupported here.
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ISO = "2026-03-17T14:23:45.000Z";

/** "3m ago", the feed's label — a read of the clock, wherever it runs. */
const relative = (iso: string) =>
  `${Math.floor((Date.now() - new Date(iso).getTime()) / 60_000)}m ago`;

/** The feed row, reduced to the part under test. */
function Stamp({ iso }: { iso: string }) {
  const hydrated = useHydrated();
  return (
    <time dateTime={iso}>{hydrated ? relative(iso) : iso.slice(11, 16)}</time>
  );
}

/** The same row as it was BEFORE the fix: the clock read, unconditionally. */
function ClockStamp({ iso }: { iso: string }) {
  return <time dateTime={iso}>{relative(iso)}</time>;
}

/**
 * Hydrate `tree` over `html`, and report what the DOM ended up saying plus
 * every recoverable error React raised on the way — a hydration mismatch is
 * exactly one of those.
 */
async function hydrateOver(
  html: string,
  tree: ReactElement,
): Promise<{ text: string; errors: string[] }> {
  const container = document.createElement("div");
  container.innerHTML = html;
  document.body.appendChild(container);

  const errors: string[] = [];
  await act(async () => {
    hydrateRoot(container, tree, {
      onRecoverableError: (error) => errors.push(String(error)),
    });
  });
  const text = container.textContent ?? "";
  container.remove();
  return { text, errors };
}

describe("useHydrated", () => {
  it("keeps the clock out of the server's markup", () => {
    // What the server sends is the instant itself, which is the same
    // characters however long the render took and whenever it ran.
    const html = renderToString(<Stamp iso={ISO} />);
    expect(html).toContain("14:23");
    expect(html).not.toMatch(/ago/);
  });

  it("hydrates that markup without a mismatch, then swaps to relative", async () => {
    const { text, errors } = await hydrateOver(
      renderToString(<Stamp iso={ISO} />),
      <Stamp iso={ISO} />,
    );

    expect(errors).toEqual([]);
    // …and the reader still ends up with the relative time.
    expect(text).toMatch(/\d+m ago/);
  });

  it("reports the mismatch it exists to prevent", async () => {
    // The control: the pre-fix row, hydrated over markup whose minute has
    // since ticked over. React repairs the text and says so.
    const aMinuteAgo = renderToString(<ClockStamp iso={ISO} />).replace(
      /(\d+)m ago/,
      (_match, mins: string) => `${Number(mins) - 1}m ago`,
    );

    const { errors } = await hydrateOver(aMinuteAgo, <ClockStamp iso={ISO} />);

    expect(errors.join(" ")).toMatch(/hydrat/i);
  });
});
