/**
 * `app/global-error.tsx` — the last-resort boundary for a throw in the ROOT
 * layout (#24). The shared alert and heading-focus contract for this boundary,
 * `app/error.tsx`, and `app/dashboard/error.tsx` lives here (#528). The segment
 * boundaries are also driven by e2e/error-boundary.spec.ts, but `global-error`
 * cannot be reached that way — Next prerenders it as `/_global-error` and only
 * swaps it in when the document shell itself fails, so the e2e suite never
 * runs a line of it.
 *
 * What is asserted here is what a developer staring at a crashed Studio needs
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
  ["root", RootError, "Studio hit an unexpected error"],
  ["dashboard", DashboardError, "Something went wrong loading this page"],
])("%s error boundary", (_, Boundary, headingName) => {
  it("announces the failure and takes focus from an existing control", () => {
    const control = focusControl();
    render(<Boundary error={crash("Boundary failed")} reset={vi.fn()} />);

    const heading = screen.getByRole("heading", { name: headingName });
    expect(screen.getByRole("alert").contains(heading)).toBe(true);
    expect(document.activeElement).toBe(heading);
    expect(document.activeElement).not.toBe(control);
    control.remove();
  });
});

describe("GlobalError", () => {
  it("announces the failure and takes focus from an existing control", () => {
    const control = focusControl();
    renderBoundary(crash("Boundary failed"));

    const heading = screen.getByRole("heading", {
      name: "Studio could not render at all",
    });
    expect(screen.getByRole("alert").contains(heading)).toBe(true);
    expect(document.activeElement).toBe(heading);
    expect(document.activeElement).not.toBe(control);
    control.remove();
  });

  it("names the failure and shows the digest that matches the server log", () => {
    renderBoundary(crash("Cannot read events.db", "9f2c1b7de4"));

    expect(
      screen.getByRole("heading", { name: "Studio could not render at all" }),
    ).toBeTruthy();
    // A boundary that swallows the message leaves the developer with nothing:
    // this document has no chrome, no logs on screen, and no way back.
    expect(screen.getByText(/Cannot read events\.db/)).toBeTruthy();
    // The digest is the only handle on a production crash, where Next replaces
    // a Server Component's message with an opaque one.
    expect(screen.getByText(/digest: 9f2c1b7de4/)).toBeTruthy();
  });

  it("prints no digest line when the error carries no digest", () => {
    renderBoundary(crash("Cannot read events.db"));

    // `{error.digest ? … : ""}` guards this; without the guard the surface
    // reads "digest: undefined", which sends the developer looking for a log
    // entry that does not exist.
    expect(screen.queryByText(/digest:/)).toBeNull();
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
    expect(document.title).toBe("Studio crashed");
  });
});
