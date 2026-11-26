"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { CopyButton } from "@/components/ui/copy-button";
import { SnippetCard } from "@/components/ui/snippet-card";
import { Button } from "@/components/ui/button";
import { onTabKeyDown } from "@/components/ui/tab-keys";
import {
  djangoUrls,
  djangoWebhookHandler,
  envOffline,
  fetchClient,
  forwardEnv,
  httpRecipe,
  laravelCsrfExempt,
  laravelServicesConfig,
  laravelWebhookHandler,
  nextWebhookHandler,
  pythonSdkOverride,
  sandboxAppEnv,
  sdkInit,
  sdkOfflineRun,
  sdkShimScriptTag,
  serverAction,
  paypalEmulatorRedirect,
} from "@/components/dashboard/connect-snippets";
import { ForwardTargetForm } from "@/components/dashboard/settings-forward-target";
import { FireAtHandler } from "@/components/dashboard/connect-fire";
import { MODE_CONTROL_LABEL, MODE_LABEL } from "@/lib/mode-copy";
import { navLabel } from "@/components/layout/nav-items";
import type { PayPalEmulatorMode } from "@/lib/mode-copy";
// Type-only: lib/env is server-only, and an erased import pulls in nothing at
// runtime.
import type { ForwardUrlSource } from "@/lib/env";
import { Card } from "@/components/ui/card";
import { ADD_SANDBOX_HINT } from "@/lib/setup-credentials";
import type { SnippetLang } from "@/lib/highlight";

interface Props {
  mode: PayPalEmulatorMode;
  /**
   * PayPal Emulator's recording proxy: the one base URL every tab and step hands out,
   * and where the SDK preload sends PayPal calls.
   */
  proxyUrl: string;
  /** PayPal Emulator's v6 web SDK shim, the script a page swaps in to click PayPal's button offline. */
  sdkShimUrl: string;
  /** The forward target in effect and where it came from, or null (#1244). */
  forward: { url: string; source: ForwardUrlSource } | null;
  /** A Settings target PAYPAL_EMULATOR_FORWARD_URL is outranking, or null. */
  shadowedForward: string | null;
  /**
   * The `PAYPAL_WEBHOOK_ID` a handler verifies with (`handlerWebhookId`):
   * the emulator's on the emulator target, tunnel or not; on PayPal's
   * sandbox the tunnel endpoint's id while the tunnel has one, else null,
   * because then it is the id of the endpoint PayPal delivers to.
   */
  webhookId: string | null;
  /** Whether `webhookId` is the tunnel's auto-registered endpoint. */
  tunnelWebhookActive: boolean;
  /** The `PAYPAL-CERT-URL` on deliveries PayPal Emulator signs. */
  certUrl: string;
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
        <h2 className="text-sm font-semibold text-zinc-100">{title}</h2>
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

type Lang = "sdk" | "fetch" | "action" | "http";

// The SDK leads and stays the default (#308); the HTTP recipe for every other
// language goes last (#1031).
const FLAVORS = [
  ["sdk", "Official SDK"],
  ["fetch", "Fetch client (offline)"],
  ["action", "Server Action"],
  ["http", "HTTP (any language)"],
] as const;

const stepTabId = (id: number) => `connect-step-tab-${id}`;
const stepPanelId = (id: number) => `connect-step-panel-${id}`;
const flavorTabId = (value: Lang) => `connect-flavor-tab-${value}`;
const flavorPanelId = (value: Lang) => `connect-flavor-panel-${value}`;

type Framework = "next" | "laravel" | "django";

// Step 2's handler frameworks (#1240). Next.js leads, as the one step 1's
// Fetch client and Server Action flavors already assume.
const FRAMEWORKS = [
  ["next", "Next.js"],
  ["laravel", "Laravel (PHP)"],
  ["django", "Django (Python)"],
] as const;

/** The files each framework's handler takes, in the order they are edited. */
const HANDLER_CARDS: Record<
  Framework,
  readonly { code: string; label: string; lang: SnippetLang }[]
> = {
  next: [
    {
      code: nextWebhookHandler,
      label: "app/api/webhooks/paypal/route.ts",
      lang: "ts",
    },
  ],
  laravel: [
    { code: laravelWebhookHandler, label: "routes/web.php", lang: "php" },
    { code: laravelServicesConfig, label: "config/services.php", lang: "php" },
    { code: laravelCsrfExempt, label: "bootstrap/app.php", lang: "php" },
  ],
  django: [
    { code: djangoWebhookHandler, label: "views.py", lang: "python" },
    { code: djangoUrls, label: "urls.py", lang: "python" },
  ],
};

const frameworkTabId = (value: Framework) => `connect-handler-tab-${value}`;
const frameworkPanelId = (value: Framework) => `connect-handler-panel-${value}`;

// The tablist keyboard layer lives in components/ui/tab-keys.ts — the
// Settings page is the third tablist to need it (#274).

export function ConnectWizard({
  mode,
  proxyUrl,
  sdkShimUrl,
  forward,
  shadowedForward,
  webhookId,
  tunnelWebhookActive,
  certUrl,
}: Props) {
  const [step, setStep] = useState(0);
  const [lang, setLang] = useState<Lang>("sdk");
  // Step 2's handler framework. Held here, not in the step's panel, so
  // switching step tabs and back keeps it; a reload starts on Next.js. It is
  // not step 1's flavor: those are client styles, not server frameworks.
  const [framework, setFramework] = useState<Framework>("next");
  // The forward target field, so the fire control's no-target refusal can
  // put focus where the fix is typed (#1248).
  const forwardField = useRef<HTMLInputElement>(null);

  // ── Mode pill ───────────────────────────────────────────────────────────────

  const modePill =
    mode === "offline" ? (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-violet-800/60 bg-violet-950/40 px-2.5 py-1 font-mono text-xs text-violet-300">
        <span className="h-1.5 w-1.5 rounded-full bg-violet-400" />
        {MODE_LABEL.offline}
      </span>
    ) : (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-green-900 bg-green-950/40 px-2.5 py-1 font-mono text-xs text-green-400">
        <span className="h-1.5 w-1.5 rounded-full bg-green-400" />
        {MODE_LABEL.sandbox}
      </span>
    );

  return (
    <div className="flex flex-col gap-6">
      {/* Status row */}
      <Card className="flex flex-wrap items-center gap-3">
        {modePill}
        <p className="text-xs text-zinc-400">
          {mode === "offline" ? (
            <>
              PayPal Emulator is serving a PayPal API emulator behind its
              recording proxy at{" "}
              <code className="font-mono text-zinc-200">{proxyUrl}</code>. Point
              your app there and every call lands on {navLabel("requests")}.
              Build against it with the official SDK and a small preload, or
              with the Fetch client below (no account needed), then switch to
              PayPal&apos;s sandbox in step 3.
            </>
          ) : (
            <>
              PayPal Emulator&apos;s API target is PayPal&apos;s sandbox, so the
              recording proxy at{" "}
              <code className="font-mono text-zinc-200">{proxyUrl}</code>{" "}
              forwards there and the emulator at{" "}
              <code className="font-mono text-zinc-200">/api/mock</code> is
              disabled. Switch back with{" "}
              <span className="font-mono text-zinc-200">
                {MODE_CONTROL_LABEL}
              </span>{" "}
              in the sidebar (or load sample data in Settings) to bring the
              emulator back.
            </>
          )}
        </p>
      </Card>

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
            sub="Use the official SDK for what you ship. To build offline against the local emulator, run it with a small preload, or use the Fetch client, which takes one base URL. Any other language calls that base URL over HTTP. No offline path needs an account."
          />

          {/* One base URL for every flavor below: the recording proxy, so a
              call made from any tab is recorded (#1016). */}
          <SnippetCard
            code={envOffline(proxyUrl)}
            label=".env (your app)"
            lang="bash"
            copyAriaLabel="Copy .env (your app)"
          />

          {/* Client-flavor sub-tabs */}
          <div
            role="tablist"
            aria-label="Client flavor"
            onKeyDown={onTabKeyDown}
            className="flex gap-2"
          >
            {FLAVORS.map(([value, label]) => (
              <Button
                key={value}
                variant="ghost"
                size="none"
                role="tab"
                id={flavorTabId(value)}
                aria-selected={lang === value}
                aria-controls={
                  lang === value ? flavorPanelId(value) : undefined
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
            id={flavorPanelId(lang)}
            aria-labelledby={flavorTabId(lang)}
            className="flex flex-col gap-5"
          >
            {lang === "sdk" && (
              <>
                <SnippetCard code={sdkInit} label="lib/paypal.ts" lang="ts" />
                <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-4 text-xs text-zinc-400">
                  <p className="font-medium text-zinc-200">
                    Run the official SDK offline
                  </p>
                  <p className="mt-1.5">
                    The SDK has no base URL setting, so it always calls
                    PayPal&apos;s sandbox host. Save this preload in your
                    app&apos;s root folder and start your app with it: calls to
                    PayPal&apos;s sandbox API go to PayPal Emulator instead, and
                    every other host is left alone. Your code does not change.
                  </p>
                </div>
                <SnippetCard
                  code={paypalEmulatorRedirect}
                  label="paypal-emulator-redirect.mjs"
                  lang="ts"
                />
                <SnippetCard
                  code={sdkOfflineRun(proxyUrl)}
                  label="terminal"
                  lang="bash"
                />
                <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-4 text-xs text-zinc-400">
                  <p className="font-medium text-zinc-200">
                    Click PayPal&apos;s button offline
                  </p>
                  <p className="mt-1.5">
                    PayPal&apos;s v6 web SDK only runs from paypal.com, so its
                    button cannot approve an order PayPal Emulator created.
                    Change one line, the SDK&apos;s script tag, and PayPal
                    Emulator&apos;s shim stands in: the PayPal button opens
                    PayPal Emulator&apos;s checkout page and your{" "}
                    <code className="font-mono">onApprove</code> runs. It covers
                    PayPal one-time payments, subscriptions and saving PayPal.
                    Every other payment method, Venmo, Pay Later, Apple Pay,
                    Google Pay and card fields among them, reports ineligible,
                    so test those against PayPal&apos;s sandbox.
                  </p>
                </div>
                <SnippetCard
                  code={sdkShimScriptTag(sdkShimUrl)}
                  label="your checkout page"
                  lang="html"
                />
                <p className="text-xs text-zinc-400">
                  Running PayPal&apos;s own v6 web SDK sample? The{" "}
                  <Link
                    href="/docs/examples/paypal-v6-sample"
                    className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
                  >
                    v6 sample recipe
                  </Link>{" "}
                  puts the same preload in the sample&apos;s{" "}
                  <code className="font-mono text-zinc-300">.env</code>, swaps
                  the script, and lists what the shim does not do. Prefer no
                  preload? Use the{" "}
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
              <SnippetCard
                code={fetchClient}
                label="lib/paypal-offline.ts"
                lang="ts"
              />
            )}
            {lang === "action" && (
              <SnippetCard
                code={serverAction}
                label="app/checkout/actions.ts"
                lang="ts"
              />
            )}
            {lang === "http" && (
              <>
                <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-4 text-xs text-zinc-400">
                  <p className="font-medium text-zinc-200">
                    Any language, over HTTP
                  </p>
                  <p className="mt-1.5">
                    The local emulator speaks PayPal&apos;s REST API, so any
                    HTTP client works against the recording proxy. These two
                    calls are the whole handshake, a token and then an order,
                    and both land on {navLabel("requests")}. Paste them into a
                    terminal with curl and jq installed. PayPal&apos;s server
                    SDKs fix their hosts in code, so the notes below say which
                    one can be pointed at PayPal Emulator, and what to do for
                    the rest.
                  </p>
                </div>
                <SnippetCard
                  code={httpRecipe(proxyUrl)}
                  label="terminal"
                  lang="bash"
                  copyAriaLabel="Copy terminal recipe"
                />
                <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-4 text-xs text-zinc-400">
                  <p className="font-medium text-zinc-200">
                    PayPal&apos;s Python SDK
                  </p>
                  <p className="mt-1.5">
                    It has no base URL option, but its host table is a public
                    class setting. One assignment before you build the client
                    points the token exchange and every API call at{" "}
                    <code className="font-mono">PAYPAL_API_BASE</code>.
                  </p>
                </div>
                <SnippetCard
                  code={pythonSdkOverride}
                  label="app.py"
                  lang="python"
                  copyAriaLabel="Copy app.py"
                />
                <p className="text-xs text-zinc-400">
                  PayPal&apos;s PHP, Java and .NET SDKs keep their hosts in
                  private code with no setting to change them, so call the REST
                  API with your language&apos;s HTTP client against{" "}
                  <code className="font-mono text-zinc-300">
                    PAYPAL_API_BASE
                  </code>
                  , the same two requests as the curl above.
                </p>
              </>
            )}
          </div>

          <p className="text-xs text-zinc-400">
            Orders you create land on{" "}
            <Link
              href="/dashboard/payments"
              className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
            >
              {navLabel("payments")}
            </Link>{" "}
            in real time, right next to the seeded sample data, and every call
            your app makes is listed on{" "}
            <Link
              href="/dashboard/requests"
              className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
            >
              {navLabel("requests")}
            </Link>
            .
          </p>
          <p className="text-xs text-zinc-400">
            The same snippets, with how to check each one worked and what
            changes on the sandbox, are in the{" "}
            <Link
              href="/docs/guides/point-your-app"
              className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
            >
              point your app at it
            </Link>{" "}
            guide.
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
            sub="PayPal Emulator delivers events straight to your handler: no tunnel, no public URL, no account."
          />

          {/* The Settings control itself, with its Server Action (#1244): a
              save applies to the next delivery, every tab's header chip
              follows, and Settings shows the same value. */}
          <ForwardTargetForm
            current={forward?.url ?? ""}
            source={forward?.source ?? null}
            shadowed={shadowedForward}
            fieldRef={forwardField}
          />

          <p className="text-xs text-zinc-400">
            Starting PayPal Emulator from a script, or forwarding to another
            machine (a LAN host or a container)? Set{" "}
            <code className="font-mono text-zinc-300">
              PAYPAL_EMULATOR_FORWARD_URL
            </code>{" "}
            in PayPal Emulator&apos;s environment instead. It outranks this
            field.
          </p>
          <SnippetCard
            code={forwardEnv(forward?.url ?? null)}
            label="PayPal Emulator's environment (alternative)"
            lang="bash"
            copyAriaLabel="Copy PayPal Emulator's environment (alternative)"
          />

          <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-4 text-xs text-zinc-400">
            <p className="font-medium text-zinc-200">
              No PayPal SDK ships a verify method
            </p>
            <p className="mt-1.5">
              POST{" "}
              <code className="font-mono text-zinc-300">
                verify-webhook-signature
              </code>{" "}
              yourself, with the raw body and your webhook id, as the handler
              below does. To verify with no API call at all, check the signature
              against the certificate instead:{" "}
              <Link
                href="/docs/webhooks#self-verification-paypals-own-code-unchanged"
                className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
              >
                self-verification
              </Link>
              .
            </p>
          </div>

          {/* Handler framework sub-tabs (#1240): the step 1 tablist's markup
              and keyboard layer, with state of its own. */}
          <div
            role="tablist"
            aria-label="Handler framework"
            onKeyDown={onTabKeyDown}
            className="flex gap-2"
          >
            {FRAMEWORKS.map(([value, label]) => (
              <Button
                key={value}
                variant="ghost"
                size="none"
                role="tab"
                id={frameworkTabId(value)}
                aria-selected={framework === value}
                aria-controls={
                  framework === value ? frameworkPanelId(value) : undefined
                }
                tabIndex={framework === value ? 0 : -1}
                onClick={() => setFramework(value)}
                className={`rounded-md border px-3 py-1.5 text-xs ${
                  framework === value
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
            id={frameworkPanelId(framework)}
            aria-labelledby={frameworkTabId(framework)}
            className="flex flex-col gap-5"
          >
            {HANDLER_CARDS[framework].map((card) => (
              <SnippetCard
                key={card.label}
                code={card.code}
                label={card.label}
                lang={card.lang}
                copyAriaLabel={`Copy ${card.label}`}
              />
            ))}
          </div>

          <p className="text-xs text-zinc-400">
            The payload has PayPal&apos;s real shape: the capture id in{" "}
            <code className="font-mono text-zinc-400">resource.id</code> and
            your order id in{" "}
            <code className="font-mono text-zinc-400">
              supplementary_data.related_ids.order_id
            </code>
            , a renewal&apos;s subscription in{" "}
            <code className="font-mono text-zinc-400">
              billing_agreement_id
            </code>
            , so lookups built offline keep resolving after you switch to the
            real sandbox. The emulator&apos;s{" "}
            <code className="font-mono text-zinc-400">
              verify-webhook-signature
            </code>{" "}
            recomputes the signature and answers{" "}
            <code className="font-mono text-zinc-400">SUCCESS</code> only for a
            delivery nobody changed.
          </p>

          <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-4 text-xs text-zinc-400">
            <p className="font-medium text-zinc-200">Verify deliveries</p>
            <p className="mt-1.5">
              Your app&apos;s{" "}
              <code className="font-mono text-zinc-300">.env</code>: the webhook
              id the handler above sends with each verification.
            </p>
            {webhookId === null ? (
              <p className="mt-2">
                On PayPal&apos;s sandbox,{" "}
                <code className="font-mono text-zinc-300">
                  PAYPAL_WEBHOOK_ID
                </code>{" "}
                is the id of the endpoint PayPal delivers to, which PayPal
                Emulator does not know. Start the tunnel and its endpoint&apos;s
                id appears here, or use the id of the endpoint you registered in
                your PayPal app.
              </p>
            ) : (
              <>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <code className="min-w-0 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono break-all text-zinc-200">
                    PAYPAL_WEBHOOK_ID={webhookId}
                  </code>
                  <CopyButton
                    text={`PAYPAL_WEBHOOK_ID=${webhookId}`}
                    label="Copy"
                    ariaLabel="Copy webhook id"
                  />
                </div>
                <p className="mt-1.5">
                  {tunnelWebhookActive
                    ? "This is the tunnel's auto-registered endpoint, the one PayPal delivers to and signs as. It is also in the tunnel popover in the header."
                    : "Deliveries to an endpoint you registered at your forward target with POST /v1/notifications/webhooks are signed as that endpoint's id instead."}
                </p>
              </>
            )}
            <p className="mt-3">
              Certificate URL on deliveries PayPal Emulator signs, the{" "}
              <code className="font-mono text-zinc-300">PAYPAL-CERT-URL</code>{" "}
              header self-verification downloads:
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <code className="min-w-0 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono break-all text-zinc-200">
                {certUrl}
              </code>
              <CopyButton
                text={certUrl}
                label="Copy"
                ariaLabel="Copy certificate URL"
              />
            </div>
            {mode !== "offline" && (
              <p className="mt-1.5">
                Deliveries from PayPal&apos;s sandbox carry PayPal&apos;s own
                certificate URL. This one is served by the emulator, which is
                off while the API target is PayPal&apos;s sandbox.
              </p>
            )}
            <p className="mt-3">
              PayPal Emulator forwards PayPal&apos;s{" "}
              <code className="font-mono text-zinc-300">paypal-*</code>{" "}
              verification headers untouched, and verifies every incoming
              delivery itself, stamping the result on the forwarded request as{" "}
              <code className="font-mono text-zinc-400">
                x-paypal-emulator-signature-verification
              </code>{" "}
              (verified / paypal-emulator-signed / polled / unverified). A
              delivery that FAILS verification never reaches your handler at
              all. PayPal Emulator stores it, shows it on the Webhooks page with
              the reason, and stops there.
            </p>
          </div>

          <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-4 text-xs text-zinc-400">
            <p className="font-medium text-zinc-200">Fire an event</p>
            <div className="mt-2">
              <FireAtHandler
                mode={mode}
                onNoTarget={() => forwardField.current?.focus()}
              />
            </div>
            <ul className="mt-3 space-y-1.5">
              <li>
                <span className="text-zinc-300">Automatically</span>: capturing
                an order through the emulator fires{" "}
                <code className="font-mono text-zinc-300">
                  PAYMENT.CAPTURE.COMPLETED
                </code>{" "}
                at your handler.
              </li>
              <li>
                <span className="text-zinc-300">Manually</span>: pick any order
                or subscriber in the{" "}
                <Link
                  href="/dashboard/sandbox"
                  className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
                >
                  Test Lab
                </Link>{" "}
                and fire any event seeded with that record&apos;s real data:
                Renew now and Fail payment on a subscriber reach the renewal and
                failed payment branches.
              </li>
            </ul>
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
                Swap the client id and secret in your app&apos;s{" "}
                <code className="font-mono text-zinc-300">.env</code> for that
                pair and restart. Keep{" "}
                <code className="font-mono text-zinc-300">
                  PAYPAL_API_BASE={proxyUrl}
                </code>
                , the base URL from step 1. This is YOUR app&apos;s
                configuration, and PayPal Emulator never rewrites it.
              </span>
            </li>
            <li className="flex gap-2">
              <span className="font-mono text-zinc-400">4.</span>
              <span>
                Add the same app to PayPal Emulator {ADD_SANDBOX_HINT}, then
                switch PayPal Emulator&apos;s own API target with{" "}
                <span className="font-mono text-zinc-300">
                  {MODE_CONTROL_LABEL}
                </span>{" "}
                in the sidebar. Adding an app stores and selects it, and does
                not move PayPal Emulator off the emulator by itself. Until you
                switch, your app&apos;s calls, real credentials and all, still
                reach the emulator. The proxy follows that target, so the same
                base URL now reaches PayPal&apos;s sandbox, every call stays
                recorded, and this dashboard shows your sandbox data. The proxy
                relays your{" "}
                <code className="font-mono text-zinc-300">Authorization</code>{" "}
                header unchanged; it never signs a call with the sandbox app
                selected in the header.
              </span>
            </li>
          </ol>

          <SnippetCard
            code={sandboxAppEnv(proxyUrl)}
            label=".env (your app)"
            lang="bash"
            copyAriaLabel="Copy .env (your app)"
          />

          <p className="text-xs text-zinc-400">
            The snippet&apos;s second option points your app straight at
            PayPal&apos;s sandbox. It works whatever PayPal Emulator&apos;s API
            target is, but it bypasses PayPal Emulator, so calls made that way
            are not recorded on {navLabel("requests")}. PayPal Emulator keeps
            its own copy of the credentials either way, so there is no second
            .env file to edit and nothing to restart.
          </p>

          <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-4 text-xs text-zinc-400">
            The calls are identical across environments: through the proxy, only
            the client id and secret change. Nothing in your integration code
            changes.
          </div>
        </div>
      )}
    </div>
  );
}
