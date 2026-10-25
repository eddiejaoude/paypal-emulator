"use client";

import { useEffect, useState } from "react";
import type { ExampleStoreHealth } from "@/lib/example-store";

/**
 * What the sidebar knows about the bundled example store. `unknown` until
 * the first answer, and again whenever PayPal Emulator's own endpoint gives none: the
 * rail says nothing rather than guess either way.
 */
export type ExampleStoreState = "unknown" | "running" | "stopped";

/** Once the store answers: as often as the header chip re-dials the forward target. */
export const EXAMPLE_STORE_POLL_MS = 30_000;

/**
 * Until it answers. Under `npm run demo` on a cold start the dashboard can
 * render while the store's first page is still compiling, so the first probe
 * times out; a 30s wait would leave "Not running" on screen long after the
 * store came up. Dialling a closed loopback port is refused at once, so the
 * shorter interval costs next to nothing.
 */
export const EXAMPLE_STORE_RECHECK_MS = 5_000;

function isExampleStoreHealth(value: unknown): value is ExampleStoreHealth {
  return (
    typeof value === "object" &&
    value !== null &&
    "reachable" in value &&
    typeof value.reachable === "boolean"
  );
}

/**
 * Ask GET /api/health/example-store on mount, then again after
 * EXAMPLE_STORE_RECHECK_MS while the store does not answer and after
 * EXAMPLE_STORE_POLL_MS once it does, so the "not running" line goes away by
 * itself soon after `npm run demo` has started the store. Called once, in
 * the Sidebar wrapper, so the rail and the drawer share one poll.
 */
export function useExampleStoreStatus(): ExampleStoreState {
  const [state, setState] = useState<ExampleStoreState>("unknown");

  useEffect(() => {
    let request: AbortController | undefined;
    let timer: number | undefined;

    const check = async () => {
      request = new AbortController();
      let next: ExampleStoreState = "unknown";
      try {
        const response = await fetch("/api/health/example-store", {
          cache: "no-store",
          signal: request.signal,
        });
        const body: unknown = response.ok ? await response.json() : null;
        if (isExampleStoreHealth(body)) {
          next = body.reachable ? "running" : "stopped";
        }
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") return;
      }
      setState(next);
      timer = window.setTimeout(
        () => void check(),
        next === "running" ? EXAMPLE_STORE_POLL_MS : EXAMPLE_STORE_RECHECK_MS,
      );
    };

    void check();
    return () => {
      window.clearTimeout(timer);
      request?.abort();
    };
  }, []);

  return state;
}
