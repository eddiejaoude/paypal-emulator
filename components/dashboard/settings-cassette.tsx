"use client";

import { useEffect, useRef, useState } from "react";
import {
  removeCassette,
  updateCassetteMode,
  updateCassetteStrict,
} from "@/app/actions/cassette";
import { Button } from "@/components/ui/button";
import {
  settledFocusIsFree,
  useServerAction,
} from "@/components/ui/use-server-action";
import { CASSETTE_MODES, type CassetteMode } from "@/lib/cassette";
import { MODE_CONTROL_LABEL, MODE_LABEL } from "@/lib/mode-copy";
import type { CassetteListing } from "@/lib/cassette-store";
import { InlineError } from "@/components/ui/inline-error";

/**
 * Cassette record / replay, on the Settings page.
 *
 * Three exclusive states, so a radio group rather than three switches: PayPal Emulator
 * is recording, replaying, or doing neither. Which two are available depends on
 * the mode — recording needs a real target, replaying needs the emulator behind
 * it — and the unavailable one is disabled WITH its reason on screen, because
 * "why is this greyed out" is the question a hidden control never answers. The
 * server enforces the same rule regardless (app/actions/cassette.ts).
 *
 * Timestamps are deliberately not formatted here: a cassette's name IS the
 * instant it was started, and printing it verbatim keeps this section free of
 * locale- and engine-dependent date rendering.
 */

interface Props {
  mode: CassetteMode;
  strict: boolean;
  /** The cassette the open recording session appends to, if any. */
  session: string | null;
  cassettes: CassetteListing[];
  /** PayPal Emulator's current mode — record needs sandbox, replay needs offline. */
  offline: boolean;
}

const MODE_COPY: Record<CassetteMode, { label: string; description: string }> =
  {
    off: {
      label: "Off",
      description: "Proxy normally: nothing is recorded or replayed.",
    },
    record: {
      label: "Record",
      description:
        "Write every proxied call to a cassette file. Sandbox only; tokens and card data are masked before anything is written.",
    },
    replay: {
      label: "Replay",
      description:
        "Answer from the recorded cassettes. A call that was never recorded falls through to the emulator. Offline only.",
    },
  };

/**
 * The sentence a reader gets when one of the three actions gives none of its
 * own, which after #397 is every THROW: a stale action id after a redeploy, a
 * dropped connection, `assertLocalRequest` refusing a non-loopback Host. One
 * per control, because `fallbackError` is the WHOLE message by then (#415) and
 * "could not delete that cassette" is not what a failed mode change says.
 */
const MODE_CHANGE_FAILED =
  "PayPal Emulator could not change the cassette mode. Reload the page to see " +
  "whether it changed, then try again.";
const STRICT_CHANGE_FAILED =
  "PayPal Emulator could not change strict replay. Reload the page to see whether " +
  "it changed, then try again.";
const DELETE_FAILED =
  "PayPal Emulator could not delete that cassette. Reload the page to see " +
  "whether it went, then try again.";

/**
 * The panel's one message, and which control it belongs to — so it renders
 * beside the control that failed and is announced as that control's
 * description, rather than as a bar at the bottom of a panel with three
 * controls in it (#425).
 */
type Failure =
  | { control: "mode"; message: string }
  | { control: "strict"; message: string }
  | { control: "delete"; cassette: string; message: string };

const MODE_ERROR_ID = "cassette-mode-error";
const STRICT_ERROR_ID = "cassette-strict-error";
const DELETE_ERROR_ID = "cassette-delete-error";
/** The list's name, and the node a delete hands focus back to (#430). */
const CASSETTE_LIST_LABEL_ID = "cassette-list-label";

export function CassetteSettings({
  mode,
  strict,
  session,
  cassettes,
  offline,
}: Props) {
  const [current, setCurrent] = useState(mode);
  const [strictOn, setStrictOn] = useState(strict);
  const [openSession, setOpenSession] = useState(session);
  const [deleted, setDeleted] = useState<string[]>([]);
  /**
   * One message at a time, beside the control that failed.
   *
   * Each control runs through its own runner, because `fallbackError` is per
   * instance and each sentence names its own action (above). All three route
   * their message into this one `failure`, so a second failure REPLACES the
   * first rather than stacking a second bar under the panel. A RETURNED
   * refusal keeps the server's own words — `updateCassetteMode` names the
   * switch to make — because the fallback only stands in when there were
   * none.
   *
   * Reverting the control is not enough on its own: that was the whole of
   * both `onError` handlers before #425, and since the hook fills its own
   * inline `error` only when no `onError` was passed, the message was
   * dropped. The developer saw the control move and move back, and was told
   * neither what happened nor what to do.
   */
  const [failure, setFailure] = useState<Failure | null>(null);
  /**
   * The panel's one receipt for an action that LANDED, announced politely.
   *
   * A failure needs none: it renders through `InlineError role="alert"`
   * below, and a second region repeating it is two announcements of one
   * event. A success does need one, and for two different reasons. The
   * radio and the switch move BEFORE the server has answered, so "it stuck"
   * is the only new thing the settled action says. A delete does not: its
   * row leaves in `onSuccess` and stays put on a failure, so its whole
   * visible receipt is a row vanishing, which announces nothing at all.
   */
  const [settled, setSettled] = useState("");
  const modeChange = useServerAction({ fallbackError: MODE_CHANGE_FAILED });
  const strictChange = useServerAction({ fallbackError: STRICT_CHANGE_FAILED });
  const removal = useServerAction({ fallbackError: DELETE_FAILED });
  // One flag for three runners, so the panel disables exactly what the single
  // runner before this diff disabled: the three actions were mutually
  // exclusive then, and splitting them for their sentences must not quietly
  // make them concurrent. Mode and strict write DIFFERENT keys
  // (`cassette_mode` and `cassette_strict`, lib/cassette-store.ts:51-53), but
  // both go through `setConfig`, which is a read-modify-write of the whole
  // state file (lib/state-store.ts:413-417: `readState()`, assign the one
  // key, `writeState(state)`) — so the second write in flight would land on
  // a state it read before the first one wrote, and drop it, whichever key
  // each of them set. The delete touches no config at all: it is an `rmSync`
  // on one cassette file (`deleteCassette`, lib/cassette-store.ts:213-219).
  // So it is the composite flag that keeps the old behavior, rather than the
  // delete needing it.
  const isPending =
    modeChange.isPending || strictChange.isPending || removal.isPending;

  /**
   * The control whose press is in flight, and where its focus goes back.
   *
   * Every control here carries `disabled={isPending}`, and a browser takes
   * focus off a control the moment it is disabled: measured at
   * /dashboard/settings?tab=testing, ArrowDown on the mode group left
   * `document.activeElement` as `body` for the length of the Server Action
   * and never handed it back, so the follow-up ArrowUp went nowhere and the
   * #425 message was never read as the control's description, because a
   * description is only read out when something focuses what it describes
   * (#430).
   *
   * One ref for all three controls rather than one each: they share
   * `isPending` (see above), so exactly one action is ever in flight and
   * exactly one control ever has a place to get back. And the restore keys
   * off `isPending` going false rather than off the `onSuccess`/`onError`
   * handlers, because those run after the await but before `isPending`
   * falls, while the control is still disabled and `.focus()` on a disabled
   * control does nothing.
   *
   * The ref is the whole record of whether a restore is owed, and no second
   * flag is needed to tell a settling render from any other one: it is
   * written only in a handler that also calls `run` in the same handler,
   * before it returns, so the write and the transition commit in one batch
   * with `isPending` already true (`startTransition` is called synchronously,
   * use-server-action.ts). This effect depends on `isPending` alone, so it
   * cannot run on a render where that did not change, and the one pass with
   * no press behind it is the mount, where the ref is still null.
   */
  const initiator = useRef<HTMLElement | null>(null);
  /** Where a delete's focus lands, its own control having gone with the row. */
  const listLabel = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (isPending) return;
    const control = initiator.current;
    initiator.current = null;
    if (!control) return;
    // Only take back the focus the disable DROPPED. The developer had the
    // whole length of the action to Tab away from a panel where everything
    // was disabled, and pulling them back from wherever they got to is the
    // same bug pointing the other way (the rule every action row shares:
    // settledFocusIsFree in use-server-action.ts).
    if (!settledFocusIsFree(control)) return;
    // A delete that worked removed the row its button was in, so the
    // initiating control is no longer in the document. The list's label is
    // the node that survives every delete, sits directly above the list, and
    // is where the next Tab carries on from: the developer stays in the
    // panel they were operating rather than starting again from the top of
    // the page, which is the complaint #430 is about.
    (control.isConnected ? control : listLabel.current)?.focus();
  }, [isPending]);

  // Every one of these three is a server setting the radio group and switch
  // only mirror: a reset, or a mode change made on another tab, revalidates
  // this page and the controls must show what the proxy will actually do.
  // Reconciled during render, not in an effect (`sidebar.tsx` does the same).
  const nextSeeded = `${mode}\0${strict}\0${session ?? ""}`;
  const [seeded, setSeeded] = useState(nextSeeded);
  if (nextSeeded !== seeded) {
    setSeeded(nextSeeded);
    setCurrent(mode);
    setStrictOn(strict);
    setOpenSession(session);
  }

  const unavailable = (candidate: CassetteMode): string | null => {
    if (candidate === "record" && offline) {
      return `Set ${MODE_CONTROL_LABEL} to ${MODE_LABEL.sandbox} to record.`;
    }
    if (candidate === "replay" && !offline) {
      return `Set ${MODE_CONTROL_LABEL} to ${MODE_LABEL.offline} to replay.`;
    }
    return null;
  };

  const visible = cassettes.filter((c) => !deleted.includes(c.name));

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900 divide-y divide-zinc-800">
      {/* Mode */}
      <fieldset className="px-4 py-4">
        <legend className="text-xs font-medium text-zinc-300">
          Cassette mode
        </legend>
        <div className="mt-2 flex flex-col gap-2">
          {CASSETTE_MODES.map((candidate) => {
            const reason = unavailable(candidate);
            return (
              <label
                key={candidate}
                className={`flex items-start gap-2.5 rounded-md border px-3 py-2.5 ${
                  current === candidate
                    ? "border-violet-900/50 bg-violet-950/20"
                    : "border-zinc-800 bg-zinc-900"
                } ${reason ? "opacity-50" : "cursor-pointer"}`}
              >
                <input
                  type="radio"
                  name="cassette-mode"
                  value={candidate}
                  checked={current === candidate}
                  disabled={!!reason || isPending}
                  aria-describedby={
                    failure?.control === "mode" ? MODE_ERROR_ID : undefined
                  }
                  onChange={(event) => {
                    const previous = current;
                    initiator.current = event.currentTarget;
                    setCurrent(candidate);
                    setFailure(null);
                    setSettled("");
                    modeChange.run(() => updateCassetteMode(candidate), {
                      onSuccess: (result) => {
                        setOpenSession(result.session ?? null);
                        setSettled(
                          `Cassette mode is ${MODE_COPY[candidate].label}.`,
                        );
                      },
                      onError: (message) => {
                        setCurrent(previous);
                        setFailure({ control: "mode", message });
                      },
                    });
                  }}
                  className="mt-0.5 accent-violet-500"
                />
                <span>
                  <span className="text-xs font-medium text-zinc-200">
                    {MODE_COPY[candidate].label}
                  </span>
                  <span className="mt-0.5 block text-xs text-zinc-400">
                    {MODE_COPY[candidate].description}
                    {reason ? ` ${reason}` : ""}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
        {current === "record" && openSession && (
          <p className="mt-2 text-xs text-violet-300">
            Recording to{" "}
            <span className="font-mono text-zinc-300">{openSession}</span>.
            Switching to Off closes it.
          </p>
        )}
        {failure?.control === "mode" && (
          <InlineError role="alert" id={MODE_ERROR_ID}>
            {failure.message}
          </InlineError>
        )}
      </fieldset>

      {/* Strict replay */}
      <div className="px-4 py-4">
        <label className="flex items-start justify-between gap-4">
          <span>
            <span className="text-xs font-medium text-zinc-300">
              Strict replay
            </span>
            <span className="mt-0.5 block text-xs text-zinc-400">
              Answer an unrecorded call with{" "}
              <span className="font-mono">
                599 PAYPAL_EMULATOR_CASSETTE_MISS
              </span>{" "}
              instead of falling through to the emulator: what a CI run wants,
              so a missing recording fails loudly.
            </span>
          </span>
          <input
            type="checkbox"
            checked={strictOn}
            disabled={isPending}
            aria-describedby={
              failure?.control === "strict" ? STRICT_ERROR_ID : undefined
            }
            onChange={(event) => {
              const next = event.target.checked;
              initiator.current = event.currentTarget;
              setStrictOn(next);
              setFailure(null);
              setSettled("");
              strictChange.run(() => updateCassetteStrict(next), {
                onSuccess: () =>
                  setSettled(`Strict replay is ${next ? "on" : "off"}.`),
                onError: (message) => {
                  setStrictOn(!next);
                  setFailure({ control: "strict", message });
                },
              });
            }}
            className="mt-0.5 flex-shrink-0 accent-violet-500"
          />
        </label>
        {failure?.control === "strict" && (
          <InlineError role="alert" id={STRICT_ERROR_ID}>
            {failure.message}
          </InlineError>
        )}
      </div>

      {/* Cassettes on disk */}
      <div className="px-4 py-4">
        <p
          ref={listLabel}
          id={CASSETTE_LIST_LABEL_ID}
          tabIndex={-1}
          className="text-xs font-medium text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
        >
          Cassettes
        </p>
        {visible.length === 0 ? (
          <p className="mt-0.5 text-xs text-zinc-400">
            None yet: record a sandbox session to write one.
          </p>
        ) : (
          // Named by the same paragraph a delete hands focus to, so the
          // landing spot is the name of the thing the next Tab enters rather
          // than a paragraph in front of an unnamed list.
          <ul
            aria-labelledby={CASSETTE_LIST_LABEL_ID}
            className="mt-2 flex flex-col gap-1.5"
          >
            {visible.map((cassette) => (
              <li
                key={cassette.name}
                className="flex items-center justify-between gap-3 rounded border border-zinc-800 bg-zinc-950/40 px-3 py-2"
              >
                <span className="min-w-0">
                  <span className="block truncate font-mono text-[11px] text-zinc-300">
                    {cassette.name}
                  </span>
                  {cassette.status === "readable" ? (
                    <span className="mt-0.5 block text-[11px] text-zinc-400">
                      {cassette.entries}{" "}
                      {cassette.entries === 1 ? "exchange" : "exchanges"} ·{" "}
                      {Math.max(1, Math.round(cassette.bytes / 1024))} KB ·{" "}
                      {cassette.environment}
                    </span>
                  ) : (
                    // An entry PayPal Emulator could not read, where a healthy
                    // cassette shows its size (#254). The word carries the
                    // meaning rather than the color, and no field is filled
                    // with a dash: a dangling symlink has no exchange count
                    // and no size, so it says so in words. The sentence is
                    // what happened, what it cost, and the one thing that
                    // fixes it, because the next step here is deleting this
                    // named file. The Delete control below is the same one a
                    // readable cassette carries: naming the entry without it
                    // would be pointing at a problem the panel still could
                    // not solve.
                    <span className="mt-0.5 block text-[11px] text-amber-300">
                      Unreadable: {cassette.reason}. Replay skips it, so delete
                      it to clear the list.
                    </span>
                  )}
                </span>
                <Button
                  variant="danger"
                  size="sm"
                  disabled={isPending}
                  aria-describedby={
                    failure?.control === "delete" &&
                    failure.cassette === cassette.name
                      ? DELETE_ERROR_ID
                      : undefined
                  }
                  onClick={(event) => {
                    initiator.current = event.currentTarget;
                    setFailure(null);
                    setSettled("");
                    removal.run(() => removeCassette(cassette.name), {
                      onSuccess: () => {
                        setDeleted((names) => [...names, cassette.name]);
                        setSettled(
                          cassette.status === "readable"
                            ? `Deleted cassette ${cassette.name}.`
                            : `Deleted unreadable entry ${cassette.name}.`,
                        );
                      },
                      onError: (message) =>
                        setFailure({
                          control: "delete",
                          cassette: cassette.name,
                          message,
                        }),
                    });
                  }}
                >
                  Delete
                </Button>
              </li>
            ))}
          </ul>
        )}
        {failure?.control === "delete" && (
          <InlineError role="alert" id={DELETE_ERROR_ID}>
            {failure.message}
          </InlineError>
        )}
      </div>
      {/* Mounted outside the three sections, so it is the same DOM node
          whatever the list is doing: a live region that arrives already
          holding its text is not reliably announced, and a delete's receipt
          has to outlive the row whose button asked for it (the finding on
          the journey recorder's silent region). Last child rather than
          first, so the panel's `divide-y` does not draw a rule above the
          mode fieldset. */}
      <p aria-live="polite" role="status" className="sr-only">
        {settled}
      </p>
    </div>
  );
}
