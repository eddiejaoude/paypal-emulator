import Link from "next/link";
import { getMode, getApiBase, getForwardUrl, hasForwardUrl } from "@/lib/env";
import {
  MODE_CONTROL_LABEL,
  MODE_CONTROL_LOCATION,
  MODE_LABEL,
  OFFLINE_PIN_HINT,
} from "@/lib/mode-copy";
import { pinnedOfflineByEnv } from "@/lib/env-flags";
import { CopyButton } from "@/components/ui/copy-button";
import { ResetButton } from "@/components/dashboard/settings-reset";
import { SyncSettingsForm } from "@/components/dashboard/settings-sync";
import { ChaosSettingsForm } from "@/components/dashboard/settings-chaos";
import { CHAOS_OFF } from "@/lib/chaos";
import { getChaosSettings } from "@/lib/emulator/chaos";
import { getEventCount } from "@/lib/webhook-store";
import { getConfig, getAllSyncMeta } from "@/lib/sync-store";
import { listOrphanedEnvDbs } from "@/lib/db";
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
import {
  profileVerification,
  VERIFICATION_PRESENTATION,
  VERIFICATION_TONE,
} from "@/components/dashboard/credential-profile-identity";
import { recentTokenExchanges } from "@/lib/token-inspector";
import { IconExternal, IconWarn } from "@/components/ui/icons";
import { fmtDateTimeFull } from "@/lib/format";
import { IconCheck, IconWizard } from "@/app/dashboard/settings/icons";
import { SettingsTabs } from "@/components/dashboard/settings-tabs";
import { resolveSettingsTab } from "@/app/dashboard/settings/tabs";

import type { Metadata } from "next";
import { Card } from "@/components/ui/card";
import { Highlighted } from "@/components/ui/code-block";
import { tokenizeSnippet } from "@/lib/highlight";

// Not a rail page (it hangs off the sidebar footer), so its name is defined
// here rather than in nav-items.ts.
export const metadata: Metadata = { title: "Settings" };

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
  /** Empty when unset: the chip beside it already says "Not set" or
   *  "Missing" in words, so no placeholder stands in for the value (#578). */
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
        {value && (
          <span className="font-mono text-xs text-zinc-300">{value}</span>
        )}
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

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  // `?tab=` decides which group of sections is showing — ./tabs.ts says why
  // the selection lives in the URL and not in client state. Reading
  // searchParams also keeps this page dynamic.
  const params = await searchParams;
  // `chosen`, not "the parameter was present": `?tab=nonsense#chaos` chose
  // no tab, so the hash fallback in settings-tabs.tsx must still get to
  // select the one that owns the anchor.
  const { tab, chosen } = resolveSettingsTab(params.tab);
  // Every other parameter, carried across a tab switch — a tab is one more
  // thing in the query string, not a reason to drop what was already there.
  const carried = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (key === "tab" || value === undefined) continue;
    for (const one of Array.isArray(value) ? value : [value]) {
      carried.append(key, one);
    }
  }
  const query = carried.toString();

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
  const mode = await getMode();
  // The pin decides whether the note below may name a switch control at all:
  // under STUDIO_OFFLINE=1 that control is a locked badge.
  const offlinePinned = pinnedOfflineByEnv();
  const apiBase = await getApiBase();
  const forwardUrl = getForwardUrl();
  const forwardSet = hasForwardUrl();
  const activeProfile = profiles.find((p) => p.active) ?? null;
  // The one table decides the word and the tone. This card used to derive
  // both from `lastTestOk` on the spot, which gave "Failed" the amber of
  // "Never" — so a profile PayPal had refused read red in the header chip,
  // red on the sidebar badge and amber here, on the very page a developer
  // opens to find out which it is.
  const verification = profileVerification(activeProfile);
  // What Reset would delete besides this environment's own file, named in the
  // confirm strip. A synchronous directory read (it opens nothing), and it
  // names a reason in `unswept` for each state where Studio cannot tell an
  // orphaned sandbox file from a live one — the strip has to say so rather
  // than promise the sweep it cannot perform.
  const orphaned = listOrphanedEnvDbs();

  // Placeholders, not values. Studio reads no credentials from the process
  // environment any more, so `$PAYPAL_CLIENT_ID` would expand to nothing in
  // the developer's shell and the 401 that followed would read as PayPal's
  // fault rather than an empty variable's.
  // The URL gets its own continuation line so the widest line fits the
  // column this block sits in: on one line, `curl -X POST <base>/v1/oauth2/
  // token \` measured 486px of content in a 444px box and was cut mid-URL at
  // `…/v1/oauth2/tok`. The `pre` still scrolls (and takes focus so it can be
  // scrolled from the keyboard) for the narrower breakpoints below 1280.
  const curlSnippet =
    `curl -X POST \\\n` +
    `  ${apiBase}/v1/oauth2/token \\\n` +
    `  -u "<client id>:<secret>" \\\n` +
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
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold text-zinc-50">Settings</h1>
          <p className="mt-1 text-sm text-zinc-400">
            Credentials, environment config, and developer references.
          </p>
        </div>
        <Link
          href="/setup"
          className="flex flex-shrink-0 items-center gap-2 self-start rounded-md border border-zinc-700 bg-zinc-800 px-4 py-2 text-sm text-zinc-200 transition-colors hover:bg-zinc-700 hover:text-zinc-50"
        >
          <IconWizard />
          Re-run setup
        </Link>
      </div>

      {/* ── No-sandbox banner ──────────────────────────────────────────── */}
      {/* No sandbox at all is a fully supported state (offline mode), so it
          gets the violet offline framing rather than a warning that
          contradicts the offline banner one screen up. There is no
          half-configured state left to warn about: a profile is stored whole
          or not at all, and only after PayPal has accepted it. */}
      {profiles.length === 0 && (
        <div className="flex items-start gap-2.5 rounded-lg border border-violet-900/40 bg-violet-950/20 px-4 py-3">
          <span className="mt-0.5 h-2 w-2 flex-shrink-0 rounded-full bg-violet-400" />
          <div>
            <p className="text-xs font-medium text-violet-300">
              {MODE_LABEL.offline} — no sandbox app needed
            </p>
            <p className="mt-0.5 text-xs text-zinc-400">
              Studio is answering every PayPal call from the built-in emulator.{" "}
              {/* On the Sandbox tab, "go to the Sandbox tab" was a circular
                  instruction printed 100px above the button it means. */}
              {/* "Add … then switch": the add stores and selects an app and
                  leaves the API target on the emulator. Only the first-run
                  wizard's add also switches. */}
              {tab === "sandbox"
                ? "Add a sandbox app with the Add sandbox app button below"
                : "Add a sandbox app on the Sandbox tab"}
              {offlinePinned
                ? `. ${OFFLINE_PIN_HINT}`
                : `, then switch with ${MODE_CONTROL_LOCATION}.`}{" "}
              {/* Underlined, not `hover:underline`: violet-400 link text on
                  zinc-400 prose is 1.08:1, so until the pointer arrives there
                  is nothing but colour to say this is a link (axe:
                  link-in-text-block, serious). Same pair the "Webhooks page"
                  link below already uses. */}
              <Link
                href="/setup"
                className="text-violet-400 underline underline-offset-2 hover:text-violet-300"
              >
                Run the setup wizard →
              </Link>
            </p>
          </div>
        </div>
      )}

      {/* ── Status bar ────────────────────────────────────────────────── */}
      {/* One line, not three Cards. These three facts are page-level state,
          so they belong above the tabs — but as Cards they were 122px of
          chrome that repeated the header's profile chip, the sidebar's
          Environment pill and the Sandbox tab's own profile row, timestamp
          for timestamp, and pushed the tablist to y=323 of a 720px window
          (y=680 of 915 at 412px). Same facts, one row; the verification
          timestamp now lives only where the profile it belongs to does. */}
      <Card className="flex flex-wrap items-center gap-x-8 gap-y-2 py-3">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="text-xs text-zinc-400">Selected sandbox app</span>
          {/* `title` on every truncation, as the profile rows do
              (credential-profile-identity.tsx, subscriber-actions.tsx:188):
              a cut label that cannot be read anywhere answers half the
              question it exists for. */}
          <span
            className="truncate text-sm font-semibold text-zinc-100"
            title={activeProfile?.maskedClientId ?? undefined}
          >
            {activeProfile?.label ?? "None"}
          </span>
        </div>
        {/* Addressable by test id: "Yes" / "Failed" / "Never" are one-word
            values that also occur elsewhere on this page, and the Failed
            branch only became reachable once `recordCredentialTest` started
            writing `lastTestedAt` together with `lastTestOk: false` — a
            rotated secret. Before that, nothing could produce it. */}
        <div
          data-testid="verified-card"
          className="flex items-baseline gap-2"
          title={
            activeProfile?.lastTestedAt
              ? `Last checked ${fmtDateTimeFull(activeProfile.lastTestedAt)}`
              : undefined
          }
        >
          <span className="text-xs text-zinc-400">Verified</span>
          <span
            className={`text-sm font-semibold ${VERIFICATION_TONE[verification]}`}
          >
            {VERIFICATION_PRESENTATION[verification].cardLabel}
          </span>
        </div>
        <div className="flex min-w-0 items-baseline gap-2">
          {/* The same words the sidebar control uses, so the page a developer
              opens to check their setup and the control they change it with
              are not two vocabularies. `mode` (the identifier) was printed
              raw here — "offline" beside a green "Verified: Yes", which reads
              as a contradiction rather than as two answers to two questions. */}
          <span className="text-xs text-zinc-400">{MODE_CONTROL_LABEL}</span>
          <span
            className={`text-sm font-semibold ${
              mode === "offline" ? "text-violet-400" : "text-green-400"
            }`}
          >
            {MODE_LABEL[mode]}
          </span>
          <span className="truncate font-mono text-xs text-zinc-400">
            {apiBase}
          </span>
        </div>
      </Card>

      {/* ── Tabs ──────────────────────────────────────────────────────── */}
      {/* The header, the banner and the status row above describe the page's
          state rather than one tab's, so they stay put and every tab shows
          them. Below here, only the selected tab is rendered. */}
      <SettingsTabs selected={tab} explicit={chosen} query={query}>
        {/* The sandbox apps are the tallest block on the page, so they take
            the WIDE column — the inversion that made this page 3157px long
            put them in the narrow one. Every section carries the `id` its
            entry in ./tabs.ts names, so each is deep-linkable and reachable
            from ⌘K; `scroll-mt` keeps the heading clear of the top edge when
            one is scrolled to. */}
        {tab === "sandbox" && (
          <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-5">
            <div className="flex flex-col gap-6 lg:col-span-3">
              {/* Sandbox profiles: token inspector, credential test, the list */}
              <section id="sandbox-profiles" className="scroll-mt-6">
                <SectionLabel
                  title="Sandbox profiles"
                  description="What the last token exchanges granted, a test that runs one now, and the sandbox apps Studio can switch between."
                />
                <CredentialsSection
                  profiles={profiles}
                  exchanges={tokenExchanges}
                  mode={mode}
                />
              </section>
            </div>

            <div className="flex flex-col gap-6 lg:col-span-2">
              {/* Test credentials */}
              <section id="credential-check" className="scroll-mt-6">
                <SectionLabel
                  title="The same call, by hand"
                  description="What Studio does when it adds a sandbox: paste your own Client ID and Secret in to confirm PayPal accepts them outside Studio too."
                />
                <div className="rounded-lg border border-zinc-800 bg-zinc-900">
                  <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5">
                    <span className="font-mono text-xs text-zinc-400">
                      Terminal
                    </span>
                    <CopyButton
                      text={curlSnippet}
                      label="Copy cURL"
                      size="md"
                    />
                  </div>
                  {/* tabIndex 0, as components/ui/code-block.tsx does it: a
                      scroll container that cannot take focus cannot be
                      scrolled from the keyboard at all (axe:
                      scrollable-region-focusable, serious). The snippet is
                      wrapped so it does not NEED that scroll in this column
                      — see curlSnippet above. */}
                  <pre
                    tabIndex={0}
                    className="overflow-x-auto px-4 py-4 font-mono text-xs leading-relaxed text-zinc-300 whitespace-pre focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
                  >
                    <Highlighted
                      tokens={tokenizeSnippet(curlSnippet, "bash")}
                    />
                  </pre>
                  <div className="border-t border-zinc-800 px-4 py-3">
                    <p className="text-xs text-zinc-400">
                      A 200 returns{" "}
                      <span className="font-mono text-zinc-400">
                        {'{"access_token":"..."}'}
                      </span>
                      . A 401 with{" "}
                      <span className="font-mono">invalid_client</span> usually
                      means the credentials came from the Live tab, which Studio
                      has no use for.
                    </p>
                  </div>
                </div>
              </section>
            </div>
          </div>
        )}

        {/* Everything about where an event goes is in the left column:
            Studio's own endpoint, the address it forwards to, and the
            variable that sets that address. Environment used to be on the
            Sandbox tab, which meant changing the forward URL took two tabs —
            the tab a developer correctly guessed showed the target as "Not
            configured" and had no control on it at all. */}
        {tab === "webhooks" && (
          <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-2">
            <div className="flex flex-col gap-6">
              {/* Webhook configuration */}
              <section id="webhook-proxy" className="scroll-mt-6">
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

              {/* Environment detail — the variable the row above reports */}
              <section id="environment" className="scroll-mt-6">
                <SectionLabel
                  title="Environment"
                  description="What Studio still reads from the process environment. Credentials are not on this list any more: they live in Sandbox profiles."
                />
                <div className="rounded-lg border border-zinc-800 bg-zinc-900">
                  <CredentialRow
                    label="STUDIO_FORWARD_URL"
                    value={forwardUrl}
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
            </div>

            {/* Sync configuration */}
            <section id="sync-configuration" className="scroll-mt-6">
              <SectionLabel
                title="Sync configuration"
                description="Control how Studio fetches data from the PayPal API."
              />
              <SyncSettingsForm
                currentDays={syncDays}
                hasSyncedData={hasSyncedData}
              />
            </section>
          </div>
        )}

        {/* Cassettes carry the wider table, chaos the narrower form. */}
        {tab === "testing" && (
          <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-5">
            <div className="flex flex-col gap-6 lg:col-span-3">
              {/* Cassettes — record & replay */}
              <section id="cassettes" className="scroll-mt-6">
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
            </div>

            <div className="flex flex-col gap-6 lg:col-span-2">
              {/* Failure simulation — global chaos */}
              {/* The header's chaos chip links straight here. The section
                  table in ./tabs.ts is what makes a bare `#chaos` select
                  this tab, so the anchor cannot be hidden by the wrong panel. */}
              <section id="chaos" className="scroll-mt-6">
                <SectionLabel
                  title="Chaos"
                  description="Latency, errors and throttling applied to every emulated call, so a whole flow can be tested against a PayPal that is having a bad day."
                />
                <ChaosSettingsForm initial={chaos} />
              </section>
            </div>
          </div>
        )}

        {/* The two sections that touch your data first, side by side, and the
            doc links after them. Resources had the 682px column while
            "Reset all data" sat in the 446px rail — at 412px that put Danger
            zone 614px below the fold, behind a list of links to
            developer.paypal.com. Gating an irreversible action behind a tab
            is the right call; gating it behind a tab whose visible bulk is
            harmless links is what made it read as "misc". */}
        {tab === "maintenance" && (
          <div className="flex flex-col gap-6">
            <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-5">
              {/* Diagnostic bundle */}
              <section
                id="diagnostic-bundle"
                className="scroll-mt-6 lg:col-span-3"
              >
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

              {/* Danger zone */}
              <section id="danger-zone" className="scroll-mt-6 lg:col-span-2">
                <SectionLabel
                  title="Danger zone"
                  description="Destructive actions. Cannot be undone."
                />
                <div className="rounded-lg border border-red-900/30 bg-zinc-900 divide-y divide-red-900/20">
                  <div className="px-4 py-4">
                    <ResetButton
                      eventCount={eventCount}
                      mode={mode}
                      orphaned={orphaned}
                    />
                  </div>
                </div>
              </section>
            </div>

            {/* Resources — the one block on this page that changes nothing.
                Full width and last, in two columns so eight links are two
                screens' worth of nothing above the settings. */}
            <section id="resources" className="scroll-mt-6">
              <SectionLabel
                title="Resources"
                description="The PayPal docs you'll reach for most during development."
              />
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {resources.map((link) => (
                  <a
                    key={link.href}
                    href={link.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-3 transition-colors hover:border-zinc-700 hover:bg-zinc-800/60"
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
          </div>
        )}
      </SettingsTabs>
    </div>
  );
}
