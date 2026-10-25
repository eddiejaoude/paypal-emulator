"use client";

import { useEffect, useRef } from "react";
import {
  CREDENTIALS_WARNING,
  DatabaseFilesAdvice,
} from "@/components/layout/error-recovery-advice";

/**
 * Last-resort boundary: an error thrown by the ROOT layout itself (#24).
 *
 * app/error.tsx cannot catch those — an error file wraps its segment's page
 * and children, never the layout beside it — so a throw in app/layout.tsx
 * (or in Next's own document rendering) had no fallback at all and dropped
 * the developer onto the built-in 500 page.
 *
 * This file REPLACES the root layout when it renders, so it brings its own
 * `<html>` and `<body>` (required) and its own styling: Next renders it
 * outside the document that loads globals.css, so Tailwind class names would
 * name rules that aren't there. Hence inline styles — the same zinc-950 /
 * red-400 palette, spelled out. `<title>` is the React element rather than a
 * `metadata` export, which an error boundary (a Client Component) can't have.
 *
 * `retry` re-fetches and re-renders the boundary's children, which is what a
 * transient failure needs; `reset` only clears the error state.
 */
export default function GlobalError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "2rem",
          background: "#09090b",
          color: "#fafafa",
          fontFamily:
            "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif",
        }}
      >
        <title>PayPal Emulator crashed</title>
        <style>{`#paypal-emulator-global-error-heading:focus-visible { outline: 2px solid #3b82f6; outline-offset: 2px; }`}</style>
        <main style={{ width: "100%", maxWidth: "32rem" }}>
          <div
            role="alert"
            style={{
              borderRadius: "0.5rem",
              border: "1px solid rgba(127, 29, 29, 0.5)",
              background: "#18181b",
              padding: "1.5rem",
            }}
          >
            <h1
              id="paypal-emulator-global-error-heading"
              ref={headingRef}
              tabIndex={-1}
              style={{
                margin: 0,
                fontSize: "1rem",
                fontWeight: 600,
                color: "#f87171",
              }}
            >
              PayPal Emulator could not render at all
            </h1>
            <p style={{ marginTop: "0.5rem", fontSize: "0.875rem" }}>
              The failure is above every page (in PayPal Emulator&apos;s own
              document shell), so no dashboard chrome is available to return to.
            </p>
            <pre
              style={{
                marginTop: "0.75rem",
                // Wrapped, not scrolled: see app/dashboard/error.tsx.
                whiteSpace: "pre-wrap",
                overflowWrap: "break-word",
                borderRadius: "0.25rem",
                border: "1px solid #27272a",
                background: "#09090b",
                padding: "0.75rem",
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                fontSize: "0.75rem",
                lineHeight: 1.6,
                color: "#a1a1aa",
              }}
            >
              {error.message}
              {error.digest
                ? `\n\nSearch the server log for this digest: ${error.digest}`
                : ""}
            </pre>
            <div style={{ marginTop: "1rem" }}>
              <button
                type="button"
                onClick={() => retry()}
                style={{
                  borderRadius: "0.375rem",
                  border: "1px solid #3f3f46",
                  background: "#27272a",
                  padding: "0.5rem 1rem",
                  fontSize: "0.875rem",
                  color: "#fafafa",
                  cursor: "pointer",
                }}
              >
                Try again
              </button>
            </div>
            {/* Settings cannot be the narrow route here: this document
                replaced the root layout, so every page, Settings included,
                may fail the same way. So the advice names one environment's
                files, never the directory (#845); the sentence is shared
                with app/error.tsx so the two cannot drift.
                #a1a1aa (zinc-400), not #71717a: zinc-500 on this card is
                3.67:1 at 12px, the serious axe finding the segment
                boundaries already avoid. */}
            <p
              style={{
                marginTop: "0.75rem",
                marginBottom: 0,
                fontSize: "0.75rem",
                lineHeight: 1.6,
                color: "#a1a1aa",
              }}
            >
              Still failing? Stop PayPal Emulator and restart it. If it still
              fails, <DatabaseFilesAdvice /> {CREDENTIALS_WARNING}
            </p>
          </div>
        </main>
      </body>
    </html>
  );
}
