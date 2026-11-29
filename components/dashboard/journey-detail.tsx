"use client";

import { useEffect, useState, type ReactNode } from "react";
import {
  formatElapsed,
  JourneyTrace,
  Storefront,
} from "@/components/dashboard/journey-visuals";
import { StatusChip } from "@/components/dashboard/journey-status-chip";
import {
  attentionStep,
  completedCount,
  failedStep,
  JOURNEY_MODE_LABEL,
  outcomeChip,
  sourceFor,
  type ChipState,
  type EvidenceField,
  type EvidencePayload,
  type ExperienceState,
  type Journey,
  type JourneyEvent,
  type JourneyOutcome,
  type JourneySourceId,
  type JourneyStep,
  type PendingState,
  type StepEvidence,
  type StepHelp,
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
  type StepperCell,
} from "@/components/dashboard/journey-shell";
import { ButtonLink } from "@/components/ui/button";
import { fmtIsoLondon } from "@/lib/format";
import { DebugSessionExport } from "@/components/dashboard/debug-session-export";

/** Controls and scope copy shown only for a static illustrative reference. */
export interface IllustrativeJourneyPresentation {
  /** `null` when no PayPal Emulator surface can reproduce the reference deterministically. */
  action: { label: string; href: string } | null;
  actionDescription: string;
}

/**
 * One read-only journey for issues #444, #356 and #453. A saved journey reads
 * the developer's recorded history; an illustrative journey reads static
 * synthetic evidence and never claims a store row.
 *
 * Saved history is projected in lib/journey-model.ts from evidence stamped
 * with its recording id. Illustrative input uses the same immutable
 * presentation contract, but arrives from lib/journey-examples.ts and stays
 * outside persistence.
 *
 * Both wear the recording page's shape, because recorded and illustrative
 * evidence need the same inspector: the header row, session line, outcome
 * card, stepper, panel frame and stage all come from
 * components/dashboard/journey-shell.tsx rather than from a second copy here.
 *
 * Saved history is still allowed to differ in three deliberate ways:
 *
 *   IT IS WHERE SAVING LANDS. The record page saves and navigates here with
 *   ?saved=1 rather than showing a confirmation screen of its own, so the
 *   outcome card below is the only "journey saved" surface there is.
 *
 *   IT READS AS HISTORY. The trace comes first with the step that failed, or
 *   the one that stopped waiting, already selected. The step panel is past
 *   tense throughout, because this page has no control that could settle a
 *   step and so never tells a developer to press one.
 *
 *   IT KEEPS THE BUYER'S SCREEN. The live page cuts the customer experience
 *   to get the repair above the fold; here it is the only place the buyer's
 *   view of the journey can be seen, so it sits under the step panel, drawn
 *   from the last recorded event's own experience state and never invented.
 */

/** What a source leaves untested, said once on the journey it recorded. */
const SOURCE_NOTE: Record<JourneySourceId, string | null> = {
  app: null,
  example:
    "Recorded from the bundled example store, so it is kept as an example rather than as a recording of your own checkout.",
  testlab:
    "Test Lab drove these calls, so nothing in this journey exercises your own application UI.",
  unknown:
    "PayPal Emulator was not recording a session when these calls arrived, so this journey says what the records show and nothing about where the traffic came from.",
  illustrative: null,
};

/** The panel tone for a step that holds no evidence: one look per state. */
const PENDING_TONE: Record<PendingState, Tone> = {
  waiting: "blue",
  "not-configured": "amber",
  "not-expected": "zinc",
};

/* The banner tone travels with the outcome chip: an incomplete journey wears
   the quiet waiting-later chip, because a saved journey is never listening, so
   the card behind it is quiet too rather than amber (review finding 1).
   Complete and failed keep their green and red. */
const OUTCOME_TONE: Record<JourneyOutcome, Tone> = {
  complete: "green",
  failed: "red",
  incomplete: "zinc",
};

/** The buyer-visible state at the selected guide step, never the journey's
 * final state. A step with evidence uses that event's recorded experience;
 * steps without an event use the state their meaning requires. */
function experienceAtStep(
  step: JourneyStep,
  event: JourneyEvent | undefined,
): ExperienceState {
  if (step.id === "listening") return "checkout";
  if (step.id === "approved") return "approval";
  if (event) return event.experience;
  if (step.state === "failed") return "error";
  if (step.id === "order-created") return "connecting";
  return "processing";
}

/**
 * The page frame: the 32px header row with the h1 and the controls, then the
 * regions on a 16px rhythm.
 */
function JourneyPage({
  title,
  controls,
  children,
}: {
  title: string;
  controls: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-4 p-4 sm:p-6">
      <JourneyPageHeader title={title} controls={controls} />
      {children}
    </div>
  );
}

/** Back to the list: a navigation, so it keeps a link's weight. */
function BackToJourneys() {
  return (
    <ButtonLink
      href="/dashboard/journeys"
      variant="link"
      className="text-xs text-zinc-300 hover:text-zinc-100"
    >
      Back to journeys
    </ButtonLink>
  );
}

function IllustrativeBadge() {
  return (
    <span className="inline-flex shrink-0 items-center rounded border border-zinc-700 bg-zinc-800/60 px-1.5 py-0.5 text-xs text-zinc-300">
      Illustrative example
    </span>
  );
}

function DetailControls({
  illustrative,
}: {
  illustrative?: IllustrativeJourneyPresentation;
}) {
  return (
    <div className="flex items-center gap-3">
      {illustrative ? (
        illustrative.action ? (
          <ButtonLink
            href={illustrative.action.href}
            variant="default"
            size="md"
          >
            {illustrative.action.label}
          </ButtonLink>
        ) : null
      ) : (
        <ButtonLink
          href="/dashboard/journeys/record"
          variant="primary"
          size="md"
        >
          Record another
        </ButtonLink>
      )}
      <BackToJourneys />
    </div>
  );
}

function ReadOnlyProvenance({
  journey,
  actionDescription,
}: {
  journey: Journey;
  actionDescription?: string;
}) {
  const source = sourceFor(journey.source);
  if (journey.status === "illustrative") {
    return (
      <div className="space-y-1 text-xs leading-5 text-zinc-400">
        <p>{source.coverage}</p>
        {actionDescription ? <p>{actionDescription}</p> : null}
        <p>
          Read-only reference: viewing it never records, re-runs or edits it.
        </p>
      </div>
    );
  }
  const note = SOURCE_NOTE[journey.source];
  return (
    <p className="text-xs leading-5 text-zinc-400">
      Immutable history: nothing on this page records, re-runs, or edits it.
      {note ? ` ${note}` : ""}
    </p>
  );
}

/**
 * A step that never settled, explained in the past tense.
 *
 * The projection's pending help is written for the live recording page, where
 * the developer can still act: "Approve as your sandbox buyer", "Saving now
 * keeps this recording". None of those controls exist here, so the bullets
 * are replaced by what this recording itself says, and the honest reason the
 * wait was never turned into a failure.
 *
 * What survives verbatim is the repair help: the summary, the link to the
 * PayPal Emulator surface where the gap is fixed, and the line to configure. Those are
 * what a developer came for, and they lead away from this page rather than
 * pointing at a button it does not have.
 *
 * An inspected journey was never saved and never recorded: it is read from
 * the records PayPal Emulator holds each time the page opens, so its bullets
 * say what those records hold now rather than what a save captured.
 */
function savedPendingHelp(
  pending: NonNullable<JourneyStep["pending"]>,
  /** The recorded row the step points at, where it points at one at all. */
  settlingEvent: JourneyEvent | undefined,
  inspected: boolean,
): StepHelp {
  const steps: string[] =
    pending.state === "waiting"
      ? inspected
        ? [
            settlingEvent
              ? `What would settle it: a recorded match for this step. In the records PayPal Emulator holds, ${settlingEvent.evidenceLabel}.`
              : "What would settle it: a recorded match for this step, and no record PayPal Emulator holds is one.",
            "Waiting is not a failure: no timer decides against this step, so the journey shows the gap rather than inventing a verdict.",
          ]
        : [
            settlingEvent
              ? `What would have settled it: a recorded match for this step. When the journey was saved, ${settlingEvent.evidenceLabel}.`
              : "What would have settled it: a recorded match for this step. The recording was stopped before one arrived.",
            "Waiting never became a failure: no timer decided against this step, so the journey kept the wait rather than inventing a verdict.",
          ]
      : pending.state === "not-configured"
        ? [
            "Nothing was configured to settle this step, so no evidence for it could arrive in this recording.",
            "PayPal Emulator stored and showed every event either way, so nothing was lost while this was unset.",
          ]
        : [
            "Nothing in this journey made this step due, so it was never waiting and never failed.",
            "A journey that gets past the failure above is the one that exercises this step.",
          ];
  return {
    summary: pending.summary,
    ...(pending.action ? { action: pending.action } : {}),
    ...(pending.snippet ? { snippet: pending.snippet } : {}),
    steps,
  };
}

/**
 * The selected step of a saved journey: the same evidence and repair help the
 * live panel shows, in read-only copy.
 *
 * A step that never settled reads "Waiting when saved" rather than "Waiting",
 * because the record is immutable: nothing is still waiting on a page that
 * cannot record. An inspected journey was never saved, so its step reads
 * "Not recorded" instead (#1370). The four states stay four states; the
 * matching claim they all rest on is printed once, in the trace's footer,
 * rather than in every panel.
 */
function SavedStepPanel({
  step,
  chip,
  waitingLabel,
  inspected,
  position,
  total,
  settlingEvent,
}: {
  step: JourneyStep;
  chip: ChipState;
  waitingLabel: string;
  inspected: boolean;
  position: number;
  total: number;
  settlingEvent: JourneyEvent | undefined;
}) {
  const settled = step.state === "completed" || step.state === "failed";
  /* The idempotency key this step's own call shared with its retry, where it
     shared one: the evidence drawer prints it and links to the pair. */
  const shares = settlingEvent?.sharesRequestId;

  return (
    <JourneyPanel
      className="h-[504px]"
      eyebrow={`Step ${position} of ${total}`}
      title={step.title}
      aside={
        <StatusChip
          state={chip}
          label={
            step.state === "waiting"
              ? waitingLabel
              : STATE_COPY[step.state].label
          }
        />
      }
    >
      {step.state === "failed" && step.failure ? (
        <>
          <HelpBlock help={step.failure} tone="red" />
          <EvidenceBlock
            evidence={step.failure.evidence}
            {...(shares ? { shares } : {})}
          />
        </>
      ) : null}
      {step.state === "completed" && step.evidence ? (
        <EvidenceBlock
          evidence={step.evidence}
          {...(shares ? { shares } : {})}
        />
      ) : null}
      {!settled && step.pending ? (
        <HelpBlock
          help={savedPendingHelp(step.pending, settlingEvent, inspected)}
          tone={PENDING_TONE[step.pending.state]}
        />
      ) : null}
    </JourneyPanel>
  );
}

/**
 * A saved checkout journey: the six-step guide read back from the evidence
 * that settled it.
 *
 * Only a journey whose root is an order reaches this shape, because that is
 * the only root the guide describes (#356). Everything else lands in
 * `InspectedJourney` below, which is the same page without a checklist.
 */
function GuidedJourney({
  journey,
  arrived,
  illustrative,
}: {
  journey: Journey;
  /** True when the record page has just saved this journey and come here. */
  arrived: boolean;
  illustrative?: IllustrativeJourneyPresentation;
}) {
  const steps = journey.steps;
  const total = steps.length;
  const source = sourceFor(journey.source);
  const checked = completedCount(steps);
  const failed = failedStep(steps);
  const waitingIndex = steps.findIndex((step) => step.state === "waiting");
  const waitingCount = steps.filter((step) => step.state === "waiting").length;
  /* An inspected journey was never saved: "when saved" would date a save
     that did not happen (#1370). */
  const inspected = journey.status === "inspected";
  const waitingLabel = inspected ? "Not recorded" : "Waiting when saved";
  /* The outcome chip and its label come from the projection's one source
     (JourneyModel's outcomeChip), so "Incomplete: 5 of 6" here and on the list
     read from one object rather than two lookalikes (review finding 1). */
  const outcome = outcomeChip({
    outcome: journey.outcome,
    completedSteps: checked,
    totalSteps: total,
    ...(failed ? { failedPosition: failed.position } : {}),
  });

  /* One selection, two views of it: the recorded row and the guide step it
     settled. Holding them in one object is what keeps the trace and the
     stepper pointing at the same moment, including when a step holds no row
     at all (a step that was still waiting highlights nothing rather than a
     guess). */
  const [selection, setSelection] = useState<{ step: string; event: number }>(
    () => {
      const step = steps[attentionStep(steps)];
      return { step: step?.id ?? "", event: step?.focusEvent ?? -1 };
    },
  );
  /* "Saved." is announced from a region that mounts empty and takes its text
     on the next frame: a live region that arrives already holding its text is
     not reliably read, which is the case the announcement exists for (review
     finding on the silent live region). The frame callback is what makes the
     empty region a committed DOM node before the text lands in it, and it is
     also why the write is not a synchronous setState in the effect body. */
  const [savedNotice, setSavedNotice] = useState("");
  useEffect(() => {
    if (!arrived) return;
    const frame = requestAnimationFrame(() => setSavedNotice("Saved."));
    return () => cancelAnimationFrame(frame);
  }, [arrived]);

  function selectRow(index: number) {
    setSelection((previous) => ({
      event: index,
      step:
        steps.find((candidate) => candidate.focusEvent === index)?.id ??
        previous.step,
    }));
  }

  function selectStep(id: string) {
    const step = steps.find((candidate) => candidate.id === id);
    if (!step) return;
    setSelection({ step: id, event: step.focusEvent });
  }

  const selectedStep = steps.find((step) => step.id === selection.step);
  const selectedPosition = selectedStep ? steps.indexOf(selectedStep) + 1 : 0;
  const selectedKinds = new Set(
    (journey.events[selection.event]?.touches ?? []).map((touch) => touch.kind),
  );
  const selectedEvent = journey.events[selection.event];
  const selectedExperience = selectedStep
    ? experienceAtStep(selectedStep, selectedEvent)
    : "checkout";
  const cells: StepperCell[] = steps.map((step, index) => ({
    id: step.id,
    title: step.title,
    chip: {
      /* Only the step the recording stopped on is blue; the ones after it
         keep the same icon and word in zinc, so the four honesty states stay
         four and the eye still finds the one that mattered. */
      state: stepChipState(step.state, index === waitingIndex),
      label:
        step.state === "waiting" ? waitingLabel : STATE_COPY[step.state].label,
    },
  }));
  const labeling =
    journey.status === "illustrative"
      ? failed
        ? `This illustrative sequence fails at step ${failed.position} of ${total}: ${failed.title}. The definitive failure and its consequence stay visible.`
        : `This illustrative sequence reaches all ${total} steps and ends on the final accepted event.`
      : journey.outcome === "incomplete" && journey.stoppedAt
        ? inspected
          ? `It is labeled incomplete because no record PayPal Emulator holds settles step ${journey.stoppedAt.position} of ${total}: ${journey.stoppedAt.title}.`
          : `It is labeled incomplete because step ${journey.stoppedAt.position} of ${total} was still waiting when it was saved: ${journey.stoppedAt.title}.`
        : failed
          ? /* A failure outranks a wait in the outcome word, but a step
               that never settled is not a settled one, so the sentence
               counts them rather than saying every step settled (#1370). */
            waitingCount === 0
            ? `Every step settled and step ${failed.position} of ${total} failed: ${failed.title}. The failure and its evidence are kept rather than hidden.`
            : `Step ${failed.position} of ${total} failed: ${failed.title}, and ${waitingCount === 1 ? "1 other step was" : `${waitingCount} other steps were`} never settled by a record. The failure and its evidence are kept rather than hidden.`
          : checked === total
            ? `All ${total} steps were checked from recorded evidence.`
            : `${checked} of ${total} steps were checked from recorded evidence, and nothing was left waiting: the rest could not be observed in this recording.`;

  return (
    <JourneyPage
      title={journey.title}
      controls={<DetailControls illustrative={illustrative} />}
    >
      <p aria-live="polite" role="status" className="sr-only">
        {savedNotice}
      </p>

      <JourneySessionLine
        facts={[
          <span key="id" className="font-mono">
            {journey.id}
          </span>,
          journey.status === "illustrative" ? (
            <IllustrativeBadge key="source" />
          ) : (
            source.recordedFrom
          ),
          JOURNEY_MODE_LABEL[journey.mode],
          ...(journey.savedAt
            ? [
                <span key="saved">
                  Saved{" "}
                  <time dateTime={journey.savedAt}>
                    {fmtIsoLondon(journey.savedAt)}
                  </time>{" "}
                  Europe/London
                </span>,
              ]
            : []),
        ]}
        right={<StatusChip state={outcome.state} label={outcome.label} />}
      />

      {/* The banner slot: the outcome card, which is also the whole of the old
          save confirmation screen. It carries no role now: a card that mounts
          already holding "Saved." is not reliably announced, so the save is
          announced from the persistent live region above instead (finding 4). */}
      <JourneyBanner tone={OUTCOME_TONE[journey.outcome]}>
        {arrived ? "Saved. " : ""}
        {outcome.label}. {labeling}
      </JourneyBanner>

      <ReadOnlyProvenance
        journey={journey}
        actionDescription={illustrative?.actionDescription}
      />

      <JourneyStepper
        cells={cells}
        selectedId={selection.step}
        onSelect={selectStep}
        label="Checkout guide"
        description={
          journey.status === "illustrative"
            ? "Each step is deterministic synthetic reference data. Nothing on this page came from a recording."
            : "Each step was checked from recorded evidence. Nothing here was marked done by hand, and nothing on this page can change it."
        }
      />

      <p aria-live="polite" role="status" className="sr-only">
        {selectedStep
          ? `Showing step ${selectedPosition} of ${total}: ${selectedStep.title}.`
          : ""}
      </p>

      {/* The stage: the trace at full width with the step panel beside it, the
          same two columns the recording page uses. The buyer's screen is the
          one region the live page does not have, and it sits under the panel
          so the trace keeps the fold. */}
      <div className="grid min-w-0 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_21rem]">
        <JourneyTrace
          events={journey.events}
          selectedIndex={selection.event}
          selectedKinds={selectedKinds}
          onSelect={selectRow}
          caption={source.traceCaption}
          eventsLabel={
            journey.status === "illustrative"
              ? "Illustrative journey events"
              : "Recorded journey events"
          }
          emptyLabel="This journey was saved before any request reached PayPal Emulator's proxy, so it holds no trace."
          resources={journey.resources}
          onSelectResource={selectRow}
        />
        <div className="flex min-w-0 flex-col gap-4">
          {selectedStep ? (
            <SavedStepPanel
              key={selectedStep.id}
              step={selectedStep}
              chip={stepChipState(
                selectedStep.state,
                selectedPosition - 1 === waitingIndex,
              )}
              waitingLabel={waitingLabel}
              inspected={inspected}
              position={selectedPosition}
              total={total}
              settlingEvent={
                selectedStep.focusEvent === -1
                  ? undefined
                  : journey.events[selectedStep.focusEvent]
              }
            />
          ) : null}
          {source.hasBuyerScreen && selectedStep ? (
            <Storefront
              state={selectedExperience}
              stageLabel={`Step ${selectedPosition}: ${selectedStep.title}`}
              {...(journey.amount ? { amount: journey.amount } : {})}
              {...(journey.root ? { orderId: journey.root.id } : {})}
            />
          ) : (
            <p className="rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs leading-5 text-zinc-400">
              No buyer screen: Test Lab made these calls itself.
            </p>
          )}
        </div>
      </div>
      {illustrative ? null : <DebugSessionExport journeyId={journey.id} />}
    </JourneyPage>
  );
}

/**
 * What an inspected journey says where the guide's stepper would be.
 *
 * Verbatim, because it is the whole claim this page makes about itself: the
 * six-step guide is #444's CHECKOUT guide, and it would say nothing true
 * about a subscription, an invoice, a payout, a dispute or one delivery. It
 * is not an apology and not a missing feature: what #356 asks an inspector
 * for is the trace, the resource map and the evidence behind each call, and
 * that is the whole page below.
 */
const INSPECTED_NOTE =
  "Inspected from recorded evidence. The checkout guide belongs to a " +
  "recorded checkout, so this journey shows its trace, its resources and " +
  "its evidence instead.";

/**
 * The selected recorded call, read in the order #356 specifies: what it was,
 * what happened, the fields that matter with its status, then the request,
 * the response and anything that is neither.
 *
 * It is the step panel's job on a journey that has no steps, and it invents
 * nothing to do it: every field below is a value the `JourneyEvent` already
 * carries for the trace row that is drawn from the same object, and a part
 * the recording does not hold is absent rather than empty. An unanswered
 * call has no response, and that is a fact worth reading.
 */
function InspectedEventPanel({
  event,
  position,
  total,
}: {
  event: JourneyEvent;
  position: number;
  total: number;
}) {
  const fields: EvidenceField[] = [
    ...(event.request
      ? [
          {
            /* Not "Request": that word names the request PAYLOAD region
               below, and two rows called the same thing in one drawer is
               one thing to misread. */
            name: "Endpoint",
            value: `${event.request.method} ${event.request.path}`,
            mono: true,
          },
        ]
      : []),
    ...(event.detail ? [{ name: "Detail", value: event.detail }] : []),
    ...(event.status
      ? [
          {
            name: "Status",
            value: event.statusLabel
              ? `${event.status} ${event.statusLabel}`
              : event.status,
            mono: true,
          },
        ]
      : []),
    ...(event.durationMs
      ? [{ name: "Round trip", value: formatElapsed(event.durationMs) }]
      : []),
    { name: event.atLabel ?? "Recorded at", value: formatElapsed(event.at) },
    ...(event.note
      ? [{ name: "PayPal Emulator note", value: event.note }]
      : []),
  ];
  /* An empty object is not a payload: an absence row records that something
     did not happen and carries no body at all, and "{}" in a disclosure
     reads as a body that happened to be empty. */
  const payload: EvidencePayload = {
    ...(Object.keys(event.requestEvidence).length > 0
      ? { request: event.requestEvidence }
      : {}),
    ...(event.responseEvidence && Object.keys(event.responseEvidence).length > 0
      ? { response: event.responseEvidence }
      : {}),
  };
  const evidence: StepEvidence = {
    label: event.evidenceLabel,
    fields,
    ...(Object.keys(payload).length > 0 ? { payload } : {}),
  };

  return (
    <JourneyPanel
      className="h-[504px]"
      eyebrow={`Recorded event ${position} of ${total}`}
      title={event.title}
    >
      <p className="text-[13px] leading-5 text-zinc-300">{event.summary}</p>
      <EvidenceBlock
        evidence={evidence}
        {...(event.sharesRequestId ? { shares: event.sharesRequestId } : {})}
      />
    </JourneyPanel>
  );
}

/**
 * A journey whose root is not an order: a subscription, an invoice, a payout,
 * a dispute, a webhook event, or any other id a developer pressed "Inspect
 * journey" on (#356).
 *
 * The whole difference from the guided page above is that the checklist is
 * gone, and gone completely rather than emptied: no stepper, no step panel,
 * no "N of 6 steps checked" count, and no outcome chip. `journey.outcome` is
 * "complete" here only because the type has no fourth value, and "Complete"
 * over a journey with no checklist is a claim about six steps nobody asked,
 * which is the exact class of unearned claim this work exists to remove.
 *
 * What stays is what an inspection IS: the trace, the resource map under it,
 * and the evidence behind whichever call is selected. Selection is the
 * recorded event itself rather than a step that points at one, so a row
 * click, a resource chip and the trace table's roving cursor all drive the
 * one panel.
 */
function InspectedJourney({
  journey,
  illustrative,
}: {
  journey: Journey;
  illustrative?: IllustrativeJourneyPresentation;
}) {
  const source = sourceFor(journey.source);
  const [selected, setSelected] = useState(0);
  const selectedEvent = journey.events[selected];
  const selectedKinds = new Set(
    (selectedEvent?.touches ?? []).map((touch) => touch.kind),
  );

  /* A resource chip whose kind no recorded row named points at -1, and
     emptying the evidence panel is not an answer to a click: the selection
     holds where there is no row to move it to. */
  function selectEvent(index: number) {
    if (index < 0 || index >= journey.events.length) return;
    setSelected(index);
  }

  return (
    <JourneyPage
      title={journey.title}
      controls={<DetailControls illustrative={illustrative} />}
    >
      <JourneySessionLine
        facts={[
          ...(journey.root
            ? [
                <span key="root">
                  {journey.root.label}{" "}
                  <span className="font-mono">{journey.root.id}</span>
                </span>,
              ]
            : []),
          journey.status === "illustrative" ? (
            <IllustrativeBadge key="source" />
          ) : (
            source.recordedFrom
          ),
          JOURNEY_MODE_LABEL[journey.mode],
          ...(journey.savedAt
            ? [
                <span key="saved">
                  Saved{" "}
                  <time dateTime={journey.savedAt}>
                    {fmtIsoLondon(journey.savedAt)}
                  </time>{" "}
                  Europe/London
                </span>,
              ]
            : []),
        ]}
      />

      <JourneyBanner tone="zinc">
        {journey.status === "illustrative"
          ? "Illustrative reference. This page shows its trace, resources and evidence."
          : INSPECTED_NOTE}
      </JourneyBanner>

      <ReadOnlyProvenance
        journey={journey}
        actionDescription={illustrative?.actionDescription}
      />

      <p aria-live="polite" role="status" className="sr-only">
        {selectedEvent
          ? `Showing evidence for ${selectedEvent.title}, recorded event ${selected + 1} of ${journey.events.length}.`
          : ""}
      </p>

      <div className="grid min-w-0 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_21rem]">
        <JourneyTrace
          events={journey.events}
          selectedIndex={selected}
          selectedKinds={selectedKinds}
          onSelect={selectEvent}
          caption={source.traceCaption}
          eventsLabel={
            journey.status === "illustrative"
              ? "Illustrative journey events"
              : "Recorded journey events"
          }
          emptyLabel="PayPal Emulator holds no recorded call, delivery or forwarding attempt that names this id, so this journey has no trace."
          resources={journey.resources}
          onSelectResource={selectEvent}
        />
        {selectedEvent ? (
          <InspectedEventPanel
            event={selectedEvent}
            position={selected + 1}
            total={journey.events.length}
          />
        ) : null}
      </div>
      {illustrative ? null : <DebugSessionExport journeyId={journey.id} />}
    </JourneyPage>
  );
}

/**
 * One read-only journey, in whichever of its two shapes the model gave it.
 *
 * The switch is `journey.steps`, and it is the model's answer rather than
 * this page's guess: the guide is empty for every root that is not an order
 * (lib/journey-model.ts), so a page that drew a stepper anyway would print
 * six checkout steps over a payout. `arrived` reaches the guided page only,
 * because the only journey a developer arrives at from a save is the
 * checkout a recording followed. Illustrative references can use either
 * shape while remaining outside persistence.
 */
export function JourneyDetail({
  journey,
  arrived,
  illustrative,
}: {
  journey: Journey;
  /** True when the record page has just saved this journey and come here. */
  arrived: boolean;
  /** Static reference controls and provenance; absent for recorded evidence. */
  illustrative?: IllustrativeJourneyPresentation;
}) {
  if (journey.steps.length === 0) {
    return <InspectedJourney journey={journey} illustrative={illustrative} />;
  }
  return (
    <GuidedJourney
      journey={journey}
      arrived={arrived}
      illustrative={illustrative}
    />
  );
}
