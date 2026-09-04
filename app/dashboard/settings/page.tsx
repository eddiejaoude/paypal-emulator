import Link from "next/link";
import {
  hasCredentials,
  hasSecret,
  getMaskedClientId,
  getMaskedSecret,
  getRawEnvironmentSetting,
  getMode,
  getApiBase,
  getClientId,
  getForwardUrl,
  hasForwardUrl,
  type StudioMode,
} from "@/lib/env";
import { CopyButton } from "@/components/ui/copy-button";
import { ResetButton } from "@/components/dashboard/settings-reset";
import { SyncSettingsForm } from "@/components/dashboard/settings-sync";
import { ChaosSettingsForm } from "@/components/dashboard/settings-chaos";
import { CHAOS_OFF } from "@/lib/chaos";
import { getChaosSettings } from "@/lib/emulator/chaos";
import { getEventCount } from "@/lib/webhook-store";
import { getConfig, getAllSyncMeta } from "@/lib/sync-store";
import {
  API_REQUEST_LIMIT,
  SYNC_RUN_LIMIT,
  WEBHOOK_DELIVERY_LIMIT,
} from "@/lib/diagnostics";
import { DiagnosticBundleSection } from "@/components/dashboard/diagnostic-bundle";
import { CassetteSettings } from "@/components/dashboard/settings-cassette";
import { cassetteSettings } from "@/lib/cassette-store";
import { CredentialsSection } from "@/components/dashboard/settings-credentials";
import { listProfileSummaries } from "@/lib/credential-profiles";
import { recentTokenExchanges } from "@/lib/token-inspector";
import { IconExternal, IconWarn } from "@/components/ui/icons";

import type { Metadata } from "next";

// Not a rail page (it hangs off the sidebar footer), so its name is defined
// here rather than in nav-items.ts.
export const metadata: Metadata = { title: "Settings" };

// ─── Icons (local — not shared) ──────────────────────────────────────────────

function IconCheck() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M5 8l2 2 4-4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconWizard() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M8 1l1.5 3.5L13 6l-3.5 1.5L8 11l-1.5-3.5L3 6l3.5-1.5L8 1Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M3 11l.75 1.75L5.5 13l-1.75.75L3 15l-.75-1.75L.5 13l1.75-.75L3 11Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// ─── Shared sub-components ────────────────────────────────────────────────────

function SectionLabel({
  title,
  description,
}: {
  title: string;
  description: string;
}) {
  return (
    <div className="mb-3">
      <h2 className="text-sm font-semibold text-zinc-200">{title}</h2>
      <p className="mt-0.5 text-xs text-zinc-400">{description}</p>
    </div>
  );
}

function CredentialRow({
  label,
  value,
  configured,
  note,
  neutralWhenMissing = false,
}: {
  label: string;
  value: string;
  configured: boolean;
  note?: string;
  /** Absence is an expected state (offline mode, optional vars) — show a
   *  neutral "Not set" chip instead of a red "Missing" warning. */
  neutralWhenMissing?: boolean;
}) {
  return (
    <div
      data-credential={label}
      className="flex items-center justify-between gap-4 border-b border-zinc-800 px-4 py-3.5 last:border-0"
    >
      <div className="min-w-0">
        <p className="font-mono text-xs font-medium text-zinc-400">{label}</p>
        {note && <p className="mt-0.5 text-xs text-zinc-400">{note}</p>}
      </div>
      <div className="flex flex-shrink-0 items-center gap-2.5">
        <span className="font-mono text-xs text-zinc-300">{value}</span>
        <span
          className={`flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs ${
            configured
              ? "border-green-900/50 bg-green-950/40 text-green-400"
              : neutralWhenMissing
                ? "border-zinc-700 bg-zinc-800 text-zinc-400"
                : "border-red-900/50 bg-red-950/40 text-red-400"
          }`}
        >
          {configured ? (
            <IconCheck />
          ) : neutralWhenMissing ? null : (
            <IconWarn size={12} />
          )}
          {configured ? "Set" : neutralWhenMissing ? "Not set" : "Missing"}
        </span>
      </div>
    </div>
  );
}

/**
 * What the literal PAYPAL_ENVIRONMENT value means at runtime.
 *
 * The row prints the raw value, so the resolved behaviour has to sit next to
 * it: `offline` is not a value the PayPal client can target (it pins the
 * built-in emulator), and anything unset or unrecognised falls back to sandbox
 * rather than failing.
 *
 * The mode resolver gets the last word, so the note has to defer to it too:
 * without credentials there is nothing to call, and loading sample data parks
 * Studio offline even when credentials are present. Announcing "real money"
 * while every request goes to the emulator would be the same class of lie this
 * row exists to remove — and would contradict the Mode card above it.
 */
function environmentNote(
  raw: string | null,
  mode: StudioMode,
  apiBase: string,
  credentialsOk: boolean,
): string {
  if (raw === "offline") return `Offline → the built-in emulator at ${apiBase}`;

  const target =
    raw === null
      ? "Unset → sandbox"
      : raw === "sandbox"
        ? "PayPal's sandbox"
        : raw === "live"
          ? "PayPal live (real money)"
          : "Not a recognised value → sandbox";

  if (mode === "offline") {
    const why = credentialsOk
      ? "sample data is loaded"
      : "no credentials are set";
    return `${target} — but ${why}, so Studio is offline: emulator at ${apiBase}`;
  }
  return `${target}. API base: ${apiBase}`;
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function SettingsPage() {
  // Safe to call even before npm install — all catch(() => ...) below
  const [
    eventCount,
    syncDaysStr,
    syncMeta,
    cassette,
    chaos,
    profiles,
    tokenExchanges,
  ] = await Promise.all([
    getEventCount().catch(() => 0),
    getConfig("sync_days", "7").catch(() => "7"),
    getAllSyncMeta().catch(() => []),
    cassetteSettings().catch(() => ({
      mode: "off" as const,
      strict: false,
      session: null,
      cassettes: [],
    })),
    getChaosSettings().catch(() => CHAOS_OFF),
    listProfileSummaries().catch(() => []),
    recentTokenExchanges().catch(() => []),
  ]);
  const syncDays = parseInt(syncDaysStr, 10);
  const hasSyncedData = syncMeta.some((m) => m.lastSynced !== null);
  const credentialsOk = hasCredentials();
  const rawEnvironment = getRawEnvironmentSetting();
  const mode = await getMode();
  const apiBase = await getApiBase();
  const maskedId = getMaskedClientId();
  const maskedSecret = getMaskedSecret();
  const rawId = getClientId();
  const forwardUrl = getForwardUrl();
  const forwardSet = hasForwardUrl();

  const envSnapshot = [
    `PAYPAL_CLIENT_ID=${maskedId || "<not set>"}`,
    `PAYPAL_CLIENT_SECRET=${maskedSecret || "<not set>"}`,
    `PAYPAL_ENVIRONMENT=${rawEnvironment ?? "<not set>"}`,
    `STUDIO_FORWARD_URL=${forwardUrl || "<not set — optional>"}`,
  ].join("\n");

  const curlSnippet =
    `curl -X POST ${apiBase}/v1/oauth2/token \\\n` +
    `  -u "$PAYPAL_CLIENT_ID:$PAYPAL_CLIENT_SECRET" \\\n` +
    `  -d "grant_type=client_credentials"`;

  const resources = [
    {
      label: "Developer Dashboard",
      href: "https://developer.paypal.com/dashboard",
      sub: "Apps, credentials, webhooks",
    },
    {
      label: "Orders v2 API",
      href: "https://developer.paypal.com/docs/api/orders/v2/",
      sub: "One-off payment creation & capture",
    },
    {
      label: "Subscriptions v1 API",
      href: "https://developer.paypal.com/docs/api/subscriptions/v1/",
      sub: "Plans, billing cycles, subscribers",
    },
    {
      label: "Webhooks Management",
      href: "https://developer.paypal.com/docs/api/webhooks/v1/",
      sub: "Register endpoints, list event types",
    },
    {
      label: "Webhook event names",
      href: "https://developer.paypal.com/api/rest/webhooks/event-names/",
      sub: "Full list of subscribable events",
    },
    {
      label: "Sandbox test accounts",
      href: "https://developer.paypal.com/dashboard/accounts",
      sub: "Buyer & seller sandbox accounts",
    },
    {
      label: "Idempotency reference",
      href: "https://developer.paypal.com/api/rest/reference/idempotency/",
      sub: "Prevent duplicate charges on retry",
    },
    {
      label: "Error codes reference",
      href: "https://developer.paypal.com/api/rest/reference/orders/v2/errors/",
      sub: "Full list of API error codes",
    },
  ];

  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8">
      {/* ── Page header ───────────────────────────────────────────────── */}
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-xl font-semibold text-zinc-50">Settings</h1>
          <p className="mt-1 text-sm text-zinc-400">
            Credentials, environment config, and developer references.
          </p>
        </div>
        <Link
          href="/setup"
          className="flex items-center gap-2 rounded-md border border-zinc-700 bg-zinc-800 px-4 py-2 text-sm text-zinc-200 transition-colors hover:bg-zinc-700 hover:text-zinc-50"
        >
          <IconWizard />
          Re-run setup
        </Link>
      </div>

      {/* ── Credentials banner ─────────────────────────────────────────── */}
      {/* No credentials at all is a fully supported state (offline mode), so
          it gets the violet offline framing — not a red/amber warning that
          contradicts the offline banner one screen up. Amber is reserved for
          a genuinely broken half-configured state. */}
      {!credentialsOk &&
        (!rawId && !hasSecret() ? (
          <div className="flex items-start gap-2.5 rounded-lg border border-violet-900/40 bg-violet-950/20 px-4 py-3">
            <span className="mt-0.5 h-2 w-2 flex-shrink-0 rounded-full bg-violet-400" />
            <div>
              <p className="text-xs font-medium text-violet-300">
                Offline mode — no credentials needed
              </p>
              <p className="mt-0.5 text-xs text-zinc-400">
                Studio is running against the built-in emulator. Add
                PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET to .env.local to
                connect to PayPal&apos;s sandbox.{" "}
                <Link href="/setup" className="text-violet-400 hover:underline">
                  Run the setup wizard →
                </Link>
              </p>
            </div>
          </div>
        ) : (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-900/40 bg-amber-950/20 px-4 py-3">
            <span className="mt-0.5 text-amber-400">
              <IconWarn size={12} />
            </span>
            <div>
              <p className="text-xs font-medium text-amber-300">
                Credentials incomplete
              </p>
              <p className="mt-0.5 text-xs text-zinc-400">
                Only one of PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET is set, so
                Studio stays offline. Complete both to go online.{" "}
                <Link href="/setup" className="text-amber-400 hover:underline">
                  Run the setup wizard →
                </Link>
              </p>
            </div>
          </div>
        ))}

      {/* ── Status bar ────────────────────────────────────────────────── */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
          <p className="text-xs text-zinc-400">Client ID</p>
          <p className="mt-2 font-mono text-sm font-semibold text-zinc-100 truncate">
            {maskedId || "—"}
          </p>
          <p className="mt-1 text-xs text-zinc-400">First 6 · last 4 chars</p>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
          <p className="text-xs text-zinc-400">Client Secret</p>
          <p
            className={`mt-2 font-mono text-sm font-semibold ${
              hasSecret()
                ? "text-green-400"
                : rawId
                  ? "text-red-400"
                  : "text-zinc-400"
            }`}
          >
            {hasSecret() ? "Configured" : "Not set"}
          </p>
          <p className="mt-1 text-xs text-zinc-400">Never displayed</p>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
          <p className="text-xs text-zinc-400">Mode</p>
          {/* Live is the dangerous mode — real money moves — so it must never
              be styled with reassuring green. */}
          <p
            className={`mt-2 font-mono text-sm font-semibold ${
              mode === "live"
                ? "text-red-400"
                : mode === "offline"
                  ? "text-violet-400"
                  : "text-green-400"
            }`}
          >
            {mode}
          </p>
          <p className="mt-1 font-mono text-xs text-zinc-400 truncate">
            {apiBase}
          </p>
        </div>
      </div>

      {/* ── Two-column main content ────────────────────────────────────── */}
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-5">
        {/* Left column — credentials detail + env snapshot + webhook config */}
        <div className="flex flex-col gap-6 lg:col-span-3">
          {/* Credentials detail */}
          <section>
            <SectionLabel
              title="Credentials"
              description="Read from the current process environment — restart the dev server after any changes."
            />
            <div className="rounded-lg border border-zinc-800 bg-zinc-900">
              <CredentialRow
                label="PAYPAL_CLIENT_ID"
                value={maskedId || "—"}
                configured={!!rawId}
                note="First 6 and last 4 characters shown"
                neutralWhenMissing={!rawId && !hasSecret()}
              />
              <CredentialRow
                label="PAYPAL_CLIENT_SECRET"
                value={hasSecret() ? maskedSecret : "—"}
                configured={hasSecret()}
                note="Never displayed — only presence is checked"
                neutralWhenMissing={!rawId && !hasSecret()}
              />
              <CredentialRow
                label="PAYPAL_ENVIRONMENT"
                value={rawEnvironment ?? "<not set>"}
                configured={rawEnvironment !== null}
                note={environmentNote(
                  rawEnvironment,
                  mode,
                  apiBase,
                  credentialsOk,
                )}
                neutralWhenMissing
              />
              <CredentialRow
                label="STUDIO_FORWARD_URL"
                value={forwardUrl || "—"}
                configured={forwardSet}
                note={
                  forwardSet
                    ? "Studio proxies received webhooks to this address"
                    : "Optional — set to forward webhooks to your local app"
                }
                neutralWhenMissing
              />
            </div>
          </section>

          {/* .env.local snapshot */}
          <section>
            <SectionLabel
              title=".env.local snapshot"
              description="Your current config with secrets masked. Safe to paste in a GitHub issue or Slack."
            />
            <div className="rounded-lg border border-zinc-800 bg-zinc-900">
              <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5">
                <span className="font-mono text-xs text-zinc-400">
                  .env.local
                </span>
                <CopyButton text={envSnapshot} label="Copy" size="md" />
              </div>
              <pre className="px-4 py-4 font-mono text-xs leading-relaxed text-zinc-300 select-all">
                {envSnapshot}
              </pre>
            </div>
          </section>

          {/* Test credentials */}
          <section>
            <SectionLabel
              title="Test your credentials"
              description="Run this in your terminal to confirm your keys can exchange for an access token."
            />
            <div className="rounded-lg border border-zinc-800 bg-zinc-900">
              <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5">
                <span className="font-mono text-xs text-zinc-400">
                  Terminal
                </span>
                <CopyButton text={curlSnippet} label="Copy cURL" size="md" />
              </div>
              <pre className="overflow-x-auto px-4 py-4 font-mono text-xs leading-relaxed text-zinc-300 whitespace-pre">
                {curlSnippet}
              </pre>
              <div className="border-t border-zinc-800 px-4 py-3">
                <p className="text-xs text-zinc-400">
                  A 200 returns{" "}
                  <span className="font-mono text-zinc-400">
                    {'{"access_token":"..."}'}
                  </span>
                  . A 401 means your credentials are wrong.
                </p>
              </div>
            </div>
          </section>
        </div>

        {/* Right column — webhook config + resources */}
        <div className="flex flex-col gap-6 lg:col-span-2">
          {/* Webhook configuration */}
          <section>
            <SectionLabel
              title="Webhook proxy"
              description="PayPal sends events to Studio, which stores them and forwards to your app."
            />
            <div className="rounded-lg border border-zinc-800 bg-zinc-900">
              {/* Step 1 — Studio receives */}
              <div className="flex items-start justify-between gap-3 border-b border-zinc-800 px-4 py-3.5">
                <div>
                  <p className="font-mono text-xs font-medium text-zinc-400">
                    Studio receives at
                  </p>
                  <p className="mt-0.5 text-xs text-zinc-400">
                    Registered with PayPal via Cloudflare tunnel
                  </p>
                </div>
                <div className="flex flex-shrink-0 items-center gap-2">
                  <span className="font-mono text-xs text-zinc-300">
                    /api/webhooks/paypal
                  </span>
                  <CopyButton text="/api/webhooks/paypal" label="Copy" />
                </div>
              </div>

              {/* Step 2 — Studio forwards */}
              <div className="flex items-start justify-between gap-3 border-b border-zinc-800 px-4 py-3.5">
                <div>
                  <p className="font-mono text-xs font-medium text-zinc-400">
                    Studio forwards to
                  </p>
                  <p className="mt-0.5 text-xs text-zinc-400">
                    {forwardSet
                      ? "STUDIO_FORWARD_URL in .env.local"
                      : "Not configured — events are stored but not forwarded"}
                  </p>
                </div>
                {forwardSet ? (
                  <div className="flex flex-shrink-0 items-center gap-2">
                    <span className="font-mono text-xs text-zinc-300 break-all text-right max-w-[160px]">
                      {forwardUrl}
                    </span>
                    <CopyButton text={forwardUrl} label="Copy" />
                  </div>
                ) : (
                  <span className="flex-shrink-0 rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 font-mono text-xs text-zinc-400">
                    optional
                  </span>
                )}
              </div>

              {/* Info note */}
              <div className="px-4 py-3">
                <p className="text-xs text-zinc-400">
                  Studio stores every event regardless — use the{" "}
                  <Link
                    href="/dashboard/webhooks"
                    className="text-zinc-400 hover:text-zinc-300 underline underline-offset-2"
                  >
                    Webhooks page
                  </Link>{" "}
                  to inspect payloads and retry delivery to your app without
                  involving PayPal.
                </p>
              </div>
            </div>
          </section>

          {/* Resources */}
          <section>
            <SectionLabel
              title="Resources"
              description="The PayPal docs you'll reach for most during development."
            />
            <div className="rounded-lg border border-zinc-800 bg-zinc-900 divide-y divide-zinc-800">
              {resources.map((link) => (
                <a
                  key={link.href}
                  href={link.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-between px-4 py-3 transition-colors hover:bg-zinc-800/60"
                >
                  <div>
                    <p className="text-xs font-medium text-zinc-300">
                      {link.label}
                    </p>
                    <p className="mt-0.5 text-xs text-zinc-400">{link.sub}</p>
                  </div>
                  <span className="flex-shrink-0 text-zinc-500 ml-2">
                    <IconExternal size={11} />
                  </span>
                </a>
              ))}
            </div>
          </section>

          {/* Sync configuration */}
          <section>
            <SectionLabel
              title="Sync configuration"
              description="Control how Studio fetches data from the PayPal API."
            />
            <SyncSettingsForm
              currentDays={syncDays}
              hasSyncedData={hasSyncedData}
            />
          </section>

          {/* Diagnostic bundle */}
          <section>
            <SectionLabel
              title="Diagnostic bundle"
              description={
                `A support-ready JSON snapshot: version and mode, which ` +
                `variables are set (never their values), the last ` +
                `${SYNC_RUN_LIMIT} syncs, the health checks, ` +
                `${API_REQUEST_LIMIT} API requests and ` +
                `${WEBHOOK_DELIVERY_LIMIT} webhook deliveries — metadata ` +
                `only, no bodies or headers.`
              }
            />
            <DiagnosticBundleSection />
          </section>

          {/* Cassettes — record & replay */}
          <section>
            <SectionLabel
              title="Cassette record & replay"
              description="Record a sandbox session through the API proxy, then replay it offline for deterministic tests."
            />
            <CassetteSettings
              mode={cassette.mode}
              strict={cassette.strict}
              session={cassette.session}
              cassettes={cassette.cassettes}
              offline={mode === "offline"}
            />
          </section>

          {/* Failure simulation — global chaos */}
          {/* id: the header's chaos chip links straight here. */}
          <section id="chaos" className="scroll-mt-6">
            <SectionLabel
              title="Chaos"
              description="Latency, errors and throttling applied to every emulated call, so a whole flow can be tested against a PayPal that is having a bad day."
            />
            <ChaosSettingsForm initial={chaos} />
          </section>

          {/* Credentials: token inspector, credential test, profiles */}
          <section>
            <SectionLabel
              title="Credentials & profiles"
              description="What the last token exchanges granted, a test that runs one now, and the sandbox apps Studio can switch between."
            />
            <CredentialsSection
              profiles={profiles}
              exchanges={tokenExchanges}
              envConfigured={credentialsOk}
              mode={mode}
            />
          </section>

          {/* Danger zone */}
          <section>
            <SectionLabel
              title="Danger zone"
              description="Destructive actions. Cannot be undone."
            />
            <div className="rounded-lg border border-red-900/30 bg-zinc-900 divide-y divide-red-900/20">
              <div className="px-4 py-4">
                <ResetButton eventCount={eventCount} mode={mode} />
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
