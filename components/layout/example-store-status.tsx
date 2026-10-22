"use client";

import { useEffect, useState } from "react";
import type { ExampleStoreHealth } from "@/lib/example-store";

/**
 * What the sidebar knows about the bundled example store. `unknown` until
 * the first answer, and again whenever Studio's own endpoint gives none: the
 * rail says nothing rather than guess either way.
 */
export type ExampleStoreState = "unknown" | "running" | "stopped";

/** As often as the header chip re-dials the forward target. */
export const EXAMPLE_STORE_POLL_MS = 30_000;

function isExampleStoreHealth(value: unknown): value is ExampleStoreHealth {
  return (
    typeof value === "object" &&
    value !== null &&
    "reachable" in value &&
    typeof value.reachable === "boolean"
  );
}

/**
 * Ask GET /api/health/example-store on mount and every
 * EXAMPLE_STORE_POLL_MS after that, so the "not running" line goes away by
 * itself once `npm run demo` has started the store. Called once, in the
 * Sidebar wrapper, so the rail and the drawer share one poll.
 */
export function useExampleStoreStatus(): ExampleStoreState {
  const [state, setState] = useState<ExampleStoreState>("unknown");

  useEffect(() => {
    let request: AbortController | undefined;

    const check = async () => {
      request?.abort();
      request = new AbortController();
      try {
        const response = await fetch("/api/health/example-store", {
          cache: "no-store",
          signal: request.signal,
        });
        const body: unknown = response.ok ? await response.json() : null;
        setState(
          isExampleStoreHealth(body)
            ? body.reachable
              ? "running"
              : "stopped"
            : "unknown",
        );
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") return;
        setState("unknown");
      }
    };

    void check();
    const id = window.setInterval(() => void check(), EXAMPLE_STORE_POLL_MS);
    return () => {
      window.clearInterval(id);
      request?.abort();
    };
  }, []);

  return state;
}
