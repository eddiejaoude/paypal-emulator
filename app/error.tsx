"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import {
  CREDENTIALS_WARNING,
  DatabaseFilesAdvice,
} from "@/components/layout/error-recovery-advice";

/**
 * Root error boundary — catches errors thrown outside the dashboard segment
 * (including the dashboard layout's own data reads).
 *
 * It replaces everything below the root layout, which renders no landmark or
 * heading of its own, so this brings the page's <main> and its only <h1>
 * (#845).
 */
export default function RootError({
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
    <main className="flex min-h-screen items-center justify-center bg-zinc-950 p-8">
      <div
        role="alert"
        className="w-full max-w-lg rounded-lg border border-red-900/50 bg-zinc-900 p-6"
      >
        <h1
          ref={headingRef}
          tabIndex={-1}
          className="text-base font-semibold text-red-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
        >
          PayPal Emulator hit an unexpected error
        </h1>
        {/* The digest line, why it is conditional, and why the box wraps:
            app/dashboard/error.tsx. */}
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
        {/* zinc-400, not zinc-500: #71717b on this card is 3.67:1 at 12px,
            which axe rates serious and which the rest of PayPal Emulator already
            avoids — secondary text is zinc-400 everywhere else, asserted
            for AA in e2e/dashboard.spec.ts. Found the day the audit stopped
            deriving its routes from the navigation and started seeing the
            two error boundaries.

            The narrowest fix first, never "delete .paypal-emulator/" (#845): see
            app/dashboard/error.tsx. Settings is not enough on its own here:
            this boundary also catches the dashboard layout's own database
            reads, and Settings mounts that layout, so a locked or corrupt
            file sends the link straight back to this screen. The file-level
            step comes next, shared with app/global-error.tsx. */}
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
          apps. If Settings does not open either, <DatabaseFilesAdvice />{" "}
          {CREDENTIALS_WARNING}
        </p>
      </div>
    </main>
  );
}
