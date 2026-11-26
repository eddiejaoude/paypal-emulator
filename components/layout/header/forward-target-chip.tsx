"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  PAYPAL_EMULATOR_TRANSFER_EVENT,
  type PayPalEmulatorTransferEvent,
} from "@/lib/paypal-emulator-stream";
import type { ForwardTargetHealth } from "@/lib/forward-target";
import { ARRIVAL_FEEDBACK_MS } from "@/lib/motion";
import { FORWARD_TARGET_HREF, FORWARD_TARGET_LOCATION } from "@/lib/mode-copy";
import { useHeaderStatusAttention } from "@/components/layout/header/status-group";

// ─── App indicator ────────────────────────────────────────────────────────────

/**
 * Shows whether a webhook forward target is configured (in Settings, or by
 * PAYPAL_EMULATOR_FORWARD_URL) and the target dev server is reachable.
 *
 * States:
 *   • not configured → grey chip → links to settings to configure it
 *   • configured, not probed yet → grey chip naming the target
 *   • configured + reachable → green ping + host:port
 *   • configured + unreachable → red dot + host:port + "offline" → links to settings
 *
 * The configuration comes from the server render, so the chip is right in the
 * first paint. `reachable` is the one field a server render can't supply — the
 * probe dials the dev server and waits up to 2s for a dead one, and the
 * dashboard layout renders above the page's Suspense boundary, so probing
 * there would stall every navigation. So it is fetched here, and ONLY when
 * there is something to dial whose verdict this chip would show: with no
 * target configured, or with the bypass warning outranking reachability, the
 * server state is the whole answer and no request is made at all (#94).
 */
export function AppIndicator({ initial }: { initial: ForwardTargetHealth }) {
  const [health, setHealth] = useState<ForwardTargetHealth>(initial);
  // The target can change under a mounted chip: a save in Settings
  // re-renders the layout with a new `initial`, and the probe result held in
  // state still describes the old target (a cleared one would go on reading
  // as configured). Reconciled during render, on the fields the server
  // decides, so a navigation that hands over an equal value does not throw
  // away a probe verdict.
  const [seen, setSeen] = useState(initial);
  if (
    initial.configured !== seen.configured ||
    initial.url !== seen.url ||
    initial.unverifiedBypass !== seen.unverifiedBypass
  ) {
    setSeen(initial);
    setHealth(initial);
  }
  const needsProbe = initial.configured && !initial.unverifiedBypass;
  // The two red verdicts below, so the collapsed Status button can say one
  // needs attention while this chip is hidden behind it (#1206).
  useHeaderStatusAttention(
    "forward-target",
    health.configured &&
      (health.unverifiedBypass || health.reachable === false),
  );
  const [transfer, setTransfer] = useState<PayPalEmulatorTransferEvent | null>(
    null,
  );
  const transferTimer = useRef<number | null>(null);

  useEffect(() => {
    function onTransfer(event: Event) {
      const detail = (event as CustomEvent<PayPalEmulatorTransferEvent>).detail;
      if (!detail) return;
      setTransfer(detail);
      clearTimeout(transferTimer.current ?? undefined);
      transferTimer.current = window.setTimeout(
        () => setTransfer(null),
        ARRIVAL_FEEDBACK_MS,
      );
    }
    window.addEventListener(PAYPAL_EMULATOR_TRANSFER_EVENT, onTransfer);
    return () => {
      window.removeEventListener(PAYPAL_EMULATOR_TRANSFER_EVENT, onTransfer);
      clearTimeout(transferTimer.current ?? undefined);
    };
  }, []);

  const transferAttrs = transfer
    ? {
        "data-transfer-pulse": "",
        "data-transfer-kind": transfer.kind,
        "data-transfer-outcome": transfer.outcome,
        "data-transfer-direction": transfer.direction,
      }
    : {};

  const check = useCallback(async () => {
    try {
      const res = await fetch("/api/health/forward-target");
      const data = (await res.json()) as ForwardTargetHealth;
      setHealth(data);
    } catch {
      // keep previous state on transient network error
    }
  }, []);

  // Keyed on the target too, so a new one saved in Settings is dialled at
  // once rather than at the next 30-second tick.
  const probedUrl = initial.url;
  useEffect(() => {
    if (!needsProbe) return;
    // `check` only calls setState after an `await`, so there is no synchronous
    // state update / cascading render here — this is a standard poll-on-mount,
    // not the anti-pattern the rule targets.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void check();
    const id = setInterval(() => void check(), 30_000);
    return () => clearInterval(id);
  }, [check, needsProbe, probedUrl]);

  // Forward glyph: an arrow delivering into your app (the vertical bar).
  const glyph = (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden
      className="flex-shrink-0"
    >
      <path
        d="M2 8h7M6 4.5 9.5 8 6 11.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M13 3.5v9"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );

  if (!health.configured) {
    return (
      // Lands on the Settings field that sets the target.
      <Link
        href={FORWARD_TARGET_HREF}
        {...transferAttrs}
        title={`Webhook forwarding is off. To deliver incoming PayPal webhook events to your app, set its handler as ${FORWARD_TARGET_LOCATION}. Click to set it.`}
        className="toolbar-chip flex items-center gap-1.5 rounded-full border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-400 hover:border-zinc-700 hover:text-zinc-300"
      >
        {glyph}
        Webhooks: off
      </Link>
    );
  }

  // The fail-closed bypass outranks reachability: while it is on, PayPal Emulator is
  // relaying deliveries it judged forged, and that must be visible on every
  // page rather than only on the Webhooks one.
  if (health.unverifiedBypass) {
    return (
      <Link
        {...transferAttrs}
        href="/dashboard/webhooks"
        title={`PAYPAL_EMULATOR_FORWARD_UNVERIFIED=true: deliveries that FAIL signature verification are being forwarded to ${health.url ?? "your app"}. Development only; unset it to restore the fail-closed default.`}
        className="toolbar-chip flex items-center gap-1.5 rounded-full border border-red-800 bg-red-950/40 px-3 py-1.5 text-xs text-red-400 hover:bg-red-950/60"
      >
        {glyph}
        Forwarding unverified
      </Link>
    );
  }

  // Configured, nothing has dialled it yet: name the target in neutral zinc
  // rather than guess. Same chip geometry as the two verdicts below, so the
  // probe's answer recolours it without moving the row. The label is
  // zinc-400 and the host zinc-300, the green verdict's dim-label, bright-host
  // order: the label was zinc-500, 3.67:1 on this zinc-900 chip, and axe
  // caught it whenever the probe had not answered yet (#864).
  if (health.reachable === null) {
    return (
      <div
        {...transferAttrs}
        title={`Forwarding incoming PayPal webhook events to ${health.url}. Checking whether your dev server is responding.`}
        className="flex items-center gap-1.5 rounded-full border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 transition-colors"
      >
        {glyph}
        <span className="text-zinc-400">
          Webhooks <ForwardArrow />
        </span>{" "}
        {health.host}
      </div>
    );
  }

  if (health.reachable) {
    return (
      <div
        {...transferAttrs}
        title={`Forwarding incoming PayPal webhook events to ${health.url}. Your dev server is responding. Deliveries that fail signature verification are never forwarded.`}
        className="flex items-center gap-1.5 rounded-full border border-green-800 bg-green-950/40 px-3 py-1.5 text-xs text-green-400 transition-colors"
      >
        {glyph}
        <span className="text-green-500/90">
          Webhooks <ForwardArrow />
        </span>{" "}
        {health.host}
      </div>
    );
  }

  // Configured but not reachable — link to settings so they can check/fix it
  return (
    <Link
      {...transferAttrs}
      href={FORWARD_TARGET_HREF}
      title={`PayPal Emulator can't reach ${health.url}, so webhook events can't be delivered. Is your dev server running? Click to review settings.`}
      className="toolbar-chip flex items-center gap-1.5 rounded-full border border-red-900/50 bg-red-950/20 px-3 py-1.5 text-xs text-red-400 hover:bg-red-950/30"
    >
      {glyph}
      {health.host} · unreachable
    </Link>
  );
}

/**
 * The "→" between "Webhooks" and the host means "forwarded to", so it is
 * drawn for the eye and said in words to a screen reader, which would
 * otherwise read "Webhooks right arrow localhost" (#866). The explorer's
 * external-link "↗" is the same pattern.
 */
function ForwardArrow() {
  return (
    <>
      <span aria-hidden="true">→</span>
      <span className="sr-only">forwarded to</span>
    </>
  );
}
