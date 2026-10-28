"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  formatElapsed,
  JourneyTrace,
  TONE_CLASSES,
} from "@/components/dashboard/journey-visuals";
import { StatusChip } from "@/components/dashboard/journey-status-chip";
import {
  attentionStep,
  completedCount,
  failedStep,
  JOURNEY_MODE_LABEL,
  settledCount,
  sourceFor,
  type ChipState,
  type Journey,
  type JourneyEvent,
  type JourneyMode,
  type JourneySourceId,
  type JourneyStep,
  type JourneyStepId,
  type Source,
  type Tone,
} from "@/lib/journey-model";
import {
  EvidenceBlock,
  HelpBlock,
  JourneyBanner,
  JourneyPageHeader,
  JourneyPanel,
  JourneySessionLine,
  JourneyStepper,
  STATE_COPY,
  stepChipState,
  TONE_NOTE,
  type StepperCell,
} from "@/components/dashboard/journey-shell";
import {
  discardRecordingAction,
  keepSeparateAction,
  saveRecordingAction,
  startRecordingAction,
  switchFocusAction,
} from "@/app/actions/journey-recording";
import { Button, ButtonLink } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { useServerAction } from "@/components/ui/use-server-action";
import { cn } from "@/lib/cn";

/**
 * The guided recording session for issue #444: PayPal Emulator watching its own proxy
 * and checking each step off from the evidence it recorded.
 *
 * Every fact on this page is a projection of recorded evidence.
 * `lib/journey-store.ts` reads the calls, deliveries and resource state that
 * carry the open session's recording id, `lib/journey-model.ts` projects them
 * into the `Journey` handed in as a prop, and this file paints it. There is no
 * client-side derivation of a step's state, because the list, the guide and
 * the saved journey would then hold three answers to one question.
 *
 * Three decisions the projection encodes, which this page only has to honor:
 *
 *   EVERY STEP IS SETTLED BY EVIDENCE OR NOT AT ALL. A step names the trace
 *   row that settled it (`focusEvent`), so selecting a step selects the
 *   recorded call behind it, and a step with nothing behind it highlights
 *   nothing rather than a guess.
 *
 *   WAITING NEVER DECAYS INTO FAILURE. A webhook that has not arrived stays
 *   "waiting" with delivery help, and the guide offers "Save journey" rather
 *   than inventing a verdict. No timer on this page can change a step.
 *
 *   SOURCE AND COVERAGE TRAVEL TOGETHER. The example store and Test Lab are
 *   labeled on the session line, on the trace, and on the saved journey, and
 *   both say what they do not prove.
 *
 * It needs no subscription of its own to stay live. The proxy emits REFRESH_UI
 * after each recorded call (app/api/paypal/[...path]/route.ts), the header's
 * single EventSource debounces that into `router.refresh()`, and the dashboard
 * layout is force-dynamic: a step flips because the server correlated recorded
 * evidence, which is the only thing that is allowed to flip it.
 *
 * The header row, session line, banner, stepper, evidence and help blocks are
 * exported because the saved journey (components/dashboard/journey-detail.tsx)
 * renders the same shapes. A recorded journey being read back must not look
 * like a different product from the one that recorded it.
 */

/** What a failed session control says, in the house error voice. */
const START_FAILED =
  "PayPal Emulator could not start the recording. Nothing is being recorded yet, so " +
  "no evidence was lost. Check that PayPal Emulator is still running, then start " +
  "recording again.";

const SAVE_FAILED =
  "PayPal Emulator could not save this journey. The recording is still open and still " +
  "collecting evidence, so nothing was lost. Save it again.";

const DISCARD_FAILED =
  "PayPal Emulator could not discard this recording. It is still open and still " +
  "collecting evidence. Try discarding it again, or save it instead.";

const FOCUS_FAILED =
  "PayPal Emulator could not record that choice. This recording still follows the " +
  "checkout it started with, and the other checkout is untouched. Choose " +
  "again.";

/**
 * The one state this page must never paint quietly.
 *
 * `Journey.steps` is empty for any root that is not an order (#356), and a
 * recording's root is always its order: the create-order call the session
 * recorded is what opens the story. So the projection always hands this page
 * the six-step guide, and a session that arrives without one is a bug in the
 * store rather than a journey to draw. Drawn anyway, it is an empty stepper
 * band over a live region counting "0 of 0 steps checked", which reads as a
 * page that is working and has recorded nothing.
 */
const NO_GUIDE =
  "PayPal Emulator cannot show the checkout guide for this recording, because the " +
  "recording has no checkout at its root. Nothing was lost: the session is " +
  "still open and every call is still being recorded. Open the journeys " +
  "list to read what it has recorded so far.";

/**
 * A settled step reads what happened, the evidence that says so, and exactly
 * one link to the record behind it. "Why this step matters" stays on a step
 * that has not settled, where it says why the wait is worth having; on a
 * completed step it was 30 words between the developer and the evidence, and
 * on the failed one it pushed the repair below the fold (review finding 4).
 */
export function StepPanel({
  step,
  chipState,
  position,
  total,
  happened,
  shares,
}: {
  step: JourneyStep;
  /** "waiting-later" where the recording has not reached this step yet, so
      the panel and the stepper cell say the same thing. */
  chipState: ChipState;
  position: number;
  total: number;
  /** One sentence naming what the evidence behind a settled step shows. */
  happened?: string;
  /** The idempotency key the settling call shared with its retry, where it
      shared one. */
  shares?: JourneyEvent["sharesRequestId"];
}) {
  const failure = step.state === "failed" ? step.failure : undefined;
  const evidence = failure ? failure.evidence : step.evidence;
  const settled = step.state === "completed" || step.state === "failed";

  return (
    <JourneyPanel
      className="h-full"
      eyebrow={`Step ${position} of ${total}`}
      title={step.title}
      aside={<StatusChip state={chipState} />}
    >
      {failure ? (
        <HelpBlock help={failure} tone="red" actionAfterSteps />
      ) : null}
      {settled && !failure && happened ? (
        <p className="text-[13px] leading-5 text-zinc-300">{happened}</p>
      ) : null}
      {!settled && step.pending ? (
        <HelpBlock help={step.pending} tone={STATE_COPY[step.state].tone} />
      ) : null}
      {settled && evidence ? (
        <EvidenceBlock
          evidence={evidence}
          hideRecord={Boolean(failure?.action)}
          {...(shares ? { shares } : {})}
        />
      ) : null}
      {!settled ? (
        <div
          className={cn("rounded-lg border-l-[3px] px-3 py-2", TONE_NOTE.blue)}
        >
          <p className="text-[13px] font-semibold">Why this step matters</p>
          <p className="mt-1 text-[13px] leading-5">{step.why}</p>
        </div>
      ) : null}
    </JourneyPanel>
  );
}

function SourceChooser({
  sources,
  sourceId,
  mode,
  onSource,
  onStart,
  pending,
  error,
  focusOnMount,
}: {
  sources: readonly Source[];
  sourceId: JourneySourceId;
  /** The API target a session opened now would record against. */
  mode: JourneyMode;
  onSource: (id: JourneySourceId) => void;
  onStart: () => void;
  /** True while the start action is in flight, so it cannot be sent twice. */
  pending: boolean;
  /** What went wrong starting the last recording, in the flow of the panel. */
  error: string | null;
  /** True when the chooser is back because a recording was discarded, so
      focus lands on the chosen source rather than on the document body
      (review finding 3). */
  focusOnMount: boolean;
}) {
  const selectedRef = useRef<HTMLInputElement | null>(null);
  const groupId = useId();
  useEffect(() => {
    if (focusOnMount) selectedRef.current?.focus();
  }, [focusOnMount]);

  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <fieldset>
        <legend className="text-sm font-semibold text-zinc-100">
          What should PayPal Emulator watch?
        </legend>
        <p className="mt-1 text-xs text-zinc-400">
          Only the first option proves your own checkout UI. The other two are
          labeled for what they are wherever they appear.
        </p>
        <div className="mt-4 grid gap-3 lg:grid-cols-3">
          {sources.map((source) => {
            const selected = source.id === sourceId;
            /* The label wraps the whole card, so left to itself each radio's
               name is the label, the recommendation, the coverage claim and
               the description read together: about fifty words, three times
               over when arrowing through the group. Naming the input from the
               source label alone makes the name "Example store", and the
               description carries the rest. The coverage claim is part of
               that description rather than part of the name: #444 requires it
               to travel with the source everywhere the source appears, and a
               claim that only exists as visible text does not reach a screen
               reader arrowing the group. */
            const labelId = `${groupId}-${source.id}-label`;
            const coverageId = `${groupId}-${source.id}-coverage`;
            const descId = `${groupId}-${source.id}-desc`;
            return (
              <label
                key={source.id}
                className={cn(
                  "flex cursor-pointer flex-col gap-2 rounded-xl border p-3 transition-colors",
                  selected
                    ? "border-blue-700 bg-blue-950/20"
                    : "border-zinc-800 bg-zinc-950 hover:border-zinc-700",
                )}
              >
                <span className="flex items-start gap-2">
                  <input
                    ref={selected ? selectedRef : null}
                    type="radio"
                    name="journey-source"
                    value={source.id}
                    checked={selected}
                    onChange={() => onSource(source.id)}
                    aria-labelledby={labelId}
                    aria-describedby={`${coverageId} ${descId}`}
                    className="mt-0.5 accent-blue-500"
                  />
                  <span className="min-w-0">
                    <span
                      id={labelId}
                      className="block text-xs font-semibold text-zinc-100"
                    >
                      {source.label}
                    </span>
                    <span className="mt-0.5 block text-xs text-zinc-400">
                      {source.recommendation}
                    </span>
                  </span>
                </span>
                <span
                  id={coverageId}
                  className={cn(
                    "inline-flex w-fit rounded border px-1.5 py-0.5 text-xs",
                    TONE_CLASSES[source.coverageTone],
                  )}
                >
                  {source.coverage}
                </span>
                <span id={descId} className="text-xs leading-5 text-zinc-400">
                  {source.description}
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 pt-4">
        {/* The target is read on the server as the page renders, so the
            sentence names what a session opened now would actually record
            against rather than describing the setting in the abstract. */}
        <p className="text-xs text-zinc-400">
          {mode === "offline"
            ? "PayPal Emulator will record against the local emulator, which can complete every step including approval and its generated webhook."
            : "PayPal Emulator will record against the PayPal sandbox, where delivery is asynchronous: the guide keeps a missing step visible instead of inventing it."}
        </p>
        <div className="flex items-center gap-2">
          <ButtonLink href="/dashboard/journeys" variant="ghost" size="md">
            Back to journeys
          </ButtonLink>
          <Button
            variant="primary"
            size="md"
            onClick={onStart}
            disabled={pending}
          >
            {pending ? "Starting recording…" : "Start recording"}
          </Button>
        </div>
      </div>
      {error ? <InlineError role="alert">{error}</InlineError> : null}
    </section>
  );
}

export function JourneyRecording({
  journey,
  sources,
  mode,
  initialSource,
}: {
  /** The open session, or null when there is none and a source is chosen. */
  journey: Journey | null;
  sources: readonly Source[];
  /** PayPal Emulator's current API target, for the chooser: a journey carries its own. */
  mode: JourneyMode;
  /** The source the chooser opens on, resolved from ?source= on the server by
      the record page rather than read from useSearchParams here: the route is
      force-dynamic, so the first paint already carries it. */
  initialSource: JourneySourceId;
}) {
  const router = useRouter();
  const [sourceId, setSourceId] = useState<JourneySourceId>(initialSource);
  /* The developer's own step choice. It holds until the next piece of
     evidence lands, and then selection goes back to following the work
     (review finding 1). */
  const [pick, setPick] = useState<JourneyStepId | null>(null);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  /* Set the moment a journey is saved: the page is on its way to the saved
     journey, and the control must not send a second save behind it. */
  const [leaving, setLeaving] = useState(false);
  /* What the live region says after an action that replaces the page around
     the developer. Empty means the count line speaks instead. */
  const [notice, setNotice] = useState("");
  const discardRef = useRef<HTMLButtonElement | null>(null);
  const keepRef = useRef<HTMLButtonElement | null>(null);
  const confirmOpened = useRef(false);
  /* The alertdialog that confirms a discard names itself by its prompt. */
  const discardPromptId = useId();

  const start = useServerAction({ fallbackError: START_FAILED });
  const save = useServerAction({ fallbackError: SAVE_FAILED });
  const discard = useServerAction({ fallbackError: DISCARD_FAILED });
  const focus = useServerAction({ fallbackError: FOCUS_FAILED });

  const steps = journey?.steps ?? [];
  /* Selection follows the evidence, so the pick is dropped when a step
     settles or when a different session is open. Done during render, which is
     React's own way to reset state from changed props: the same pattern as
     components/layout/activity-feed.tsx. */
  const serverKey = journey ? `${journey.id}:${settledCount(steps)}` : "none";
  const [pickKey, setPickKey] = useState(serverKey);
  if (pickKey !== serverKey) {
    setPickKey(serverKey);
    setPick(null);
  }

  /* Closing the confirm returns focus to the control that opened it, and
     opening it moves focus to the safe answer: a two-step confirm that drops
     focus on the body is the bug it was added to fix (review finding 3). */
  useEffect(() => {
    if (confirmingDiscard) {
      confirmOpened.current = true;
      keepRef.current?.focus();
      return;
    }
    if (!confirmOpened.current) return;
    confirmOpened.current = false;
    discardRef.current?.focus();
  }, [confirmingDiscard]);

  function startRecording() {
    setNotice("");
    start.run(() => startRecordingAction(sourceId), {
      onSuccess: () => {
        setConfirmingDiscard(false);
        /* Without the query the next reload opens the session rather than the
           chooser it came from. */
        router.push("/dashboard/journeys/record");
      },
    });
  }

  function saveJourney(id: string) {
    save.run(() => saveRecordingAction(id), {
      onSuccess: () => {
        setLeaving(true);
        /* The journey is the record now, so the developer lands on it rather
           than on a confirmation screen that repeats what the journey already
           says (review finding 2). */
        router.push(`/dashboard/journeys/${id}?saved=1`);
      },
    });
  }

  /* The way out that is not a save. Without it an open session is a trap: the
     session is server state, so a developer who started a recording would
     never see the entry actions again, in this tab or any other. It discards
     recorded evidence, so it asks first. */
  function discardRecording(id: string, recordedCount: number) {
    const lost =
      recordedCount === 0
        ? "Nothing had been recorded."
        : recordedCount === 1
          ? "Its 1 recorded event was not kept."
          : `Its ${recordedCount} recorded events were not kept.`;
    discard.run(() => discardRecordingAction(id), {
      onSuccess: () => {
        setConfirmingDiscard(false);
        setNotice(
          `Recording discarded. ${lost} Choose a source to record another journey.`,
        );
      },
    });
  }

  let liveText = notice;
  let body: ReactNode;

  if (!journey) {
    body = (
      <>
        <JourneyPageHeader title="Record a journey" />
        <p className="mt-3 max-w-3xl text-[13px] leading-5 text-zinc-400">
          A live recording session: PayPal Emulator watches its own activity and
          checks each step off from the evidence it recorded, so the guide never
          asks you to confirm what it cannot see.
        </p>
        <div className="mt-4">
          <SourceChooser
            sources={sources}
            sourceId={sourceId}
            mode={mode}
            onSource={setSourceId}
            onStart={startRecording}
            pending={start.isPending}
            error={start.error}
            focusOnMount={notice !== ""}
          />
        </div>
      </>
    );
  } else if (steps.length === 0) {
    body = (
      <>
        <JourneyPageHeader title="Record a journey" />
        <InlineError role="alert">{NO_GUIDE}</InlineError>
        <div className="mt-3">
          <ButtonLink href="/dashboard/journeys" variant="primary" size="md">
            Go to journeys
          </ButtonLink>
        </div>
      </>
    );
  } else {
    const source = sourceFor(journey.source);
    const total = steps.length;
    const checked = completedCount(steps);
    const failedCount = steps.filter((step) => step.state === "failed").length;
    const failed = failedStep(steps);
    const waitingIndex = steps.findIndex((step) => step.state === "waiting");
    const waitingStep = waitingIndex === -1 ? undefined : steps[waitingIndex];
    const settledAll = waitingIndex === -1;
    const pickedIndex = pick ? steps.findIndex((step) => step.id === pick) : -1;
    const selectedIndex =
      pickedIndex !== -1 ? pickedIndex : attentionStep(steps);
    const selectedStep = steps[selectedIndex];
    /* The trace row the selected step points at, or -1 when its evidence has
       not arrived: a waiting step highlights nothing rather than a guess. */
    const focusIndex = selectedStep?.focusEvent ?? -1;
    /* What happened, in the words of the event that settled the step. */
    const settlingEvent =
      focusIndex === -1 ? undefined : journey.events[focusIndex];
    const selectedKinds = new Set(
      (settlingEvent?.touches ?? []).map((touch) => touch.kind),
    );
    const lastEvent = journey.events.at(-1);
    const elapsedMs = lastEvent
      ? lastEvent.at + (lastEvent.durationMs ?? 0)
      : 0;
    const recordedCount = journey.events.length;
    const discardPrompt =
      recordedCount === 0
        ? "Discard this recording? Nothing has been recorded yet."
        : recordedCount === 1
          ? "Discard this recording? Its 1 recorded event will not be kept."
          : `Discard this recording? Its ${recordedCount} recorded events will not be kept.`;
    /* The word says what the session is doing and the count says how far it
       got: "Recording, idle" read as a contradiction once every step had
       settled (review finding 18). A settled recording with a failure in it
       says so here, because "Settled" in green 60px above a red failure was
       the loudest disagreement on the page (review finding 6). */
    const settledFailure = settledAll && failed !== undefined;
    const status = settledFailure
      ? "Settled with a failure"
      : settledAll
        ? "Settled"
        : "Waiting for activity";
    const statusTone: Tone = settledFailure
      ? "red"
      : settledAll
        ? "green"
        : "blue";
    const stepperCells: StepperCell[] = steps.map((step, index) => ({
      id: step.id,
      title: step.title,
      chip: {
        state: stepChipState(step.state, index === waitingIndex),
        label: STATE_COPY[step.state].label,
      },
    }));
    /* One of the two checkouts the session recorded a create-order call for.
       Never merged into this story: the developer says which one this journey
       follows, and the other keeps its own evidence. */
    const otherRoot = journey.otherRoots[0];
    /* One region for every failure a session control can report, so a refused
       save or discard is announced rather than left to the button's own look. */
    const sessionError = save.error ?? discard.error ?? focus.error;

    const selectTraceRow = (index: number) => {
      const step = steps.find((candidate) => candidate.focusEvent === index);
      if (step) setPick(step.id);
    };

    /* The stepper hands back a cell id as a string, so the pick is the step
       that OWNS that id rather than an assertion about it. */
    const selectStep = (id: string) => {
      const step = steps.find((candidate) => candidate.id === id);
      if (step) setPick(step.id);
    };

    const headerControls = confirmingDiscard ? (
      <div
        /* A question with controls, not an error: alertdialog names itself by
           its prompt, and the focus move plus the Escape handler below give it
           the rest of the dialog contract. role="alert" here would speak as
           assertively as a failure, which the house voice reserves for one. */
        role="alertdialog"
        aria-labelledby={discardPromptId}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.stopPropagation();
          setConfirmingDiscard(false);
        }}
        className="flex flex-wrap items-center justify-end gap-2 rounded-lg border border-amber-800/70 bg-amber-950/20 px-2 py-1"
      >
        <p id={discardPromptId} className="text-xs leading-4 text-amber-100">
          {discardPrompt}
        </p>
        <Button
          variant="danger"
          size="md"
          className="h-7"
          onClick={() => discardRecording(journey.id, recordedCount)}
          disabled={discard.isPending}
        >
          {discard.isPending ? "Discarding recording…" : "Discard recording"}
        </Button>
        <Button
          ref={keepRef}
          variant="ghost"
          size="md"
          className="h-7 border border-amber-800/70"
          onClick={() => setConfirmingDiscard(false)}
        >
          Keep recording
        </Button>
      </div>
    ) : (
      <>
        <Button
          ref={discardRef}
          variant="ghost"
          size="md"
          className="h-8 border border-zinc-700"
          onClick={() => setConfirmingDiscard(true)}
        >
          Discard recording
        </Button>
        <Button
          variant="primary"
          size="md"
          className="h-8"
          onClick={() => saveJourney(journey.id)}
          disabled={save.isPending || leaving}
        >
          {save.isPending || leaving ? "Saving journey…" : "Save journey"}
        </Button>
      </>
    );

    /* One banner slot, one banner. In order: the question that has controls
       and no answer yet, then the verdict once nothing is waiting. Three
       stacked cards used to push the stage down by 150px, and a green
       "Settled" pill sat 60px above a red failure (review findings 4 and 6). */
    const banner = otherRoot ? (
      <JourneyBanner tone="amber" role="status">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <p className="min-w-0">
            A second create order request arrived and does not name this
            recording&apos;s order, so PayPal Emulator keeps following this
            checkout. Neither checkout borrows evidence from the other.
          </p>
          <span className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              variant="default"
              size="md"
              disabled={focus.isPending}
              onClick={() =>
                focus.run(() =>
                  switchFocusAction(journey.id, otherRoot.orderId),
                )
              }
            >
              Switch focus to the new checkout
            </Button>
            <Button
              variant="ghost"
              size="md"
              className="border border-amber-800/70"
              disabled={focus.isPending}
              onClick={() =>
                focus.run(() =>
                  keepSeparateAction(journey.id, otherRoot.orderId),
                )
              }
            >
              Keep it as a separate journey
            </Button>
          </span>
        </div>
      </JourneyBanner>
    ) : settledAll ? (
      <JourneyBanner tone={failed ? "red" : "green"}>
        {/* "Every step is checked" may not be true of a settled recording: a
            step nothing was configured to observe, and one nothing made due,
            are settled without being checked. Claiming otherwise here is the
            exact claim #444 exists to stop. */}
        {failed
          ? `Every step is settled and step ${failed.position} of ${total} failed: ${failed.title}. Save the journey to keep the failure and its evidence.`
          : checked === total
            ? "Every step is checked from recorded evidence. Save the journey to keep it as history."
            : `Nothing is waiting: ${checked} of ${total} steps are checked from recorded evidence, and the rest could not be observed in this recording. Save the journey to keep it as history.`}
      </JourneyBanner>
    ) : null;

    /* Plain facts, in the order a developer asks them: which session, recorded
       from where, against what, and what that proves. */
    const sessionFacts: ReactNode[] = [
      <span key="session" className="font-mono">
        {journey.recordingId}
      </span>,
      source.badge,
      JOURNEY_MODE_LABEL[journey.mode],
      <span key="coverage" className="text-zinc-300">
        {source.coverage}
      </span>,
    ];

    liveText =
      notice ||
      `${checked} of ${total} steps checked. ${
        waitingStep
          ? `Waiting for ${waitingStep.title}.`
          : "No step is waiting."
      }`;

    body = (
      <>
        <JourneyPageHeader title="Record a journey" controls={headerControls} />

        {sessionError ? (
          <InlineError role="alert">{sessionError}</InlineError>
        ) : null}

        <div className="mt-3">
          <JourneySessionLine
            status={{
              label: status,
              tone: statusTone,
              pulsing: waitingIndex !== -1,
              failed: settledFailure,
            }}
            facts={sessionFacts}
            right={
              <>
                <span className="text-[13px] font-semibold tabular-nums text-zinc-100">
                  {checked} of {total} steps checked
                  {failedCount > 0 ? `, ${failedCount} failed` : ""}
                </span>
                {/* Only shown once a call has been recorded, and labeled when
                    it is: "69.6 s" alone read as a stat with no subject. */}
                {recordedCount > 0 ? (
                  <>
                    <span aria-hidden className="text-zinc-600">
                      ·
                    </span>
                    <span className="text-xs tabular-nums text-zinc-400">
                      Elapsed {formatElapsed(elapsedMs)}
                    </span>
                  </>
                ) : null}
              </>
            }
          />
        </div>

        <div className="mt-4">
          <JourneyStepper
            cells={stepperCells}
            selectedId={selectedStep?.id ?? ""}
            onSelect={selectStep}
            label="Checkout guide"
            description="Each step is checked from recorded evidence. Nothing here can be marked done by hand."
          />
        </div>

        {banner ? <div className="mt-4">{banner}</div> : null}

        {/* The stage: the trace, then the step it selected. Both exactly as
            tall as the viewport allows, so the repair for a rejected capture
            is read without scrolling a box inside a scrolling page (review
            findings 1 and 4). The buyer's screen stays on the saved journey,
            where it is the only way to see it, and the resource map is the
            trace's own footer now. */}
        <div className="mt-4 grid min-w-0 gap-4 lg:h-[clamp(504px,calc(100vh_-_396px),760px)] lg:grid-cols-[minmax(0,1fr)_21rem] lg:grid-rows-[minmax(0,1fr)] 2xl:grid-cols-[minmax(0,1fr)_23rem]">
          <JourneyTrace
            events={journey.events}
            selectedIndex={focusIndex}
            selectedKinds={selectedKinds}
            onSelect={selectTraceRow}
            caption={`${source.recordedFrom} through PayPal Emulator's proxy. Matched on explicit recorded values only.`}
            emptyLabel={`Nothing recorded yet. ${source.firstRequest} through PayPal Emulator's proxy starts this trace.`}
            resources={journey.resources}
            onSelectResource={selectTraceRow}
            stageClassName="flex-1 min-h-0"
          />
          <aside
            aria-label="Selected step"
            className="flex min-h-0 min-w-0 flex-col"
          >
            {selectedStep ? (
              <StepPanel
                key={selectedStep.id}
                step={selectedStep}
                chipState={stepChipState(
                  selectedStep.state,
                  selectedIndex === waitingIndex,
                )}
                position={selectedIndex + 1}
                total={total}
                {...(settlingEvent ? { happened: settlingEvent.summary } : {})}
                {...(settlingEvent?.sharesRequestId
                  ? { shares: settlingEvent.sharesRequestId }
                  : {})}
              />
            ) : null}
          </aside>
        </div>
      </>
    );
  }

  return (
    <div className="flex flex-col p-4 sm:p-6">
      {/* One live region, mounted above the branch so it is the same DOM node
          whether the chooser, the missing-guide notice or the live guide is
          showing. A region that arrives already holding its text is not
          reliably announced, so the node persists and only its text changes:
          a discard result reaches a screen reader even though the count line
          that carried it has gone (review finding on the silent live region). */}
      <p aria-live="polite" role="status" className="sr-only">
        {liveText}
      </p>
      {body}
    </div>
  );
}
