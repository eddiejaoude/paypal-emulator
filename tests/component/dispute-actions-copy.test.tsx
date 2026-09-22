import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  acceptClaim,
  acceptDisputeOffer,
  adjudicateDispute,
  escalateDispute,
  makeDisputeOffer,
  provideDisputeEvidence,
  sendDisputeMessage,
} from "@/app/actions/dispute";
import { DisputeActions } from "@/components/dashboard/dispute-actions";
import { ToastProvider } from "@/components/ui/toast";

/**
 * #562's rule, held over what the row renders rather than over its source.
 *
 * The Voice rule bans an em dash and an en dash from anything a user reads
 * and asks for US English in the same place. A `title` is in scope because a
 * user reads the tooltip; the code comments around it are exempt, which is
 * exactly why this reads the DOM and not the file: a source scan would have
 * to decide what is a comment, and it would still pass a dash that arrives
 * through a variable.
 *
 * What is collected is the copy this component owns: the visible label of
 * every control, the `title`, `aria-label` and `placeholder` of every
 * element under it, and the headline it hands to the toast. The separator
 * `actionMessage` puts between a headline and a reported detail belongs to
 * `components/ui/toast.tsx` and is #579, so every mocked result here reports
 * no detail and the toast carries this component's sentence alone.
 *
 * Each case asserts it REACHED the copy before judging it, because a state
 * that rendered nothing passes a rule check over an empty list. The reach
 * assertions name controls and counts rather than wording, so any dash-free,
 * US-English rewrite of these sentences still passes.
 */

vi.mock("@/app/actions/dispute", () => ({
  acceptClaim: vi.fn(),
  acceptDisputeOffer: vi.fn(),
  adjudicateDispute: vi.fn(),
  escalateDispute: vi.fn(),
  makeDisputeOffer: vi.fn(),
  provideDisputeEvidence: vi.fn(),
  sendDisputeMessage: vi.fn(),
}));

/** The two dashes the Voice rule forbids in copy. */
const DASH = /[\u2014\u2013]/;

/**
 * The spelling classes the Voice rule names, as the pairs that reach payment
 * copy: `-our` for `-or`, `-ise`/`-isation` for `-ize`/`-ization`, `-ce` for
 * `-se`, and the single `-l` participles. A word list rather than a pattern,
 * because `/\w+our\b/` also matches "your", "four" and "hour".
 */
const UK_SPELLINGS: readonly { uk: RegExp; us: string }[] = [
  { uk: /\bfulfilment\b/i, us: "fulfillment" },
  { uk: /\bfavour(s|ed|ing|able|ably)?\b/i, us: "favor" },
  { uk: /\bbehaviour(s|al)?\b/i, us: "behavior" },
  { uk: /\bcolour(s|ed|ing)?\b/i, us: "color" },
  { uk: /\bhonour(s|ed|ing)?\b/i, us: "honor" },
  { uk: /\blicence(s|d)?\b/i, us: "license" },
  { uk: /\bdefence\b/i, us: "defense" },
  { uk: /\bcheque(s)?\b/i, us: "check" },
  { uk: /\bcatalogue(s|d)?\b/i, us: "catalog" },
  { uk: /\benrolment\b/i, us: "enrollment" },
  { uk: /\binstalment(s)?\b/i, us: "installment" },
  { uk: /\bcancelling\b/i, us: "canceling" },
  { uk: /\bauthoris(e|es|ed|ing|ation)\b/i, us: "authorize" },
  { uk: /\bcustomis(e|es|ed|ing|ation)\b/i, us: "customize" },
  { uk: /\borganis(e|es|ed|ing|ation)\b/i, us: "organize" },
  { uk: /\bsynchronis(e|es|ed|ing|ation)\b/i, us: "synchronize" },
  { uk: /\bapologis(e|es|ed|ing)\b/i, us: "apologize" },
];

/** The attributes a user reads without opening the inspector. */
const READ_ATTRIBUTES = ["title", "aria-label", "placeholder"] as const;

/**
 * Every string `root` shows a user: its own text, split at element
 * boundaries so a failure names one sentence rather than the whole row, plus
 * the readable attributes of each element in it.
 */
function userReadCopy(root: HTMLElement): string[] {
  const copy: string[] = [];
  for (const element of [root, ...root.querySelectorAll<HTMLElement>("*")]) {
    for (const attribute of READ_ATTRIBUTES) {
      const value = element.getAttribute(attribute)?.trim();
      if (value) copy.push(value);
    }
    for (const node of element.childNodes) {
      if (node.nodeType !== node.TEXT_NODE) continue;
      const text = node.textContent?.trim();
      if (text) copy.push(text);
    }
  }
  return copy;
}

/** Judge one state's copy, naming the offending sentence when it fails. */
function expectHouseVoice(copy: readonly string[]): void {
  expect(copy.filter((sentence) => DASH.test(sentence))).toEqual([]);
  for (const { uk, us } of UK_SPELLINGS) {
    expect(
      copy.filter((sentence) => uk.test(sentence)),
      `use the US spelling "${us}"`,
    ).toEqual([]);
  }
}

const baseProps = {
  disputeId: "PP-D-COPY",
  resolved: false,
  stage: "INQUIRY",
  awaitingSeller: true,
  offerPending: false,
  amount: 42,
} satisfies ComponentProps<typeof DisputeActions>;

function renderActions(
  overrides: Partial<ComponentProps<typeof DisputeActions>> = {},
) {
  return render(
    <ToastProvider>
      <DisputeActions {...baseProps} {...overrides} />
    </ToastProvider>,
  );
}

beforeEach(() => vi.clearAllMocks());

/** The row states, each named by the controls whose tooltips it must reach. */
const rows = [
  {
    state: "the inquiry a merchant can still answer",
    props: {},
    controls: [
      "Evidence",
      "Message",
      "Offer",
      "Escalate",
      "Accept claim",
      "Win as seller",
      "Buyer wins",
    ],
  },
  {
    state: "the inquiry with an offer outstanding",
    props: { offerPending: true },
    controls: [
      "Evidence",
      "Message",
      "Buyer accepts offer",
      "Escalate",
      "Accept claim",
      "Win as seller",
      "Buyer wins",
    ],
  },
  {
    state: "the chargeback, where no message or offer is left",
    props: { stage: "CHARGEBACK" as const },
    controls: ["Evidence", "Accept claim", "Win as seller", "Buyer wins"],
  },
  {
    state: "the chargeback while PayPal holds the turn",
    props: { stage: "CHARGEBACK" as const, awaitingSeller: false },
    controls: ["Accept claim", "Win as seller", "Buyer wins"],
  },
] as const;

/**
 * The five states an open row can be in, each named by what it puts on
 * screen. The accept confirmation has no field, so `fields` is 0 and its
 * reach is its question: the sentence a user is answering.
 */
const forms = [
  { state: "the message form", open: "Message", fields: 1, question: false },
  {
    state: "the escalation form",
    open: "Escalate",
    fields: 1,
    question: false,
  },
  { state: "the evidence form", open: "Evidence", fields: 2, question: false },
  { state: "the offer form", open: "Offer", fields: 2, question: false },
  {
    state: "the accept confirmation",
    open: "Accept claim",
    fields: 0,
    question: true,
  },
] as const;

/**
 * The headlines, with the press that raises each one. Every result is a bare
 * `{ success: true }`, so the toast shows the component's own sentence.
 */
const headlines = [
  {
    action: "a message to the buyer",
    props: {},
    press: ["Message", "Send"],
    fill: { label: "Message to the buyer", value: "On its way." },
    mock: () => vi.mocked(sendDisputeMessage),
  },
  {
    action: "an escalation",
    props: {},
    press: ["Escalate", "Escalate"],
    fill: { label: "Escalation note", value: "No answer from the buyer." },
    mock: () => vi.mocked(escalateDispute),
  },
  {
    action: "filed evidence",
    props: {},
    press: ["Evidence", "File evidence"],
    fill: { label: "Tracking number", value: "443844607820" },
    mock: () => vi.mocked(provideDisputeEvidence),
  },
  {
    action: "an offer to the buyer",
    props: {},
    press: ["Offer", "Send offer"],
    fill: { label: "Offer amount", value: "5.00" },
    mock: () => vi.mocked(makeDisputeOffer),
  },
  {
    action: "an accepted claim",
    props: {},
    press: ["Accept claim", "Yes, accept"],
    fill: null,
    mock: () => vi.mocked(acceptClaim),
  },
  {
    action: "the buyer accepting the offer",
    props: { offerPending: true },
    press: ["Buyer accepts offer"],
    fill: null,
    mock: () => vi.mocked(acceptDisputeOffer),
  },
  {
    action: "a seller win",
    props: {},
    press: ["Win as seller"],
    fill: null,
    mock: () => vi.mocked(adjudicateDispute),
  },
  {
    action: "a buyer win",
    props: {},
    press: ["Buyer wins"],
    fill: null,
    mock: () => vi.mocked(adjudicateDispute),
  },
] as const;

describe("dispute action copy (#562)", () => {
  it.each(rows)("keeps the house voice in $state", ({ props, controls }) => {
    const { container } = renderActions(props);
    const row = container.firstElementChild as HTMLElement;

    const named = screen.getAllByRole("button").map((button) => button.title);
    expect(
      screen.getAllByRole("button").map((button) => button.textContent),
    ).toEqual([...controls]);
    // Every control explains itself, so the tooltips really are in `copy`.
    expect(named.filter(Boolean)).toHaveLength(controls.length);

    expectHouseVoice(userReadCopy(row));
  });

  it.each(forms)(
    "keeps the house voice in $state",
    async ({ open, fields, question }) => {
      const user = userEvent.setup();
      const { container } = renderActions();

      await user.click(screen.getByRole("button", { name: open }));
      const form = container.firstElementChild as HTMLElement;

      // A field carries a label and a placeholder, and both are read.
      expect(form.querySelectorAll("input")).toHaveLength(fields);
      expect(form.querySelectorAll("label")).toHaveLength(fields);
      const copy = userReadCopy(form);
      if (question) {
        // The confirmation asks rather than collects, so its reach is the
        // announced question itself: without it there is one control label
        // per button and no sentence to judge.
        expect(within(form).getByRole("alert").textContent).not.toBe("");
      }
      expect(copy.length).toBeGreaterThanOrEqual(
        fields * 2 + (question ? 1 : 0),
      );

      expectHouseVoice(copy);
    },
  );

  it.each(headlines)(
    "keeps the house voice in the toast for $action",
    async ({ props, press, fill, mock }) => {
      mock().mockResolvedValueOnce({ success: true });
      const user = userEvent.setup();
      renderActions(props);

      const [trigger, submit] = press;
      await user.click(screen.getByRole("button", { name: trigger }));
      if (fill) await user.type(screen.getByLabelText(fill.label), fill.value);
      if (submit)
        await user.click(screen.getByRole("button", { name: submit }));

      const announced = await screen.findByRole("status", {
        name: "Action updates",
      });
      // The region is always mounted, so an empty one means the headline
      // never arrived and there would be nothing to judge.
      await waitFor(() => expect(announced.textContent).not.toBe(""));

      expectHouseVoice(userReadCopy(announced));
    },
  );

  it("keeps the house voice in the error a refused action raises", async () => {
    // A failure with no sentence of its own, which is the case the row's
    // own `fallbackError` was written for.
    vi.mocked(adjudicateDispute).mockResolvedValueOnce({ success: false });
    const user = userEvent.setup();
    renderActions();

    await user.click(screen.getByRole("button", { name: "Win as seller" }));

    const announced = await screen.findByRole("alert", {
      name: "Action errors",
    });
    await waitFor(() => expect(announced.textContent).not.toBe(""));

    expectHouseVoice(userReadCopy(announced));
  });
});
