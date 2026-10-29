"use client";

import {
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";
import type { ApprovalTitleTag } from "@/components/approval/approval-card";
import { InRouteModal } from "@/components/ui/route-modal";
import { Button } from "@/components/ui/button";
import {
  approveOrderAction,
  type ApproveOrderResult,
} from "@/app/actions/approval";
import {
  approvalRedirectUrl,
  classifyReturnUrl,
  type IgnoredReturnUrl,
  ignoredReturnUrl,
  type FollowedReturnUrl,
} from "@/lib/approval-redirect";
import {
  SDK_SHIM_MESSAGE_SOURCE,
  type SdkShimMessage,
} from "@/lib/sdk-shim/protocol";

type Kind = "order" | "subscription" | "plan-change" | "setup-token";

interface Props {
  token: string;
  /** What the buyer is approving — adjusts the button and end-state copy. */
  kind?: Kind;
  /**
   * The element the surrounding card's title renders as
   * (components/approval/approval-card.tsx). The result card's heading sits
   * one level below it, so the page's outline stays in order on the
   * standalone page (`h1` → `h2`) and in the overlay (`h2` → `h3`).
   */
  cardTitleAs: ApprovalTitleTag;
  /**
   * The cancel_url the create (or revise) call supplied, already through
   * classifyReturnUrl on the server (lib/emulator/approval-context.ts).
   */
  cancelUrl?: string;
  /** A cancel_url the call sent and PayPal Emulator refused to follow. */
  ignoredCancelUrl?: IgnoredReturnUrl;
  /** Whether a return_url exists — shown in the post-approve explainer. */
  hasReturnUrl: boolean;
  /**
   * Whether the return_url / cancel_url is PayPal Emulator's own approval page
   * (lib/env.ts isPayPalEmulatorApprovalPage), decided on the server by the
   * function that builds that URL. The Test Lab's subscriptions send it.
   */
  returnsToPayPalEmulator?: boolean;
  cancelsToPayPalEmulator?: boolean;
  /**
   * Set when PayPal Emulator's v6 SDK shim opened this page as its checkout popup: the
   * app window's (loopback) origin, which hears about the buyer's choice
   * instead of being redirected (#620).
   */
  shimOpenerOrigin?: string;
}

type State = "idle" | "approved" | "cancelled" | "error";

/**
 * Everything that names the thing being approved, per kind (#865). The
 * buttons are verbs for the outcome, so "Approve payment" is only right for
 * an order: a subscription, a plan change and a saved payment method each
 * say what they approve.
 *
 * `subject` is the noun the fallback error sentence uses. The action's own
 * refusal (`APPROVAL_REFUSED` in app/actions/approval.ts) has no noun on
 * purpose: `approveOrderAction` is reached from the interstitial with a
 * token, and a token does not say what it approves. This component is the
 * layer where that objection does not hold. It is handed `kind`, and
 * components/approval/approval-card.tsx mounts it with `setup-token`,
 * `plan-change` and `subscription` as well as `order`, so a hard-coded
 * "that order" is wrong on three of the four surfaces (#495 review,
 * 4046799964).
 */
const COPY: Record<
  Kind,
  {
    approve: string;
    approving: string;
    approved: string;
    cancelled: string;
    subject: string;
  }
> = {
  order: {
    approve: "Approve payment",
    approving: "Approving payment…",
    approved: "Order approved",
    cancelled: "Checkout cancelled",
    subject: "that order",
  },
  subscription: {
    approve: "Approve subscription",
    approving: "Approving subscription…",
    approved: "Subscription approved",
    cancelled: "Subscription not approved",
    subject: "that subscription",
  },
  "plan-change": {
    approve: "Approve plan change",
    approving: "Approving plan change…",
    approved: "Plan change approved",
    cancelled: "Plan change not approved",
    subject: "that plan change",
  },
  "setup-token": {
    approve: "Save payment method",
    approving: "Saving payment method…",
    approved: "Payment method approved",
    cancelled: "Payment method not saved",
    subject: "that payment method",
  },
};

/**
 * The result heading's focus ring: the one PayPal Emulator's other
 * script-focused headings draw (app/setup/steps/step-heading.tsx), shown
 * only to keyboard users.
 */
const FOCUS_RING =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500";

/** Inline code in the end-state sentences. */
const CODE = "font-mono text-zinc-300";
/**
 * A URL as text: wrapped anywhere, so a long return_url cannot overflow the
 * card at 320 px. Never a link: a refused value must not become clickable.
 */
const URL_CODE = `${CODE} break-all`;

/** The two redirect legs, named by the create field that sets each. */
type Leg = "return_url" | "cancel_url";

/**
 * The end-state sentence about where the buyer goes next, for every kind
 * but a setup token, which keeps its own sentence (#1191):
 *
 * - a custom-scheme URL was followed: name it, and what silence means;
 * - a URL was sent and refused: name it, and why, rather than telling the
 *   developer to pass a field they already passed;
 * - nothing was sent: the query real PayPal appends for this kind, and the
 *   field that names the URL for this kind, on create or (for a plan
 *   change) revise. An order names PayPal's current field first, so an
 *   order created with experience_context is never told to use the
 *   deprecated one alone.
 */
function ReturnLegSentence({
  kind,
  leg,
  sentTo,
  refused,
}: {
  kind: Exclude<Kind, "setup-token">;
  leg: Leg;
  sentTo?: FollowedReturnUrl;
  refused?: IgnoredReturnUrl;
}): ReactNode {
  if (sentTo) {
    return (
      <>
        PayPal Emulator sent the buyer to{" "}
        <code className={URL_CODE}>{sentTo.ok}</code>. If no app opened, nothing
        on this device is registered for{" "}
        <code className={CODE}>{sentTo.scheme}</code>.
      </>
    );
  }
  if (refused) {
    return (
      <>
        Your <code className={CODE}>{leg}</code>{" "}
        <code className={URL_CODE}>{refused.value}</code> was ignored:{" "}
        {refused.reason === "scheme" ? (
          <>
            PayPal Emulator does not redirect to{" "}
            <code className={CODE}>{refused.scheme}</code> URLs.
          </>
        ) : (
          "it is not an absolute URL."
        )}
      </>
    );
  }
  const query =
    kind !== "order"
      ? "?subscription_id=&ba_token=&token="
      : leg === "return_url"
        ? "?token=&PayerID="
        : "?token=";
  return (
    <>
      {leg === "return_url"
        ? "With real PayPal the buyer would be redirected to your "
        : "With real PayPal the buyer would land on your "}
      <code className={CODE}>{leg}</code>
      {leg === "cancel_url" && " (your onCancel path)"} with{" "}
      <code className={CODE}>{query}</code>. Pass{" "}
      {kind === "order" ? (
        <>
          <code className={URL_CODE}>
            payment_source.paypal.experience_context.{leg}
          </code>{" "}
          (or the deprecated{" "}
          <code className={CODE}>application_context.{leg}</code>) on create
        </>
      ) : (
        <>
          <code className={CODE}>application_context.{leg}</code> on{" "}
          {kind === "plan-change" ? "revise" : "create"}
        </>
      )}{" "}
      to test that redirect here too.
    </>
  );
}

/** Subscribing to nothing: `window.opener` is fixed for the page's life. */
const noSubscribe = () => () => {};

/**
 * The buyer's two real choices. Approve drives the emulator's approve
 * endpoint and then follows the return_url; Cancel follows the cancel_url.
 * Both carry the query real PayPal appends (lib/approval-redirect.ts):
 * ?token=&PayerID= (approve) or ?token= (cancel) for an order,
 * ?subscription_id=&ba_token=&token= on either leg for a subscription or a
 * plan change. That is the exact redirect an app's return and onCancel
 * handling must survive.
 *
 * A custom-scheme URL (`myapp://…`) is followed too, so a mobile auth
 * session can be tested offline. The page does not unload for one, so the
 * card settles into its end state and names where the buyer was sent. A
 * refused URL is never navigated to; the end state names it and why.
 * Without either URL, both settle into an explanatory end state.
 *
 * In the SDK shim's popup there is no redirect, as in PayPal's own popup:
 * the page tells the window that opened it and closes, and the shim reads
 * the outcome from PayPal Emulator and calls onApprove or onCancel. If the browser
 * keeps the window open, it settles into the same end states.
 */
export function ApproveButtons({
  token,
  kind = "order",
  cardTitleAs,
  cancelUrl,
  ignoredCancelUrl,
  hasReturnUrl,
  returnsToPayPalEmulator = false,
  cancelsToPayPalEmulator = false,
  shimOpenerOrigin,
}: Props) {
  const [state, setState] = useState<State>("idle");
  const [error, setError] = useState("");
  // Where a custom-scheme redirect sent the buyer, or the URL refused
  // instead: what the end state's last sentence names (ReturnLegSentence).
  const [sentTo, setSentTo] = useState<FollowedReturnUrl>();
  const [refused, setRefused] = useState<IgnoredReturnUrl>();
  const [isPending, startTransition] = useTransition();
  const copy = COPY[kind];
  // The result card replaces the buttons, so the button that held focus is
  // gone and focus would fall to <body>, telling a screen reader nothing.
  // Focus moves to the result's heading instead, which has it read (#865).
  // A web redirect never gets here: `state` stays idle while the page
  // navigates. A custom-scheme redirect does, because the page stays.
  const ResultHeading = cardTitleAs === "h1" ? "h2" : "h3";
  const resultHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (state !== "idle") resultHeading.current?.focus();
  }, [state]);
  // In the dashboard overlay the URL already is /approve. A return_url or
  // cancel_url that is PayPal Emulator's own approval page would hard-navigate there
  // and drop the page beneath the overlay, only to show this consent again,
  // so the choice settles here and the copy below says why. The standalone
  // page still follows it: a workflow run reads the PayerID that return leg
  // carries (e2e/workflows.spec.ts).
  const inOverlay = useContext(InRouteModal);
  const settleApprove = inOverlay && returnsToPayPalEmulator;
  const settleCancel = inOverlay && cancelsToPayPalEmulator;
  // Whether a window opened this one. A shim URL pasted into a tab carries
  // the opener origin but has no opener, so it falls back to the ordinary
  // redirect or end state, and the return_url hint below must say so. Read
  // as an external store, like lib/use-hydrated.ts, so no effect sets state
  // (react-hooks/set-state-in-effect). The server snapshot assumes the
  // popup the shim opens: its first client render matches the server HTML,
  // and only a hand-opened link swaps the hint in after hydration.
  const hasOpener = useSyncExternalStore(
    noSubscribe,
    () => window.opener != null,
    () => true,
  );
  // The origin to tell, only when there is a window to tell it to: the one
  // fact both returnToShim and the return_url hint key on.
  const shimTarget = hasOpener ? shimOpenerOrigin : undefined;
  // Whether the shim's window was actually told, which the end states below
  // say.
  const [toldShim, setToldShim] = useState(false);

  /**
   * Tell the shim's page the buyer chose, then close like PayPal's popup.
   * Only the origin app/approve/page.tsx vetted can receive it, and the
   * message says nothing about WHICH choice: the shim asks PayPal Emulator. With no
   * window to tell (the URL was opened by hand), this does nothing and the
   * caller carries on as for any other approve page.
   */
  function returnToShim(): boolean {
    if (!shimTarget) return false;
    const opener: Window = window.opener;
    const message: SdkShimMessage = { source: SDK_SHIM_MESSAGE_SOURCE, token };
    opener.postMessage(message, shimTarget);
    setToldShim(true);
    window.close();
    return true;
  }

  /**
   * Send the buyer to `target`, a return_url or cancel_url with PayPal's
   * query appended, then settle into `end` unless the page is leaving.
   *
   * The server keeps only URLs classifyReturnUrl follows
   * (lib/emulator/approval-context.ts). This is the layer that navigates,
   * so it holds the same line itself rather than trusting every caller: a
   * refused target is reported, never assigned.
   */
  function redirect(target: string, end: "approved" | "cancelled") {
    const verdict = classifyReturnUrl(target);
    if (verdict && "ok" in verdict) {
      window.location.assign(verdict.ok);
      // http(s) unloads the page. Any other scheme hands off to an app, or
      // to nothing when no app is registered for it, so the card settles
      // and names where the buyer was sent.
      if (verdict.scheme === "http:" || verdict.scheme === "https:") return;
      setSentTo(verdict);
    } else if (verdict) {
      setRefused(ignoredReturnUrl(verdict));
    }
    setState(end);
  }

  function handleApprove() {
    startTransition(async () => {
      const result: ApproveOrderResult = await approveOrderAction(token);
      if (!result.success) {
        // `??` guards the optional field only: the action always sends a
        // sentence now (app/actions/approval.ts). "Approval failed" named
        // what failed and gave no next step (#495 review, 4046468057).
        setError(
          result.error ??
            `PayPal Emulator could not approve ${copy.subject}. Reload the page to see ` +
              "whether it already went through, then try again.",
        );
        setState("error");
        return;
      }
      if (returnToShim()) {
        setState("approved");
        return;
      }
      if (result.returnUrl && !settleApprove) {
        redirect(result.returnUrl, "approved");
        return;
      }
      setRefused(result.ignoredReturnUrl);
      setState("approved");
    });
  }

  function handleCancel() {
    // Cancelling changes nothing server-side — the order stays PENDING and
    // the buyer could come back, exactly like closing real PayPal's popup.
    if (returnToShim()) {
      setState("cancelled");
      return;
    }
    if (cancelUrl && !settleCancel) {
      redirect(approvalRedirectUrl(cancelUrl, token, "cancelled"), "cancelled");
      return;
    }
    setRefused(ignoredCancelUrl);
    setState("cancelled");
  }

  // The two end states are `role="status"`: polite, because the buyer asked
  // for this and nothing went wrong. The role identifies the result card; it
  // does not announce it. The card mounts already holding its text, and a
  // region that arrives that way is not reliably read out
  // (tests/component/journey-saved.test.tsx). Focus moving to the heading
  // inside (above) is what has a screen reader read the result (#865), so a
  // change that drops that focus move leaves the result unannounced.
  if (state === "approved") {
    return (
      <div
        role="status"
        className="rounded-md border border-green-900/50 bg-green-950/30 px-4 py-3"
      >
        <ResultHeading
          ref={resultHeading}
          tabIndex={-1}
          className={`text-sm font-medium text-green-400 ${FOCUS_RING}`}
        >
          {copy.approved}
        </ResultHeading>
        <p className="mt-1 text-xs text-zinc-400">
          {kind === "plan-change"
            ? "The subscription is on its new plan and BILLING.SUBSCRIPTION.UPDATED fired. "
            : kind === "subscription"
              ? "It is now ACTIVE and BILLING.SUBSCRIPTION.ACTIVATED fired. "
              : kind === "setup-token"
                ? "Your server can now exchange the setup token for a payment token. "
                : "Your server can now capture it. "}
          {toldShim ? (
            "Your app's window has been told and runs its onApprove next. You can close this window."
          ) : settleApprove ? (
            "Its return_url is PayPal Emulator's own approval page, so the choice settled here and the page beneath kept its place."
          ) : kind === "setup-token" ? (
            "With real PayPal the buyer would return to the setup token's return_url."
          ) : (
            <ReturnLegSentence
              kind={kind}
              leg="return_url"
              sentTo={sentTo}
              refused={refused}
            />
          )}
        </p>
      </div>
    );
  }

  if (state === "cancelled") {
    return (
      <div
        role="status"
        className="rounded-md border border-amber-900/50 bg-amber-950/30 px-4 py-3"
      >
        <ResultHeading
          ref={resultHeading}
          tabIndex={-1}
          className={`text-sm font-medium text-amber-400 ${FOCUS_RING}`}
        >
          {copy.cancelled}
        </ResultHeading>
        <p className="mt-1 text-xs text-zinc-400">
          {kind === "plan-change"
            ? "The subscription stays on its CURRENT plan: nothing changed, and the buyer could return later. "
            : kind === "subscription"
              ? "The subscription stays APPROVAL_PENDING: nothing was approved, and the buyer could return later. "
              : kind === "setup-token"
                ? "The setup token stays PAYER_ACTION_REQUIRED: nothing was saved, and the buyer could return later. "
                : "The order stays PENDING: nothing was approved or charged, and the buyer could return later. "}
          {toldShim ? (
            "Your app's window has been told and runs its onCancel next. You can close this window."
          ) : settleCancel ? (
            "Its cancel_url is PayPal Emulator's own approval page, so the choice settled here and the page beneath kept its place."
          ) : kind === "setup-token" ? (
            "With real PayPal the buyer would land on the setup token's cancel_url."
          ) : (
            <ReturnLegSentence
              kind={kind}
              leg="cancel_url"
              sentTo={sentTo}
              refused={refused}
            />
          )}
        </p>
      </div>
    );
  }

  if (state === "error") {
    return (
      // `role="alert"` rather than a silent swap: this replaces the buttons
      // after a failed submit, so a reader who is not looking at this corner
      // of the page is told nothing otherwise (#495 review, 4046468057).
      <div
        role="alert"
        className="rounded-md border border-red-900/50 bg-red-950/30 px-4 py-3"
      >
        <ResultHeading
          ref={resultHeading}
          tabIndex={-1}
          className={`text-sm font-medium text-red-400 ${FOCUS_RING}`}
        >
          Approval failed
        </ResultHeading>
        <p className="mt-1 text-xs text-zinc-400">{error}</p>
        {/* What the sentence above tells the buyer to do. A reload rather
            than a retry: the first attempt may have gone through, and the
            reloaded card shows the current state before approve is pressed
            again (#865). */}
        <Button
          size="lg"
          onClick={() => window.location.reload()}
          className="mt-3 min-h-11"
        >
          Reload page
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        onClick={handleApprove}
        disabled={isPending}
        className="min-h-11 w-full rounded-md bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-500 disabled:cursor-wait disabled:opacity-60"
      >
        {isPending ? copy.approving : copy.approve}
      </button>
      <button
        type="button"
        onClick={handleCancel}
        disabled={isPending}
        className="min-h-11 w-full rounded-md border border-zinc-700 bg-zinc-800 px-4 py-2.5 text-sm text-zinc-300 transition-colors hover:bg-zinc-700 disabled:opacity-60"
      >
        Cancel and return
      </button>
      {hasReturnUrl && !shimTarget && !settleApprove && (
        <p className="text-center text-[11px] text-zinc-400">
          Approving redirects to this order&apos;s return_url
        </p>
      )}
    </div>
  );
}
