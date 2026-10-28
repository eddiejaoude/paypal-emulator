import { useId } from "react";
import Link from "next/link";
import { IconCheck } from "@/app/setup/steps/step-icons";
import { StepHeading } from "@/app/setup/steps/step-heading";
import { ADD_SANDBOX_HINT } from "@/lib/setup-credentials";
import {
  MODE_CONTROL_LABEL,
  MODE_LABEL,
  SYNC_SANDBOX_ACTION,
} from "@/lib/mode-copy";

/**
 * Step 4: the sandbox is connected. Nothing is pending by the time this
 * renders — the profile was only stored after PayPal returned a token for it,
 * so this step reports a finished fact rather than asking the developer to
 * restart anything and hope.
 *
 * `app_id` is the one identity PayPal hands back from a client-credentials
 * exchange (no app name, no account name), which makes it the only value that
 * answers "which of my apps am I actually authenticated as?" — the question a
 * developer with three sandbox apps asks the moment a call 404s. It is shown
 * here so it is on screen once, at the moment it is verified, and stored on
 * the profile so the switcher can show it later.
 */

export function Step3({
  headingRef,
  appId,
}: {
  headingRef: React.Ref<HTMLHeadingElement>;
  appId: string | null;
}) {
  const statusId = useId();
  return (
    <div className="space-y-6">
      {/* A status region: the result of the save the developer just made.
          It mounts with its text already in it, which many screen readers do
          not announce, and it sits above the heading focus lands on, so
          reading forward never meets it. The heading names it as its
          description, so arrival reads "You're connected, heading level 1,
          Sandbox connected. PayPal accepted these credentials..." (#844). */}
      <div
        id={statusId}
        role="status"
        className="flex items-start gap-3 rounded-lg border border-green-900/50 bg-green-950/20 px-4 py-3.5"
      >
        <span className="mt-0.5 flex-shrink-0 text-green-400">
          <IconCheck />
        </span>
        <div>
          <p className="text-sm font-medium text-green-300">
            Sandbox connected
          </p>
          <p className="mt-0.5 text-xs text-green-300/70">
            PayPal accepted these credentials and issued a token, so they are
            saved and selected.
          </p>
        </div>
      </div>

      <div>
        <StepHeading ref={headingRef} aria-describedby={statusId}>
          You&apos;re connected
        </StepHeading>
        <p className="mt-2 text-sm text-zinc-400">
          PayPal Emulator is pointed at PayPal&apos;s sandbox. There is nothing
          to restart: the credentials live in PayPal Emulator&apos;s data
          directory, not in a file the dev server reads at boot.
        </p>
      </div>

      <div>
        <p className="mb-1.5 text-xs font-medium text-zinc-400">
          PayPal app ID
        </p>
        {appId ? (
          <p className="rounded-md border border-zinc-800 bg-zinc-900 px-4 py-2.5 font-mono text-sm text-zinc-200 select-all">
            {appId}
          </p>
        ) : (
          <p className="rounded-md border border-zinc-800 bg-zinc-900 px-4 py-2.5 text-xs text-zinc-400">
            PayPal&apos;s token response carried no app ID this time. The
            credentials are still verified and saved.
          </p>
        )}
        <p className="mt-1 text-[11px] text-zinc-400">
          The app these credentials belong to. Useful when you have more than
          one sandbox app and a call answers for the wrong one.
        </p>
      </div>

      <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-3.5">
        <p className="text-xs font-medium text-zinc-300">What next</p>
        <ul className="mt-2 space-y-1.5 text-xs text-zinc-400">
          <li>
            Open the sync menu in the header and press{" "}
            <span className="font-mono text-zinc-300">
              {SYNC_SANDBOX_ACTION}
            </span>{" "}
            to pull your sandbox orders, plans and webhooks.
          </li>
          <li>
            Add another sandbox app any time {ADD_SANDBOX_HINT}. That stores and
            selects it; it does not change where PayPal Emulator sends requests.
          </li>
          {/* PayPal gives every developer two sandbox accounts, a personal
              one for buying and a business one for selling, and approving as
              the business one fails on PayPal's side with nothing in PayPal Emulator
              to say why (#1029). */}
          <li>
            Approve orders and subscriptions by logging in as the personal
            sandbox account, not the business one. The{" "}
            <Link
              href="/dashboard/accounts"
              className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
            >
              Accounts page
            </Link>{" "}
            says where to find it.
          </li>
          <li>
            Switch back to the {MODE_LABEL.offline.toLowerCase()} from{" "}
            <span className="font-mono text-zinc-300">
              {MODE_CONTROL_LABEL}
            </span>{" "}
            at the foot of the sidebar.
          </li>
        </ul>
      </div>
    </div>
  );
}
