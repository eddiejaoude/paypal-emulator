"use client";

/**
 * The Settings control for the webhook forward target (#1015): a URL field, a
 * save and a clear. It replaced a read-only row that every "set
 * PAYPAL_EMULATOR_FORWARD_URL" prompt in PayPal Emulator linked to, so the first webhook to a
 * developer's own handler took an edit to .env.local and a restart.
 *
 * The server decides and words every refusal (`forwardTargetProblem`,
 * lib/env.ts); this renders it verbatim, tied to the field. Nothing is
 * checked here first, so the sentence a developer reads is the one the
 * Server Action would give any other caller, and there is one copy of the
 * rule rather than two that can drift.
 *
 * Neither button is ever disabled for what the field holds (the house rule
 * credential-profile-form.tsx records under #843): a disabled button says
 * nothing about why, and a keyboard user Tabs straight past it. Pressing Save
 * with a bad value is what explains the problem. While PAYPAL_EMULATOR_FORWARD_URL is
 * set the whole control is locked instead, with the reason on screen, because
 * then nothing typed here can take effect.
 */
import { useEffect, useId, useRef, useState, type RefObject } from "react";

import { saveForwardTarget } from "@/app/actions/webhook";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InlineError } from "@/components/ui/inline-error";
import { useServerAction } from "@/components/ui/use-server-action";
import {
  FORWARD_TARGET_ENV_LOCKED,
  shadowedTargetNotice,
} from "@/lib/mode-copy";
// Type-only: lib/env is server-only, and an erased import pulls in nothing at
// runtime.
import type { ForwardUrlSource } from "@/lib/env";

/** The example the placeholder and the hint both show. */
const EXAMPLE_TARGET = "http://localhost:3000/api/webhooks/paypal";

export function ForwardTargetForm({
  current,
  source,
  shadowed,
  fieldRef,
}: {
  /** The target in effect, or "" when there is none. */
  current: string;
  /** Where `current` came from, or null when nothing is set. */
  source: ForwardUrlSource | null;
  /**
   * A target saved here that PAYPAL_EMULATOR_FORWARD_URL is outranking, or null. It
   * takes over deliveries again once the variable is unset, so the locked
   * field says so rather than leaving it to surprise anyone.
   */
  shadowed: string | null;
  /**
   * The URL field, for a control beside the form that has to send focus
   * here: Connect's "Fire at my handler" refused for want of a target
   * (#1248). The form's own refusal focuses the same element.
   */
  fieldRef?: RefObject<HTMLInputElement | null>;
}) {
  const stored = source === "settings" ? current : "";
  const [draft, setDraft] = useState(stored);
  // The stored value is the source of truth: a save, a clear or a save in
  // another tab revalidates this page with a new `current`, and the field
  // follows it. Reconciled during render, the way settings-sync.tsx does,
  // rather than a setState-in-effect cascade. An unsaved edit does not move,
  // because the prop has not changed.
  const [seen, setSeen] = useState(stored);
  if (stored !== seen) {
    setSeen(stored);
    setDraft(stored);
  }
  const [outcome, setOutcome] = useState<"saved" | "cleared" | null>(null);
  // Which submit this is. The refusal is keyed by it, so every refused press
  // mounts a fresh alert and is announced, even when the words repeat.
  const [attempt, setAttempt] = useState(0);
  const ownField = useRef<HTMLInputElement>(null);
  const field = fieldRef ?? ownField;
  const { run, isPending, error } = useServerAction({
    fallbackError:
      "PayPal Emulator could not save the forward target. Reload the page to see which target is set, then try again.",
  });

  const ids = useId();
  const inputId = `${ids}-url`;
  const hintId = `${ids}-hint`;
  const errorId = `${ids}-error`;

  // A refused save puts focus in the field it is about, so the next keystroke
  // fixes it and its description (the refusal) is read with it. Keyed on the
  // attempt so a second refusal with the same words still moves focus back.
  useEffect(() => {
    if (error) field.current?.focus();
  }, [error, attempt, field]);

  function submit(value: string) {
    // A second press while one save is in flight is ignored here rather
    // than by disabling the buttons: a disabled button drops the focus it
    // holds to the page body, and a keyboard user who pressed Save would
    // have to Tab from the top of the page to reach Clear.
    if (isPending) return;
    setOutcome(null);
    setAttempt((n) => n + 1);
    run(() => saveForwardTarget(value), {
      onSuccess: () => {
        setDraft(value);
        setOutcome(value === "" ? "cleared" : "saved");
      },
    });
  }

  const locked = source === "env";

  return (
    <form
      // The browser's own `type="url"` check would answer first, in its own
      // words and with no tie to the field's description; the server's
      // refusal is the one this control shows.
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        submit(draft);
      }}
      className="rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-4"
      data-testid="forward-target-form"
    >
      <label htmlFor={inputId} className="text-xs font-medium text-zinc-300">
        Forward target URL
      </label>
      <p id={hintId} className="mt-0.5 text-xs text-zinc-400">
        {locked
          ? shadowed
            ? `${FORWARD_TARGET_ENV_LOCKED} ${shadowedTargetNotice(shadowed)}`
            : FORWARD_TARGET_ENV_LOCKED
          : "Your app's webhook handler on this machine: localhost, 127.0.0.1 or [::1]. The next event PayPal Emulator receives or fires goes there, with no restart."}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Input
          ref={field}
          id={inputId}
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          value={locked ? current : draft}
          onChange={(event) => setDraft(event.target.value)}
          disabled={locked}
          placeholder={EXAMPLE_TARGET}
          aria-describedby={error ? `${errorId} ${hintId}` : hintId}
          aria-invalid={error ? true : undefined}
          className="mt-0 min-w-0 flex-1 basis-64 text-xs aria-invalid:border-red-700 disabled:cursor-not-allowed disabled:opacity-70"
        />
        {!locked && (
          <>
            <Button type="submit" aria-disabled={isPending || undefined}>
              {isPending ? "Saving…" : "Save target"}
            </Button>
            <Button
              type="button"
              aria-disabled={isPending || undefined}
              onClick={() => submit("")}
            >
              Clear target
            </Button>
          </>
        )}
      </div>
      {error && (
        <InlineError key={attempt} id={errorId} role="alert">
          {error}
        </InlineError>
      )}
      {/* On the page before it is filled, so the result is announced and not
          only painted (the same reason settings-sync.tsx keeps its own). */}
      <div role="status">
        {outcome && !error && (
          <p className="mt-2 text-xs text-green-400">
            {outcome === "saved"
              ? "Forward target saved. PayPal Emulator delivers the next event there."
              : "Forward target cleared. PayPal Emulator stores every event and forwards none."}
          </p>
        )}
      </div>
    </form>
  );
}
