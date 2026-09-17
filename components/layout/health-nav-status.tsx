"use client";

import { useEffect, useState } from "react";
import { chipStyles, type ChipHue } from "@/components/ui/badge";
import {
  healthBadgeLabel,
  healthSummaryText,
  isHealthSummary,
  type HealthOverallStatus,
  type HealthSummary,
} from "@/lib/health-summary";

export type HealthNavState =
  | { phase: "loading" }
  | { phase: "ready"; summary: HealthSummary }
  | { phase: "unavailable" };

const STATUS_HUE: Record<Exclude<HealthOverallStatus, "unknown">, ChipHue> = {
  pass: "settled",
  warn: "waiting",
  fail: "failed",
};

/**
 * Run one health request for the mounted dashboard shell. A target/profile
 * change starts a fresh request; server-pushed data changes are debounced so a
 * webhook burst gets one check rather than one emulator or PayPal probe per
 * delivery. There is deliberately no interval and no focus polling.
 */
export function useHealthNavStatus(contextKey: string): HealthNavState {
  const [state, setState] = useState<HealthNavState>({ phase: "loading" });

  useEffect(() => {
    let debounceId: number | undefined;
    let request: AbortController | undefined;

    const load = async (showLoading: boolean) => {
      request?.abort();
      request = new AbortController();
      if (showLoading) setState({ phase: "loading" });

      try {
        const response = await fetch("/api/studio/health", {
          cache: "no-store",
          signal: request.signal,
        });
        if (!response.ok) {
          setState({ phase: "unavailable" });
          return;
        }

        const body: unknown = await response.json();
        setState(
          isHealthSummary(body)
            ? { phase: "ready", summary: body }
            : { phase: "unavailable" },
        );
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") return;
        setState({ phase: "unavailable" });
      }
    };

    void load(true);

    const refreshAfterDataChange = () => {
      window.clearTimeout(debounceId);
      debounceId = window.setTimeout(() => void load(false), 300);
    };
    window.addEventListener("paypal:synced", refreshAfterDataChange);

    return () => {
      window.clearTimeout(debounceId);
      request?.abort();
      window.removeEventListener("paypal:synced", refreshAfterDataChange);
    };
  }, [contextKey]);

  return state;
}

/** Persistent status chip. Unlike feed counts, healthy zero-attention stays visible. */
export function HealthNavBadge({ state }: { state: HealthNavState }) {
  let label = "Checking";
  let title = "Checking Health status";
  let hue: ChipHue = "inert";

  if (state.phase === "unavailable") {
    label = "Unknown";
    title =
      "Health status unavailable. Open Health and reload the page to try again.";
  } else if (state.phase === "ready") {
    label = healthBadgeLabel(state.summary);
    title = healthSummaryText(state.summary);
    hue =
      state.summary.overallStatus === "unknown"
        ? "inert"
        : STATUS_HUE[state.summary.overallStatus];
  }

  return (
    <span
      className={`ml-auto rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${chipStyles[hue]}`}
      title={title}
    >
      <span aria-hidden>{label}</span>
      <span className="sr-only">. Health status: {title}</span>
    </span>
  );
}
