"use client";

import { useState } from "react";
import type { KeyboardEvent } from "react";
import Link from "next/link";
import { CopyButton } from "@/components/ui/copy-button";
import { SnippetCard } from "@/components/ui/snippet-card";
import { Button } from "@/components/ui/button";
import {
  envOffline,
  fetchClient,
  forwardEnv,
  goLiveEnv,
  goLiveStudioEnv,
  sdkInit,
  serverAction,
  webhookHandler,
} from "@/components/dashboard/connect-snippets";
import type { StudioMode } from "@/lib/env";

interface Props {
  mode: StudioMode;
  mockUrl: string;
  forwardUrl: string;
  /** PayPal webhook id of the tunnel's auto-registered endpoint, if active. */
  tunnelWebhookId: string | null;
}

function StepHeading({
  n,
  title,
  sub,
}: {
  n: number;
  title: string;
  sub: string;
}) {
  return (
    <div className="flex items-start gap-3">
      <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full border border-zinc-700 bg-zinc-900 font-mono text-xs text-zinc-300">
        {n}
      </span>
      <div>
        <h3 className="text-sm font-semibold text-zinc-100">{title}</h3>
        <p className="mt-0.5 text-xs text-zinc-400">{sub}</p>
      </div>
    </div>
  );
}

// ─── Component ──────────────────────────────────────────────────────────────

const STEPS = [
  { id: 0, label: "Connect your app" },
  { id: 1, label: "Receive webhooks" },
  { id: 2, label: "Switch to sandbox" },
] as const;

type Lang = "sdk" | "fetch" | "action";

const FLAVOURS = [
  ["sdk", "Official SDK"],
  ["fetch", "Fetch client (offline)"],
  ["action", "Server Action"],
] as const;

const stepTabId = (id: number) => `connect-step-tab-${id}`;
const stepPanelId = (id: number) => `connect-step-panel-${id}`;
const flavourTabId = (value: Lang) => `connect-flavour-tab-${value}`;
const flavourPanelId = (value: Lang) => `connect-flavour-panel-${value}`;

/**
 * ←/→ move between the tabs of whichever tablist the event came from, in the
 * ARIA "selection follows focus" style: focus the neighbour and click it, so
 * each group keeps its own single `onClick` as the one place selection
 * changes. Both groups here are horizontal, so up/down are left alone.
 */
function onTabKeyDown(e: KeyboardEvent<HTMLDivElement>) {
  const delta = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
  if (delta === 0) return;
  e.preventDefault();
  const tabs = Array.from(
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
  );
  // Anchor on the tab the key came from, not on the selected one: they are
  // the same during normal roving-focus use, and this still does the right
  // thing if focus was moved some other way.
  const target = tabs.indexOf(e.target as HTMLButtonElement);
  const from =
    target >= 0
      ? target
      : tabs.findIndex((t) => t.getAttribute("aria-selected") === "true");
  const next = tabs[(from + delta + tabs.length) % tabs.length];
  // A tablist with no tabs at all has no neighbour to move to — the modulo
  // above is NaN there, which used to reach `.focus()` on undefined.
  if (!next) return;
  next.focus();
  next.click();
}

export function ConnectWizard({
  mode,
  mockUrl,
  forwardUrl,
  tunnelWebhookId,
}: Props) {
  const [step, setStep] = useState(0);
  const [lang, setLang] = useState<Lang>("sdk");

  // The forward URL the wizard prints when Studio has none configured — the
  // default a fresh Next.js app would receive on.
  const forward = forwardUrl || "http://localhost:3000/api/webhooks/paypal";

  // ── Mode pill ───────────────────────────────────────────────────────────────

  const modePill =
    mode === "offline" ? (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-violet-800/60 bg-violet-950/40 px-2.5 py-1 font-mono text-xs text-violet-300">
        <span className="h-1.5 w-1.5 rounded-full bg-violet-400" />
        Offline · emulator live
      </span>
    ) : mode === "live" ? (
      // Live moves real money — style it as the mode to be careful in, never
      // with reassuring green.
      <span className="inline-flex items-center gap-1.5 rounded-full border border-red-900 bg-red-950/40 px-2.5 py-1 font-mono text-xs text-red-400">
        <span className="h-1.5 w-1.5 rounded-full bg-red-400" />
        Live
      </span>
    ) : (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-green-900 bg-green-950/40 px-2.5 py-1 font-mono text-xs text-green-400">
        <span className="h-1.5 w-1.5 rounded-full bg-green-400" />
        Sandbox
      </span>
    );

  return (
    <div className="flex flex-col gap-6">
      {/* Status row */}
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
        {modePill}
        <p className="text-xs text-zinc-400">
          {mode === "offline" ? (
            <>
              Studio is serving a PayPal API emulator at{" "}
              <code className="font-mono text-zinc-200">{mockUrl}</code>. Build
              against it with the Fetch client below (no account needed), then
              switch to the official SDK and PayPal&apos;s sandbox in step 3.
            </>
          ) : (
            <>
              You&apos;re connected to PayPal&apos;s {mode} environment. The
              offline emulator activates automatically when you remove your
              credentials or load sample data.
            </>
          )}
        </p>
      </div>

      {/* Step tabs */}
      <div
        role="tablist"
        aria-label="Connect steps"
        onKeyDown={onTabKeyDown}
        className="flex gap-1 rounded-lg border border-zinc-800 bg-zinc-900 p-1"
      >
        {STEPS.map((s) => (
          <Button
            key={s.id}
            variant="ghost"
            size="none"
            role="tab"
            id={stepTabId(s.id)}
            aria-selected={step === s.id}
            // Only the selected step's panel is mounted, so only the
            // selected tab can honestly point at one.
            aria-controls={step === s.id ? stepPanelId(s.id) : undefined}
            tabIndex={step === s.id ? 0 : -1}
            onClick={() => setStep(s.id)}
            // A tab's selected paint is state, not a button weight, so it
            // stays here; `!` because it must beat the ghost variant's own
            // text colour.
            className={`flex-1 rounded-md px-3 py-2 text-xs font-medium ${
              step === s.id ? "bg-zinc-800 text-zinc-50!" : ""
            }`}
          >
            <span className="font-mono text-zinc-400">{s.id + 1}.</span>{" "}
            {s.label}
          </Button>
        ))}
      </div>

      {/* ── Step 1: Connect ────────────────────────────────────────────────── */}
      {step === 0 && (
        <div
          role="tabpanel"
          id={stepPanelId(0)}
          aria-labelledby={stepTabId(0)}
          className="flex flex-col gap-5"
        >
          <StepHeading
            n={1}
            title="Set up your PayPal client"
            sub="Use the official SDK for what you ship. To build offline against Studio's emulator, the Fetch client uses one base URL and needs no account."
          />

          {/* Client-flavour sub-tabs */}
          <div
            role="tablist"
            aria-label="Client flavour"
            onKeyDown={onTabKeyDown}
            className="flex gap-2"
          >
            {FLAVOURS.map(([value, label]) => (
              <Button
                key={value}
                variant="ghost"
                size="none"
                role="tab"
                id={flavourTabId(value)}
                aria-selected={lang === value}
                aria-controls={
                  lang === value ? flavourPanelId(value) : undefined
                }
                tabIndex={lang === value ? 0 : -1}
                onClick={() => setLang(value)}
                className={`rounded-md border px-3 py-1.5 text-xs ${
                  lang === value
                    ? "border-zinc-600 bg-zinc-800 text-zinc-100!"
                    : "border-zinc-800"
                }`}
              >
                {label}
              </Button>
            ))}
          </div>

          <div
            role="tabpanel"
            id={flavourPanelId(lang)}
            aria-labelledby={flavourTabId(lang)}
            className="flex flex-col gap-5"
          >
            {lang === "sdk" && (
              <>
                <SnippetCard code={sdkInit} label="lib/paypal.ts" lang="ts" />
                <p className="text-xs text-zinc-400">
                  The official SDK only targets PayPal&apos;s sandbox and
                  production hosts. For offline work against the emulator,
                  switch to the{" "}
                  <Button
                    variant="link"
                    size="none"
                    onClick={() => setLang("fetch")}
                    className="text-zinc-300 hover:text-zinc-100"
                  >
                    Fetch client
                  </Button>
                  .
                </p>
              </>
            )}
            {lang === "fetch" && (
              <>
                <SnippetCard
                  code={envOffline(mockUrl)}
                  label=".env"
                  lang="bash"
                />
                <SnippetCard
                  code={fetchClient}
                  label="lib/paypal-offline.ts"
                  lang="ts"
                />
              </>
            )}
            {lang === "action" && (
              <SnippetCard
                code={serverAction}
                label="app/checkout/actions.ts"
                lang="ts"
              />
            )}
          </div>

          <p className="text-xs text-zinc-400">
            Orders you create land in the{" "}
            <Link
              href="/dashboard/payments"
              className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
            >
              Orders
            </Link>{" "}
            tab in real time, right next to the seeded sample data.
          </p>
        </div>
      )}

      {/* ── Step 2: Webhooks ───────────────────────────────────────────────── */}
      {step === 1 && (
        <div
          role="tabpanel"
          id={stepPanelId(1)}
          aria-labelledby={stepTabId(1)}
          className="flex flex-col gap-5"
        >
          <StepHeading
            n={2}
            title="Receive webhooks locally"
            sub="Studio delivers events straight to your handler — no tunnel, no public URL, no account."
          />

          <SnippetCard
            code={forwardEnv(forward)}
            label=".env (Studio)"
            lang="bash"
          />

          <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-4 text-xs text-zinc-400">
            <p className="font-medium text-zinc-200">Two ways to fire events</p>
            <ul className="mt-2 space-y-1.5">
              <li>
                <span className="text-zinc-300">Automatically</span> — capturing
                an order through the emulator fires{" "}
                <code className="font-mono text-zinc-300">
                  PAYMENT.CAPTURE.COMPLETED
                </code>{" "}
                at your handler.
              </li>
              <li>
                <span className="text-zinc-300">Manually</span> — pick any order
                or subscriber in the{" "}
                <Link
                  href="/dashboard/sandbox"
                  className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
                >
                  Test Lab
                </Link>{" "}
                and fire any event seeded with that record&apos;s real data.
              </li>
            </ul>
          </div>

          <SnippetCard
            code={webhookHandler}
            label="app/api/webhooks/paypal/route.ts"
            lang="ts"
          />

          <p className="text-xs text-zinc-400">
            The payload has PayPal&apos;s real shape: the capture id in{" "}
            <code className="font-mono text-zinc-400">resource.id</code> and
            your order id in{" "}
            <code className="font-mono text-zinc-400">
              supplementary_data.related_ids.order_id
            </code>{" "}
            — so lookups built offline keep resolving after you switch to the
            real sandbox. Signature verification also passes — the emulator
            answers{" "}
            <code className="font-mono text-zinc-400">
              verify-webhook-signature
            </code>{" "}
            with <code className="font-mono text-zinc-400">SUCCESS</code>.
          </p>

          <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-4 text-xs text-zinc-400">
            <p className="font-medium text-zinc-200">
              Verifying forwarded events
            </p>
            <p className="mt-1.5">
              Studio forwards PayPal&apos;s{" "}
              <code className="font-mono text-zinc-300">paypal-*</code>{" "}
              verification headers untouched. To verify a forwarded delivery,
              call{" "}
              <code className="font-mono text-zinc-300">
                verify-webhook-signature
              </code>{" "}
              with those headers plus the webhook id of the endpoint PayPal
              delivered to — with the tunnel running, that&apos;s Studio&apos;s
              auto-registered webhook:
            </p>
            {tunnelWebhookId ? (
              <div className="mt-2 flex items-center gap-2">
                <code className="rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-zinc-200">
                  {tunnelWebhookId}
                </code>
                <CopyButton text={tunnelWebhookId} label="Copy" />
              </div>
            ) : (
              <p className="mt-2 text-zinc-400">
                Start the tunnel (with credentials set) and its webhook id
                appears here — it&apos;s also shown in the tunnel popover in the
                header.
              </p>
            )}
            <p className="mt-2 text-zinc-400">
              Studio also verifies every incoming delivery itself and stamps the
              result on the forwarded request as{" "}
              <code className="font-mono text-zinc-400">
                x-studio-signature-verification
              </code>{" "}
              (verified / studio-signed / polled / unverified). A delivery that
              FAILS verification never reaches this endpoint at all — Studio
              stores it, shows it on the Webhooks page with the reason, and
              stops there.
            </p>
          </div>
        </div>
      )}

      {/* ── Step 3: Switch to real sandbox credentials ─────────────────────── */}
      {step === 2 && (
        <div
          role="tabpanel"
          id={stepPanelId(2)}
          aria-labelledby={stepTabId(2)}
          className="flex flex-col gap-5"
        >
          <StepHeading
            n={3}
            title="Switch to PayPal's sandbox"
            sub="When your integration works against the emulator, move to real sandbox credentials. The calls don't change."
          />

          <ol className="flex flex-col gap-2 text-xs text-zinc-400">
            <li className="flex gap-2">
              <span className="font-mono text-zinc-400">1.</span>
              <span>
                Go to{" "}
                <a
                  href="https://developer.paypal.com/dashboard/applications/sandbox"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
                >
                  developer.paypal.com/dashboard
                </a>{" "}
                → Apps &amp; Credentials → Sandbox.
              </span>
            </li>
            <li className="flex gap-2">
              <span className="font-mono text-zinc-400">2.</span>
              <span>
                Open your app (or create one) and copy its Client ID and Secret.
              </span>
            </li>
            <li className="flex gap-2">
              <span className="font-mono text-zinc-400">3.</span>
              <span>
                Swap the three values in your app&apos;s{" "}
                <code className="font-mono text-zinc-300">.env</code> and
                restart. If you use the official SDK, it now talks to the real
                sandbox automatically.
              </span>
            </li>
          </ol>

          <SnippetCard code={goLiveEnv} label=".env (your app)" lang="bash" />

          <p className="text-xs text-zinc-400">
            Want this dashboard to show your real sandbox data too? Add the same
            credentials to Studio&apos;s own{" "}
            <code className="font-mono text-zinc-400">.env.local</code> and
            restart Studio.
          </p>

          <SnippetCard
            code={goLiveStudioEnv}
            label=".env.local (Studio)"
            lang="bash"
          />

          <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-4 text-xs text-zinc-400">
            The calls are identical across environments — only the credentials
            and <code className="font-mono text-zinc-200">PAYPAL_API_BASE</code>{" "}
            differ. Nothing in your integration code changes.
          </div>
        </div>
      )}
    </div>
  );
}
