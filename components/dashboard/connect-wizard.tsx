"use client";

import { useState } from "react";
import type { KeyboardEvent } from "react";
import Link from "next/link";
import { CopyButton } from "@/components/ui/copy-button";
import { Button } from "@/components/ui/button";
import type { StudioMode } from "@/lib/env";

interface Props {
  mode: StudioMode;
  mockUrl: string;
  forwardUrl: string;
  /** PayPal webhook id of the tunnel's auto-registered endpoint, if active. */
  tunnelWebhookId: string | null;
}

// ─── Minimal syntax highlighter ───────────────────────────────────────────────
//
// Self-contained, dependency-free token colouring for the few TS / shell
// snippets shown here. Anything it doesn't recognise renders as plain text, so
// it can never break the snippet — just colour less of it.

type TokenType =
  | "comment"
  | "string"
  | "number"
  | "keyword"
  | "literal"
  | "type"
  | "plain";

const TOKEN_CLASS: Record<TokenType, string> = {
  comment: "text-zinc-400 italic",
  string: "text-emerald-400",
  number: "text-amber-300",
  keyword: "text-violet-400",
  literal: "text-amber-300",
  type: "text-sky-300",
  plain: "",
};

interface Token {
  type: TokenType;
  value: string;
}

function splitByRegex(
  code: string,
  re: RegExp,
  groupTypes: TokenType[],
): Token[] {
  const out: Token[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last)
      out.push({ type: "plain", value: code.slice(last, m.index) });
    let type: TokenType = "plain";
    for (let i = 0; i < groupTypes.length; i++) {
      const groupType = groupTypes[i];
      if (groupType !== undefined && m[i + 1] !== undefined) {
        type = groupType;
        break;
      }
    }
    out.push({ type, value: m[0] });
    last = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex++;
  }
  if (last < code.length) out.push({ type: "plain", value: code.slice(last) });
  return out;
}

function tokenize(code: string, lang: "ts" | "bash"): Token[] {
  if (lang === "bash") {
    const re =
      /(#[^\n]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(^[A-Za-z_][A-Za-z0-9_]*(?==))/gm;
    return splitByRegex(code, re, ["comment", "string", "type"]);
  }
  const re =
    /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\b\d+(?:\.\d+)?\b)|(\b(?:const|let|var|function|async|await|return|import|from|export|new|if|else|switch|case|break|default|type|interface|extends|implements|of|in|as|void|typeof|class|public|private|readonly|for|while|throw|try|catch)\b)|(\b(?:true|false|null|undefined|this)\b)|(\b[A-Z][A-Za-z0-9_]*\b)/g;
  return splitByRegex(code, re, [
    "comment",
    "string",
    "number",
    "keyword",
    "literal",
    "type",
  ]);
}

function Highlighted({ code, lang }: { code: string; lang: "ts" | "bash" }) {
  return (
    <>
      {tokenize(code, lang).map((t, i) =>
        t.type === "plain" ? (
          t.value
        ) : (
          <span key={i} className={TOKEN_CLASS[t.type]}>
            {t.value}
          </span>
        ),
      )}
    </>
  );
}

// ─── Code block ─────────────────────────────────────────────────────────────

function CodeBlock({
  code,
  label,
  lang = "ts",
}: {
  code: string;
  label: string;
  lang?: "ts" | "bash";
}) {
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950">
      <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-1.5">
        <span className="font-mono text-[11px] text-zinc-400">{label}</span>
        <CopyButton text={code} label="Copy" />
      </div>
      <pre className="overflow-x-auto p-3.5 text-xs leading-relaxed text-zinc-300">
        <code>
          <Highlighted code={code} lang={lang} />
        </code>
      </pre>
    </div>
  );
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

  const forward = forwardUrl || "http://localhost:3000/api/webhooks/paypal";

  // ── Snippets ──────────────────────────────────────────────────────────────

  const sdkInit = `// lib/paypal.ts — the official PayPal server SDK (sandbox + production)
import { Client, Environment } from "@paypal/paypal-server-sdk";

export const paypal = new Client({
  clientCredentialsAuthCredentials: {
    oAuthClientId: process.env.PAYPAL_CLIENT_ID!,
    oAuthClientSecret: process.env.PAYPAL_CLIENT_SECRET!,
  },
  environment:
    process.env.PAYPAL_ENVIRONMENT === "live"
      ? Environment.Production
      : Environment.Sandbox,
});

// The SDK talks to PayPal's sandbox/production hosts. For offline development
// against the emulator, use the Fetch client tab: the same Orders/Subscriptions
// calls, pointed at PAYPAL_API_BASE. Ship the SDK for sandbox and live.`;

  const envOffline = `# .env — point the fetch client at Studio's emulator (no account needed)
PAYPAL_API_BASE=${mockUrl}
PAYPAL_CLIENT_ID=studio-mock
PAYPAL_CLIENT_SECRET=studio-mock`;

  const fetchClient = `// lib/paypal-offline.ts — one tiny client that works against the emulator
// AND PayPal. Only PAYPAL_API_BASE changes between offline and live.
import { randomUUID } from "node:crypto";

const API = process.env.PAYPAL_API_BASE ?? "https://api-m.sandbox.paypal.com";

async function token(): Promise<string> {
  const auth = Buffer.from(
    \`\${process.env.PAYPAL_CLIENT_ID}:\${process.env.PAYPAL_CLIENT_SECRET}\`,
  ).toString("base64");

  const res = await fetch(\`\${API}/v1/oauth2/token\`, {
    method: "POST",
    headers: {
      Authorization: \`Basic \${auth}\`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) {
    throw new Error(\`PayPal auth failed (\${res.status}): \${await res.text()}\`);
  }
  const data = (await res.json()) as { access_token: string };
  return data.access_token;
}

export async function createOrder(value: string, currency = "USD") {
  const res = await fetch(\`\${API}/v2/checkout/orders\`, {
    method: "POST",
    headers: {
      Authorization: \`Bearer \${await token()}\`,
      "Content-Type": "application/json",
      // Idempotency: if you retry this call, reuse the SAME id — PayPal then
      // returns the original order instead of creating a duplicate.
      "PayPal-Request-Id": randomUUID(),
    },
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: currency, value } }],
    }),
  });
  if (!res.ok) {
    throw new Error(\`Create order failed (\${res.status}): \${await res.text()}\`);
  }
  return res.json();
}

export async function captureOrder(orderId: string) {
  const res = await fetch(\`\${API}/v2/checkout/orders/\${orderId}/capture\`, {
    method: "POST",
    headers: {
      Authorization: \`Bearer \${await token()}\`,
      "Content-Type": "application/json",
      "PayPal-Request-Id": randomUUID(),
    },
  });
  if (!res.ok) {
    throw new Error(\`Capture failed (\${res.status}): \${await res.text()}\`);
  }
  return res.json();
}`;

  const serverAction = `// app/checkout/actions.ts — a Next.js Server Action
"use server";

import { createOrder, captureOrder } from "@/lib/paypal-offline";

export async function startCheckout(amount: string) {
  const order = await createOrder(amount); // hits Studio's emulator offline
  // persist order.id against the user's cart, then send them to approve it…
  return { id: order.id, status: order.status };
}

export async function finishCheckout(orderId: string) {
  const capture = await captureOrder(orderId);
  // capture.status === "COMPLETED" — Studio also fires the webhook to your app
  return capture;
}`;

  const forwardEnv = `# .env (Studio) — where Studio delivers webhook events
STUDIO_FORWARD_URL=${forward}`;

  const webhookHandler = `// app/api/webhooks/paypal/route.ts — your handler
// With real PayPal, verify each delivery first: POST the forwarded paypal-*
// headers + your webhook id to /v1/notifications/verify-webhook-signature.
export async function POST(req: Request) {
  const event = await req.json();

  switch (event.event_type) {
    case "PAYMENT.CAPTURE.COMPLETED": {
      // resource.id is the CAPTURE id — the order id you stored at create
      // time arrives in supplementary_data. PayPal and the emulator agree.
      const orderId =
        event.resource.supplementary_data?.related_ids?.order_id;
      await markOrderPaid(orderId, { captureId: event.resource.id });
      break;
    }
    case "BILLING.SUBSCRIPTION.ACTIVATED":
      await activateSubscription(event.resource.id);
      break;
  }

  return new Response("ok");
}`;

  const goLiveEnv = `# .env (your app) — switch from the emulator to PayPal's sandbox.
# Grab the values from your sandbox app at
# developer.paypal.com/dashboard → Apps & Credentials → Sandbox.
PAYPAL_API_BASE=https://api-m.sandbox.paypal.com
PAYPAL_CLIENT_ID=<your sandbox client id>
PAYPAL_CLIENT_SECRET=<your sandbox secret>`;

  const goLiveStudioEnv = `# .env.local (Studio) — add the same credentials so this dashboard
# shows your real sandbox data instead of the offline sample set.
PAYPAL_CLIENT_ID=<your sandbox client id>
PAYPAL_CLIENT_SECRET=<your sandbox secret>
PAYPAL_ENVIRONMENT=sandbox`;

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
                <CodeBlock code={sdkInit} label="lib/paypal.ts" lang="ts" />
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
                <CodeBlock code={envOffline} label=".env" lang="bash" />
                <CodeBlock
                  code={fetchClient}
                  label="lib/paypal-offline.ts"
                  lang="ts"
                />
              </>
            )}
            {lang === "action" && (
              <CodeBlock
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

          <CodeBlock code={forwardEnv} label=".env (Studio)" lang="bash" />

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

          <CodeBlock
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

          <CodeBlock code={goLiveEnv} label=".env (your app)" lang="bash" />

          <p className="text-xs text-zinc-400">
            Want this dashboard to show your real sandbox data too? Add the same
            credentials to Studio&apos;s own{" "}
            <code className="font-mono text-zinc-400">.env.local</code> and
            restart Studio.
          </p>

          <CodeBlock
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
