/**
 * `app/global-error.tsx` — the last-resort boundary for a throw in the ROOT
 * layout (#24). The shared alert and heading-focus contract for this boundary,
 * `app/error.tsx`, and `app/dashboard/error.tsx` lives here (#528), with their
 * digest line and recovery advice (#845). The segment
 * boundaries are also driven by e2e/error-boundary.spec.ts, but `global-error`
 * cannot be reached that way — Next prerenders it as `/_global-error` and only
 * swaps it in when the document shell itself fails, so the e2e suite never
 * runs a line of it.
 *
 * What is asserted here is what a developer staring at a crashed PayPal Emulator needs
 * and what Next's contract for the file requires (see
 * node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/error.md):
 * the failure is named, its digest is shown so it can be matched against the
 * server log, "Try again" calls `retry` (re-fetch and re-render) rather than
 * merely clearing the error, and the component brings its own <html>/<body>
 * because it REPLACES the root layout.
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import DashboardError from "@/app/dashboard/error";
import RootError from "@/app/error";
import GlobalError from "@/app/global-error";
import { ratio, type Rgb } from "../support/contrast";

/** The boundary's props, as Next passes them. */
function renderBoundary(error: Error & { digest?: string }) {
  const retry = vi.fn();
  const { container } = render(<GlobalError error={error} retry={retry} />);
  return { retry, container };
}

function crash(message: string, digest?: string): Error & { digest?: string } {
  return Object.assign(new Error(message), digest ? { digest } : {});
}

function focusControl(): HTMLButtonElement {
  const control = document.createElement("button");
  document.body.append(control);
  control.focus();
  return control;
}

describe.each([
  ["root", RootError, "PayPal Emulator hit an unexpected error"],
  ["dashboard", DashboardError, "PayPal Emulator could not load this page"],
])("%s error boundary", (_, Boundary, headingName) => {
  it("announces the failure in its one h1 and takes focus from an existing control", () => {
    const control = focusControl();
    render(<Boundary error={crash("Boundary failed")} reset={vi.fn()} />);

    const heading = screen.getByRole("heading", {
      level: 1,
      name: headingName,
    });
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("alert").contains(heading)).toBe(true);
    expect(document.activeElement).toBe(heading);
    expect(document.activeElement).not.toBe(control);
    control.remove();
  });

  it("shows the digest as the server log reference when Next replaced the message", () => {
    render(
      <Boundary
        error={crash(
          "An error occurred in the Server Components render.",
          "4021788210",
        )}
        reset={vi.fn()}
      />,
    );

    expect(
      screen.getByText(/Search the server log for this digest: 4021788210/),
    ).toBeTruthy();
  });

  it("prints no reference line when the error carries no digest", () => {
    render(<Boundary error={crash("Boundary failed")} reset={vi.fn()} />);

    expect(screen.queryByText(/digest/)).toBeNull();
    expect(screen.queryByText(/undefined/)).toBeNull();
  });

  it("offers Reset all data before the data directory", () => {
    render(<Boundary error={crash("Boundary failed")} reset={vi.fn()} />);

    // The narrow route, which keeps the credentials (app/actions/reset.ts),
    // and on the Settings tab that holds it.
    expect(
      screen
        .getByRole("link", { name: "Reset all data in Settings" })
        .getAttribute("href"),
    ).toBe("/dashboard/settings?tab=maintenance#danger-zone");
  });
});

/**
 * The advice every boundary ends with (#845). It used to read "Stop PayPal Emulator,
 * delete `.paypal-emulator/`, and restart", and that directory holds state.json, so
 * following it deleted every stored sandbox credential along with every
 * environment's database, without a word on screen saying so.
 */
describe.each([
  [
    "root",
    () =>
      render(<RootError error={crash("Boundary failed")} reset={vi.fn()} />),
  ],
  [
    "dashboard",
    () =>
      render(
        <DashboardError error={crash("Boundary failed")} reset={vi.fn()} />,
      ),
  ],
  [
    "global",
    () =>
      render(<GlobalError error={crash("Boundary failed")} retry={vi.fn()} />),
  ],
])("%s error boundary recovery advice", (_, renderIt) => {
  it("never says to delete the data directory, and warns what deleting data costs", () => {
    renderIt();
    const text = screen.getByRole("alert").textContent ?? "";

    expect(text).not.toMatch(/delete .*\.paypal-emulator\/?,/i);
    // Every boundary mentions deleting data, so every one has to say what
    // goes with the directory. Asserted as a pair so a boundary that stops
    // mentioning deletion stops needing the warning, not the other way round.
    expect(text).toMatch(/delet/i);
    expect(text).toMatch(
      /Deleting the whole data directory also deletes your stored sandbox credentials\./,
    );
  });
});

/**
 * The file-level step, where Settings cannot be relied on to open: the root
 * boundary also catches the dashboard layout's own database reads, and
 * Settings mounts that layout; global-error replaced the root layout itself.
 * It names the files, the sidecars that must go with them (a WAL left behind
 * still holds rows), and the directory they live in, `PAYPAL_EMULATOR_DATA_DIR`
 * included (lib/db.ts, envDbFile).
 */
describe.each([
  [
    "root",
    () =>
      render(<RootError error={crash("Boundary failed")} reset={vi.fn()} />),
  ],
  [
    "global",
    () =>
      render(<GlobalError error={crash("Boundary failed")} retry={vi.fn()} />),
  ],
])("%s error boundary file-level advice", (_, renderIt) => {
  it("names the environment's database files and their sidecars, never the directory", () => {
    renderIt();
    const text = screen.getByRole("alert").textContent ?? "";

    expect(text).toContain(
      "delete only the current environment's database files from PayPal Emulator's data directory (.paypal-emulator/ by default, or the directory PAYPAL_EMULATOR_DATA_DIR points at)",
    );
    expect(text).toContain("offline.db for the local emulator");
    expect(text).toContain("sandbox.<profile id>.db for a sandbox app");
    expect(text).toContain("together with the -wal and -shm files beside it.");
  });
});

it("root error boundary offers the file-level step only once Settings does not open", () => {
  render(<RootError error={crash("Boundary failed")} reset={vi.fn()} />);
  const text = screen.getByRole("alert").textContent ?? "";

  // Settings first, because Reset all data is the narrower fix; the file
  // step is for the case where the link lands back on this boundary.
  expect(text.indexOf("Reset all data in Settings")).toBeGreaterThan(-1);
  expect(text.indexOf("If Settings does not open either")).toBeGreaterThan(
    text.indexOf("Reset all data in Settings"),
  );
});

describe("GlobalError", () => {
  it("announces the failure and takes focus from an existing control", () => {
    const control = focusControl();
    renderBoundary(crash("Boundary failed"));

    const heading = screen.getByRole("heading", {
      level: 1,
      name: "PayPal Emulator could not render at all",
    });
    expect(screen.getByRole("alert").contains(heading)).toBe(true);
    expect(document.activeElement).toBe(heading);
    expect(document.activeElement).not.toBe(control);
    control.remove();
  });

  it("names the failure and shows the digest that matches the server log", () => {
    renderBoundary(crash("Cannot read events.db", "9f2c1b7de4"));

    expect(
      screen.getByRole("heading", {
        name: "PayPal Emulator could not render at all",
      }),
    ).toBeTruthy();
    // A boundary that swallows the message leaves the developer with nothing:
    // this document has no chrome, no logs on screen, and no way back.
    expect(screen.getByText(/Cannot read events\.db/)).toBeTruthy();
    // The digest is the only handle on a production crash, where Next replaces
    // a Server Component's message with an opaque one.
    expect(
      screen.getByText(/Search the server log for this digest: 9f2c1b7de4/),
    ).toBeTruthy();
  });

  it("prints no digest line when the error carries no digest", () => {
    renderBoundary(crash("Cannot read events.db"));

    // `{error.digest ? … : ""}` guards this; without the guard the surface
    // reads "digest: undefined", which sends the developer looking for a log
    // entry that does not exist.
    expect(screen.queryByText(/digest/)).toBeNull();
  });

  it("offers no Settings link, because Settings may be as broken as this page", () => {
    renderBoundary(crash("Root layout threw"));

    // This document replaced the root layout, so every page may fail the
    // same way; the file-level step above is its only route.
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("recovers through retry(), which re-renders the boundary's children", () => {
    const { retry } = renderBoundary(crash("Transient failure"));

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    // Next's `reset` only clears the error state; `retry` re-fetches and
    // re-renders. Wired to the wrong one, "Try again" shows the same crash.
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("brings its own document shell, because it replaces the root layout", () => {
    renderBoundary(crash("Root layout threw"));

    // Next's global-error contract: "Global error UI must define its own
    // <html> and <body> tags". Dropping them (they look redundant beside
    // app/layout.tsx) leaves the crash surface with no document at all.
    // React 19 treats <html>/<body> as document singletons, so the props land
    // on the real elements — which is exactly what makes them observable.
    expect(document.documentElement.lang).toBe("en");
    // The inline background is not decoration either: this document never
    // loads globals.css, so a Tailwind class would name a rule that is not
    // there and the surface would render as black-on-white default HTML.
    // (jsdom re-serializes the zinc-950 hex as rgb().)
    expect(document.body.style.background).toBe("rgb(9, 9, 11)");
    // The <title> is a React element, not a `metadata` export — a Client
    // Component cannot have one.
    expect(document.title).toBe("PayPal Emulator crashed");
  });

  it("paints every line of text at 4.5:1 or more against the card or page it sits on", () => {
    renderBoundary(crash("Root layout threw", "4021788210"));

    // This document never loads globals.css (see above), so its inline
    // styles are the whole of what paints it: the nearest ancestor that sets
    // `color` is the text's colour and the nearest that sets a background is
    // what it sits on. That makes the ratio measurable here, where axe's
    // color-contrast rule is not (jsdom has no layout, so axe reports it
    // incomplete), and the e2e suite cannot open this boundary at all.
    // Every line here is under 18px, so 4.5:1 is the floor for all of them.
    // The recovery advice was #71717a (zinc-500) until #845: 3.67:1 on this
    // card (#864).
    const inline = (
      el: Element,
      read: (style: CSSStyleDeclaration) => string,
    ): Rgb => {
      for (let at: Element | null = el; at; at = at.parentElement) {
        const value = at instanceof HTMLElement ? read(at.style) : "";
        const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(value);
        if (rgb) {
          return [
            Number(rgb[1]) / 255,
            Number(rgb[2]) / 255,
            Number(rgb[3]) / 255,
          ];
        }
      }
      throw new Error(`no inline colour above <${el.tagName.toLowerCase()}>`);
    };
    const measured = [...document.body.querySelectorAll("*")]
      .filter((el) =>
        [...el.childNodes].some(
          (node) =>
            node.nodeType === Node.TEXT_NODE && node.textContent?.trim(),
        ),
      )
      .map((el) => ({
        text: (el.textContent ?? "").trim().slice(0, 40),
        ratio: ratio(
          inline(el, (style) => style.color),
          inline(el, (style) => style.backgroundColor),
        ),
      }));

    // The heading, the explanation, the message, the button and the advice
    // with its <code> runs: a walk that found nothing would pass vacuously.
    expect(measured.length).toBeGreaterThanOrEqual(5);
    for (const line of measured) {
      expect(
        line.ratio,
        `"${line.text}" is ${line.ratio.toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});
