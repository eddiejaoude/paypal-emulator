/**
 * The chrome every Test Lab panel is built from: the panel shell, its field
 * label, and its submit button. No hooks and no state — a panel's own module
 * owns those — so this stays a presentational leaf.
 */

import React from "react";
import { Button } from "@/components/ui/button";
import { MUTATIONS_BLOCKED_REASON } from "@/lib/test-lab";

export function Label({
  htmlFor,
  children,
}: {
  htmlFor: string;
  children: React.ReactNode;
}) {
  return (
    <label
      htmlFor={htmlFor}
      className="block text-xs font-medium text-zinc-400"
    >
      {children}
    </label>
  );
}

export function SubmitButton({
  pending,
  label,
  pendingLabel,
  locked,
}: {
  pending: boolean;
  label: string;
  pendingLabel: string;
  /** Live target without the write opt-in — the control cannot be pressed. */
  locked?: boolean;
}) {
  return (
    <Button
      type="submit"
      variant="primary"
      size="lg"
      disabled={pending || locked}
      title={locked ? MUTATIONS_BLOCKED_REASON : undefined}
      className={`font-medium ${locked ? "disabled:cursor-not-allowed disabled:hover:bg-blue-950/40" : ""}`}
    >
      {pending && (
        <svg
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden
          className="animate-spin"
        >
          <path
            d="M14 8A6 6 0 1 1 8 2"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <path
            d="M8 2l2.5 2.5L8 7"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
      {pending ? pendingLabel : label}
    </Button>
  );
}

// ─── Section wrapper ──────────────────────────────────────────────────────────

export function SandboxSection({
  id,
  title,
  description,
  children,
}: {
  id: string;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <section
      id={id}
      className="scroll-mt-6 rounded-lg border border-zinc-800 bg-zinc-900"
    >
      <div className="border-b border-zinc-800 px-5 py-4">
        <h2 className="text-sm font-semibold text-zinc-100">{title}</h2>
        <p className="mt-0.5 text-xs text-zinc-400">{description}</p>
      </div>
      <div className="flex flex-col gap-4 p-5">{children}</div>
    </section>
  );
}
