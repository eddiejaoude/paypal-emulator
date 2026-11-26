"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { resetAllData } from "@/app/actions/reset";
import { Button } from "@/components/ui/button";
import { useTimeout } from "@/lib/use-timeout";
// A type, which is all a Client Component may take from a "server-only"
// module: the two refusals are named by lib/db, and a copy of the union here
// would let a third one arrive with no sentence to render.
import type { UnsweptSandboxDbs } from "@/lib/db";
import { RESET_CATEGORIES, RESET_KEEPS } from "@/lib/data-reset";

interface Props {
  eventCount: number;
  /** The environment whose database file the reset wipes. */
  mode: "offline" | "sandbox";
  /**
   * What the reset deletes BESIDES the current environment's own file, from
   * `listOrphanedEnvDbs()`: `files` are the basenames nothing in this PayPal Emulator
   * can open any more (a pre-removal `live.db`, the file of a deleted
   * profile), and `unswept` names the reason the sandbox half of that sweep
   * cannot run at all, or is null when it can.
   *
   * The strip names them because it is the last thing read before a click
   * that deletes data. It used to promise that "other environments are
   * untouched" while the very same call swept files, and in the state where
   * the profile list is unreadable that promise sat above the deletion of
   * every sandbox account's subscribers — rows that arrive only by webhook,
   * which PayPal has no API to hand back.
   */
  orphaned: { files: string[]; unswept: UnsweptSandboxDbs | null };
}

/**
 * The sentence the confirm adds when the sandbox half will not run. One per
 * reason: a developer whose state.json is fine must not be sent to fix it,
 * and a developer whose profiles are in a `state.json.corrupt-*` must not be
 * told the files are simply unattributed.
 */
const UNSWEPT_SENTENCE: Record<UnsweptSandboxDbs, string> = {
  "unreadable-list":
    " PayPal Emulator cannot read the profile list in state.json, so it cannot tell" +
    " which sandbox files are orphaned: every profile's database file is left" +
    " exactly where it is.",
  "unattributed-files":
    " state.json stores no sandbox profiles, yet the data directory holds" +
    " sandbox database files: PayPal Emulator cannot tell whose they are, so every one" +
    " of them is left exactly where it is.",
};

/** "a, b, and c": fixed to en-US so the server render and hydration agree. */
const LIST = new Intl.ListFormat("en-US", { type: "conjunction" });

/**
 * Every category the reset deletes, in the developer's words (#924), from
 * the same `RESET_CATEGORIES` the delete is built on, with the webhook events
 * counted when there are any.
 */
function deletedList(eventCount: number): string {
  return LIST.format(
    Object.entries(RESET_CATEGORIES).map(([key, words]) =>
      key === "webhookEvents" && eventCount > 0
        ? `${eventCount} ${eventCount === 1 ? "received webhook event" : words}`
        : words,
    ),
  );
}

const KEPT = LIST.format(RESET_KEEPS);

/**
 * What replaced "It cannot be undone." (#1258): the reset saves a copy first,
 * and the Modes docs page has the manual restore, one click away rather than
 * named in prose. Only rows can be lost, so a store with none gets no copy,
 * and that is the one case with nothing to restore.
 */
const BACKUP_SENTENCE = (
  <>
    Before deleting, PayPal Emulator saves a copy of this environment&apos;s
    database as a .bak file in the data directory and keeps the two newest
    copies.{" "}
    <Link
      href="/docs/modes#restore-a-reset-from-its-backup"
      className="underline underline-offset-2 hover:text-red-100"
    >
      Restore a reset from its backup
    </Link>
    , in the Modes docs, explains how to restore one.
  </>
);

/**
 * How long the done panel stays when it carries only a status. A panel that
 * names the backup file stays until the developer dismisses it: content they
 * are meant to note down must not vanish on a timer (WCAG 2.2.1).
 */
const DONE_MS = 3000;

type State = "idle" | "confirming" | "loading" | "done";

export function ResetButton({ eventCount, mode, orphaned }: Props) {
  const [state, setState] = useState<State>("idle");
  const [error, setError] = useState<string | null>(null);
  const [backup, setBackup] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  // The "Reset complete" panel reverts itself; navigating away mid-banner
  // used to leave the timer running against an unmounted tree.
  const scheduleIdle = useTimeout();
  const deleted = deletedList(eventCount);

  // The confirm REPLACES the button that opened it, so focus would otherwise
  // fall to <body> — leaving a keyboard user tabbing from the top of the page
  // to reach a destructive prompt they were never told about. Land on the
  // safe choice, never on "Yes, delete". The done panel replaces the confirm
  // the same way, so focus moves to its Dismiss button when it has one.
  useEffect(() => {
    if (state === "confirming") cancelRef.current?.focus();
    if (state === "done") doneRef.current?.focus();
  }, [state]);

  async function handleConfirm() {
    setState("loading");
    setError(null);
    try {
      const result = await resetAllData();
      // A refusal deleted nothing (the sandbox snapshot, #292), so its own
      // sentence is the whole answer.
      if (!result.success) {
        setError(
          result.error ?? "PayPal Emulator did not reset your data. Try again.",
        );
        setState("idle");
        return;
      }
      setBackup(result.backup);
      setState("done");
      if (!result.backup) scheduleIdle(() => setState("idle"), DONE_MS);
    } catch (err) {
      // A silent snap back to idle left the user unable to tell whether
      // their data was actually deleted — say what happened.
      setError(
        err instanceof Error
          ? err.message
          : "Reset failed: your data was not fully deleted.",
      );
      setState("idle");
    }
  }

  if (state === "done") {
    return (
      <div
        role="status"
        className="flex flex-wrap items-center gap-2 rounded-md border border-green-900/40 bg-green-950/20 px-4 py-3"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
          <circle cx="8" cy="8" r="7" stroke="#4ade80" strokeWidth="1.5" />
          <path
            d="M5 8l2 2 4-4"
            stroke="#4ade80"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <p className="min-w-0 flex-1 text-xs text-green-400">
          {mode.charAt(0).toUpperCase() + mode.slice(1)} data cleared.
          {backup && (
            <>
              {" "}
              The deleted data is saved in the data directory as{" "}
              <span className="break-all font-mono">{backup}</span>.
            </>
          )}
        </p>
        {backup && (
          <Button ref={doneRef} onClick={() => setState("idle")}>
            Dismiss
          </Button>
        )}
      </div>
    );
  }

  if (state === "confirming") {
    return (
      <div className="rounded-md border border-red-900/50 bg-red-950/20 px-4 py-3.5">
        {/* role=alert so the warning is spoken when it appears; without it
            the prompt is silent and only the buttons change. */}
        <div role="alert">
          <p className="text-xs font-medium text-red-300">
            This will delete the{" "}
            <span className="font-semibold">
              {mode} environment&apos;s data
            </span>
            : {deleted}. {BACKUP_SENTENCE}
          </p>
          <p className="mt-1 text-xs text-red-300/70">
            Each sandbox profile has its own database file, so the reset keeps{" "}
            {KEPT}.
            {orphaned.files.length > 0 && (
              <>
                {" "}
                It also deletes{" "}
                {orphaned.files.length === 1
                  ? "one file"
                  : `${orphaned.files.length} files`}{" "}
                in the data directory that nothing in PayPal Emulator can open
                any more:{" "}
                <span className="font-mono">{orphaned.files.join(", ")}</span>.
              </>
            )}
            {orphaned.unswept && UNSWEPT_SENTENCE[orphaned.unswept]}
            {mode === "offline" &&
              " The sample dataset reloads automatically afterwards."}
          </p>
        </div>
        <div className="mt-3 flex items-center gap-2">
          <Button ref={cancelRef} onClick={() => setState("idle")}>
            Cancel
          </Button>
          <Button
            variant="danger"
            onClick={handleConfirm}
            className="font-medium"
          >
            Yes, delete {mode} data
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div>
      {error && (
        <p className="mb-3 rounded border border-red-800 bg-red-950/50 px-3 py-1.5 text-xs text-red-400">
          Reset failed: {error}
        </p>
      )}
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium text-zinc-300">Reset all data</p>
          <p className="mt-0.5 text-xs text-zinc-400">
            Deletes the {mode} environment&apos;s {deleted}, after saving a .bak
            copy of its database in the data directory. Keeps {KEPT}.
            {orphaned.files.length > 0 &&
              " Files nothing in PayPal Emulator can open any more are deleted too."}
          </p>
        </div>
        <Button
          variant="danger"
          onClick={() => setState("confirming")}
          disabled={state === "loading"}
          className="flex-shrink-0"
        >
          {state === "loading" ? "Deleting…" : "Reset all data"}
        </Button>
      </div>
    </div>
  );
}
