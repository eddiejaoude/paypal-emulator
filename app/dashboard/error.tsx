"use client";

import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";

/**
 * Error boundary for every dashboard page. Without this, any server-side
 * throw (a locked/corrupt SQLite file, a failed PayPal call in a server
 * component) drops the developer onto Next's unstyled error screen with no
 * way back — and Studio deliberately lets store errors throw rather than
 * silently substituting sample data.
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
        <h2
          ref={headingRef}
          tabIndex={-1}
          className="text-base font-semibold text-red-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
        >
          Something went wrong loading this page
        </h2>
        <p className="mt-2 text-sm text-zinc-400">
          This is usually a local data problem — a locked or corrupted{" "}
          <code className="rounded bg-zinc-800 px-1 py-0.5 font-mono text-xs">
            .studio/events.db
          </code>{" "}
          file — or a failed PayPal API call.
        </p>
        <pre className="mt-3 overflow-x-auto rounded border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-400">
          {error.message}
        </pre>
        <div className="mt-4 flex items-center gap-3">
          <Button size="lg" onClick={() => reset()} className="rounded-md">
            Try again
          </Button>
          {/* zinc-400, not zinc-500: 3.67:1 at 12px is a serious axe
              finding, and secondary text is zinc-400 everywhere else in
              Studio (AA-asserted in e2e/dashboard.spec.ts). */}
          <p className="text-xs text-zinc-400">
            Still failing? Stop Studio, delete{" "}
            <code className="font-mono">.studio/</code>, and restart.
          </p>
        </div>
      </div>
    </div>
  );
}
