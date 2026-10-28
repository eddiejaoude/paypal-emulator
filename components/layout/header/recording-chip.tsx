"use client";

/**
 * The persistent "a journey is recording" chip (#523).
 *
 * The recorder page's own controls already say it there; this chip is the
 * rest of the dashboard's answer, so a developer who wandered to Payments
 * mid-recording still sees that every call is being stamped. It lives in
 * the toolbar because the toolbar is on every dashboard route — the one
 * place the indicator can be persistent without per-page wiring.
 *
 * Two signals, both restrained: the chip itself is the state (present =
 * recording, absent = not), and a colour-only flash marks the moments a
 * recording actually gains evidence — a proxied API call or a webhook
 * delivery, the two kinds journeys correlate (lib/journey-store.ts). A
 * sync does not stamp the recording, so it does not flash here.
 *
 * The state arrives server-read like every other chip (layout.tsx hands it
 * down), and refreshes arrive through the header's single EventSource —
 * this chip deliberately does NOT open a second stream.
 */
import Link from "next/link";
import { useEffect, useState } from "react";
import {
  PAYPAL_EMULATOR_TRANSFER_EVENT,
  type PayPalEmulatorTransferEvent,
} from "@/lib/paypal-emulator-stream";
import { ARRIVAL_FEEDBACK_MS } from "@/lib/motion";

/** The transfer kinds a recording actually captures. */
const RECORDED_KINDS: ReadonlySet<PayPalEmulatorTransferEvent["kind"]> =
  new Set(["api-request", "webhook"]);

function formatElapsed(startedAt: string, now: number): string {
  const s = Math.max(
    0,
    Math.floor((now - new Date(startedAt).getTime()) / 1000),
  );
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  return h > 0
    ? `${h}:${String(m % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`
    : `${m}:${String(s % 60).padStart(2, "0")}`;
}

export function RecordingChip({
  recording,
}: {
  /** The open recording, read server-side; null mounts nothing. */
  recording: { id: string; startedAt: string } | null;
}) {
  // The colour flash while evidence lands. Colour only — under
  // prefers-reduced-motion the tint still answers "the recording just grew".
  const [flash, setFlash] = useState(false);
  const [elapsed, setElapsed] = useState("0:00");

  useEffect(() => {
    if (!recording) return;
    const tick = () =>
      setElapsed(formatElapsed(recording.startedAt, Date.now()));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [recording]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function onTransfer(event: Event) {
      const detail = (event as CustomEvent<PayPalEmulatorTransferEvent>).detail;
      if (!detail || !RECORDED_KINDS.has(detail.kind)) return;
      setFlash(true);
      clearTimeout(timer);
      timer = setTimeout(() => setFlash(false), ARRIVAL_FEEDBACK_MS);
    }
    window.addEventListener(PAYPAL_EMULATOR_TRANSFER_EVENT, onTransfer);
    return () => {
      window.removeEventListener(PAYPAL_EMULATOR_TRANSFER_EVENT, onTransfer);
      clearTimeout(timer);
    };
  }, []);

  if (!recording) return null;

  return (
    <Link
      href="/dashboard/journeys/record"
      data-testid="recording-chip"
      title="A journey recording is open: every proxied call and webhook is being captured. Open the recorder."
      data-flashing={flash ? "" : undefined}
      className={`toolbar-chip toolbar-enter flex h-11 items-center gap-1.5 rounded-full border px-3 text-xs font-medium md:h-auto md:py-1.5 ${
        flash ? "recording-flash" : ""
      } border-red-900/60 bg-red-950/30 text-red-300 hover:border-red-800 hover:text-red-200`}
    >
      <span className="h-1.5 w-1.5 rounded-full bg-red-500" aria-hidden />
      <span>Recording</span>
      {/* red-200, not red-400/90: the arrival flash (recording-flash in
          globals.css) paints the chip red-600 at 72%, and red-400/90 on that
          measured 2.7 to 4.1:1 at 10px. red-200 holds about 5.3:1 at the
          flash's peak and 9:1 on the resting chip. */}
      <span className="font-mono text-[10px] text-red-200">{elapsed}</span>
    </Link>
  );
}
