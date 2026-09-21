"use client";

import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";

/**
 * Root error boundary — catches errors thrown outside the dashboard segment
 * (including the dashboard layout's own data reads).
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
    <div className="flex min-h-screen items-center justify-center bg-zinc-950 p-8">
      <div
        role="alert"
        className="w-full max-w-lg rounded-lg border border-red-900/50 bg-zinc-900 p-6"
      >
        <h2
          ref={headingRef}
          tabIndex={-1}
          className="text-base font-semibold text-red-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
        >
          Studio hit an unexpected error
        </h2>
        <pre className="mt-3 overflow-x-auto rounded border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-400">
          {error.message}
        </pre>
        <div className="mt-4 flex items-center gap-3">
          <Button size="lg" onClick={() => reset()} className="rounded-md">
            Try again
          </Button>
          {/* zinc-400, not zinc-500: #71717b on this card is 3.67:1 at 12px,
              which axe rates serious and which the rest of Studio already
              avoids — secondary text is zinc-400 everywhere else, asserted
              for AA in e2e/dashboard.spec.ts. Found the day the audit stopped
              deriving its routes from the navigation and started seeing the
              two error boundaries. */}
          <p className="text-xs text-zinc-400">
            Still failing? Stop Studio, delete{" "}
            <code className="font-mono">.studio/</code>, and restart.
          </p>
        </div>
      </div>
    </div>
  );
}
