"use client";

import { useActionState, useEffect, useRef } from "react";

import type { ActionState } from "@/app/actions";

/**
 * One button that runs one Server Action. A success redirects to a page that
 * says what happened; a failure stays here, takes focus and is announced at
 * once, until the next submission.
 */
export function ActionForm({
  action,
  fields = {},
  label,
  pendingLabel,
  requestId,
  tone = "primary",
}: {
  action: (state: ActionState, formData: FormData) => Promise<ActionState>;
  fields?: Record<string, string>;
  label: string;
  pendingLabel: string;
  requestId: string;
  tone?: "primary" | "danger";
}) {
  const [state, formAction, pending] = useActionState(action, {
    error: null,
    requestId,
  });
  const errorRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (state.error) errorRef.current?.focus();
  }, [state.error]);

  return (
    <form action={formAction} className="action-form">
      {Object.entries(fields).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <button
        className={`button button-${tone}`}
        type="submit"
        disabled={pending}
      >
        {pending ? pendingLabel : label}
      </button>
      {state.error ? (
        <p className="form-error" ref={errorRef} role="alert" tabIndex={-1}>
          {state.error}
        </p>
      ) : null}
    </form>
  );
}
