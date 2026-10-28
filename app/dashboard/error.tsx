"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { CREDENTIALS_WARNING } from "@/components/layout/error-recovery-advice";

/**
 * Error boundary for every dashboard page. Without this, any server-side
 * throw (a locked/corrupt SQLite file, a failed PayPal call in a server
 * component) drops the developer onto Next's unstyled error screen with no
 * way back — and PayPal Emulator deliberately lets store errors throw rather than
 * silently substituting sample data.
 *
 * The heading is the page's only <h1>: the dashboard chrome renders no page
 * title (components/layout/header/index.tsx), so when this replaces the page
 * nothing else on screen is level one (#845).
 */
export default function DashboardError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <div className="flex min-h-[60vh] items-center justify-center p-8">
      <div
        role="alert"
        className="w-full max-w-lg rounded-lg border border-red-900/50 bg-zinc-900 p-6"
      >
        <h1
          ref={headingRef}
          tabIndex={-1}
          className="text-base font-semibold text-red-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
        >
          PayPal Emulator could not load this page
        </h1>
        <p className="mt-2 text-sm text-zinc-400">
          This is usually a local data problem (a locked or corrupted database
          file in PayPal Emulator&apos;s data directory) or a failed PayPal API
          call.
        </p>
        {/* The digest is the only handle on a Server Component failure under
            `next start`, where Next replaces the message with a generic one
            (error.md, "error.message"); it is what the server log prints
            beside the real error. No digest, no line: a client-side throw
            has none, and "digest: undefined" would send the developer
            looking for a log entry that does not exist.

            Wrapped, not scrolled: the replaced message is one long line
            ("Minified React error #441; visit https://react.dev/...") that
            was cut off at the card's edge behind a horizontal scroll. */}
        <pre className="mt-3 whitespace-pre-wrap break-words rounded border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-400">
          {error.message}
          {error.digest
            ? `\n\nSearch the server log for this digest: ${error.digest}`
            : ""}
        </pre>
        <div className="mt-4">
          <Button size="lg" onClick={() => reset()} className="rounded-md">
            Try again
          </Button>
        </div>
        {/* zinc-400, not zinc-500: 3.67:1 at 12px is a serious axe
            finding, and secondary text is zinc-400 everywhere else in
            PayPal Emulator (AA-asserted in e2e/dashboard.spec.ts).

            The narrowest fix first (#845). This line used to say "delete
            .paypal-emulator/", which also deletes state.json and with it every stored
            sandbox credential, and every per-environment database, including
            subscribers that only ever arrived by webhook and cannot be
            fetched again. Reset all data clears one environment and keeps
            the credentials (app/actions/reset.ts). */}
        <p className="mt-3 text-xs leading-relaxed text-zinc-400">
          Still failing? Stop PayPal Emulator and restart it. If the page still
          fails,{" "}
          <Link
            href="/dashboard/settings?tab=maintenance#danger-zone"
            className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
          >
            Reset all data in Settings
          </Link>{" "}
          clears this environment&apos;s synced data and keeps your sandbox
          apps. {CREDENTIALS_WARNING}
        </p>
      </div>
    </div>
  );
}
