import type { Metadata } from "next";
import Link from "next/link";
import pkg from "@/package.json";
import { FlowDiagram } from "@/components/landing/flow-diagram";
import { SandboxLimits } from "@/components/landing/sandbox-limits";
import { IconPayPalEmulatorMark } from "@/components/ui/icons";
import { BetaPill } from "@/components/ui/beta-pill";
import { BETA_NOTICE } from "@/lib/project-status-copy";
import { LANDING_CARDS } from "@/lib/features";
import { FAILURE_SCENARIO_COUNT } from "@/lib/emulator/scenario-cents";
import { DemoVideo } from "@/components/ui/demo-video";
import { docsSite } from "@/lib/docs-site.mjs";

export const metadata: Metadata = {
  title:
    "PayPal Emulator: the local developer dashboard for PayPal integrations",
  description:
    "Open-source local dashboard for your PayPal integration: inspect payments, subscriptions, and webhooks, fire real API calls, and rehearse every failure, fully offline, with no PayPal account.",
};

/**
 * Public landing page. The dashboard (the product) lives at /dashboard and is
 * one click away via the primary CTA; the /setup credential wizard remains
 * available at /setup and via Settings → "Re-run setup".
 *
 * The GitHub links read repository.url from package.json, so
 * `npm run set-repo-url` stamps this page along with the README — until the
 * URL is stamped, the buttons simply don't render.
 */

const repoUrl =
  (pkg as { repository?: { url?: string } }).repository?.url
    ?.replace(/^git\+/, "")
    .replace(/\.git$/, "") ?? null;

// ─── Content ──────────────────────────────────────────────────────────────────

/**
 * Every number here is derived, because a hard-coded one is a claim that goes
 * stale silently: the scenario count comes from the emulator's own cents
 * table (`lib/emulator/scenario-cents.ts` — the leaf, so the landing page
 * stays clear of the server-only emulator), and e2e/landing.spec.ts asserts
 * what the strip renders against the same source.
 *
 * The fourth stat used to read "1 env var from emulator to sandbox", which no
 * setup supports: with the recording proxy the app changes NOTHING to reach
 * real PayPal (/docs/api-proxy), and with the direct /api/mock wiring it
 * changes three. What is true either way is the one thing it points at — a
 * single base URL, which is also what the diagram says.
 */
const STATS: Array<{ value: string; label: string }> = [
  { value: "0", label: "credentials to start building" },
  {
    value: String(FAILURE_SCENARIO_COUNT),
    label: "failure scenarios on demand",
  },
  { value: "1", label: "base URL, from emulator to real PayPal" },
  { value: "SQLite", label: "local database, in every mode" },
];

/**
 * What actually leaves your machine, per API target. The stats strip used to
 * claim "100% local — data stays on your machine" unconditionally, which is
 * only true of the local emulator: PayPal's sandbox sends API data to PayPal,
 * the tunnel routes webhook traffic through Cloudflare, and poll mode calls
 * PayPal on an interval. What holds in every mode is that the database is
 * local — so that is the part the stat claims, and the per-target detail is
 * stated here rather than left to the reader.
 *
 * "No calls to PayPal" is qualified on the emulator row because saving a
 * sandbox app exchanges the pair for a real token whichever target is set
 * (app/actions/credentials.ts).
 *
 * The wording is kept in step with /docs/modes, SECURITY.md and the README's
 * "Runs on your machine" note, so the four surfaces can be diffed by eye.
 */
const DATA_FLOW: Array<{ mode: string; detail: string }> = [
  {
    mode: "Local emulator",
    detail:
      "No PayPal account, and no call from the dashboard, the emulator or your integration reaches PayPal. It all answers on your machine. Saving a sandbox app is the one exception: PayPal Emulator verifies the pair with PayPal before storing it.",
  },
  {
    mode: "PayPal sandbox",
    detail:
      "Your API calls go to PayPal's sandbox as the sandbox app you selected, like any integration: simulated money, never real. Poll mode, which needs this target, calls PayPal on an interval.",
  },
  {
    mode: "Tunnel",
    detail:
      "Webhook traffic reaches you through a Cloudflare tunnel: one route, and only while it runs.",
  },
  {
    mode: "Every mode",
    detail:
      "The database is a local SQLite file, and your sandbox credentials live in .paypal-emulator/state.json: plaintext, 0600, on your machine only. There is no .env.local credential path.",
  },
];

const RESULTS: Array<{ title: string; desc: string }> = [
  {
    title: "A running integration on day one",
    desc: "Clone the repo and build the full create → capture → webhook loop before you even have a PayPal account.",
  },
  {
    title: "An unhappy path you've already survived",
    desc: "Declines, retries, disputes, and failed renewals rehearsed deterministically, not discovered by your first real customer.",
  },
  {
    title: "A webhook handler you trust",
    // "a subscriber's first quarter" is the journey's own name
    // (lib/journey-catalog.ts) — the page used to promise "a month", which
    // is not a story PayPal Emulator fires.
    desc: "You've watched it verify signatures, reject tampered payloads, and survive a subscriber's first quarter fired in one click.",
  },
  {
    title: "Onboarding that's just git clone",
    desc: "Everyone who clones your repo gets the same offline PayPal with seeded data: no shared sandbox credentials, no flaky first day.",
  },
];

// ─── Small pieces ─────────────────────────────────────────────────────────────

/**
 * `beta` is passed by the header only (#1361). The pill is hidden below `sm`
 * because it does not shrink, and the nav has no room for it on a phone: at
 * 390px it made `/` scroll sideways by 5px, at 360px by 35px. The footer's
 * sentence says beta at every width.
 */
function Wordmark({ beta = false }: { beta?: boolean }) {
  return (
    <span className="flex items-center gap-2.5">
      <span className="flex h-6 w-6 items-center justify-center rounded border border-zinc-700 bg-zinc-900 text-zinc-300">
        <IconPayPalEmulatorMark />
      </span>
      <span className="text-sm font-semibold text-zinc-100">
        PayPal Emulator
      </span>
      {beta && <BetaPill className="hidden sm:inline-flex" />}
    </span>
  );
}

function GitHubLink({ className }: { className: string }) {
  if (!repoUrl) return null;
  return (
    <a
      href={repoUrl}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="currentColor"
        aria-hidden
      >
        <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
      </svg>
      GitHub
    </a>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function Home() {
  // On the public docs site there is no dashboard to open: its links go, and
  // the docs take the primary button (#1434).
  const onDocsSite = docsSite() !== null;
  return (
    <div className="min-h-screen bg-zinc-950">
      {/* Nav */}
      <nav className="mx-auto flex h-14 max-w-5xl items-center justify-between px-6">
        <Wordmark beta />
        <div className="flex items-center gap-1">
          <Link
            href="/docs"
            className="rounded-md px-3 py-1.5 text-xs text-zinc-400 transition-colors hover:text-zinc-100"
          >
            Docs
          </Link>
          {!onDocsSite && (
            <Link
              href="/dashboard"
              className="rounded-md px-3 py-1.5 text-xs text-zinc-400 transition-colors hover:text-zinc-100"
            >
              Dashboard
            </Link>
          )}
          <GitHubLink className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs text-zinc-400 transition-colors hover:text-zinc-100" />
        </div>
      </nav>

      <main className="mx-auto max-w-5xl px-6">
        {/* Hero */}
        <section className="pb-16 pt-16 sm:pt-24">
          <p className="inline-flex items-center gap-2 rounded-full border border-zinc-800 bg-zinc-900 px-3 py-1 text-[11px] font-medium text-zinc-400">
            <span className="h-1.5 w-1.5 rounded-full bg-green-400" />
            Open source · MIT licensed
          </p>
          <h1 className="mt-6 max-w-3xl text-4xl font-semibold tracking-tight text-zinc-50 sm:text-5xl">
            The local developer dashboard for your PayPal integration
          </h1>
          <p className="mt-5 max-w-2xl text-base leading-relaxed text-zinc-400 sm:text-lg">
            Run PayPal Emulator beside your app to inspect orders,
            subscriptions, and webhooks, fire real API calls, and rehearse every
            failure,{" "}
            <span className="text-zinc-200">
              fully offline, with no PayPal account
            </span>
            .
          </p>
          <SandboxLimits
            className="mt-4 max-w-2xl text-sm leading-relaxed text-zinc-400"
            linkClassName="text-zinc-200 underline underline-offset-2 hover:text-zinc-50"
          />

          <div className="mt-8 flex flex-wrap items-center gap-3">
            <Link
              href={onDocsSite ? "/docs" : "/dashboard"}
              className="rounded-lg bg-zinc-50 px-4 py-2.5 text-sm font-medium text-zinc-950 transition-colors hover:bg-zinc-200"
            >
              {onDocsSite ? "Read the docs" : "Open the dashboard"}{" "}
              <span aria-hidden="true">→</span>
            </Link>
            {!onDocsSite && (
              <Link
                href="/docs"
                className="rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2.5 text-sm font-medium text-zinc-300 transition-colors hover:border-zinc-600 hover:text-zinc-100"
              >
                Read the docs
              </Link>
            )}
            <GitHubLink className="flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2.5 text-sm font-medium text-zinc-300 transition-colors hover:border-zinc-600 hover:text-zinc-100" />
          </div>

          {/* Quick start. The comment says what the README's 30-second
              start says, because a fresh clone does not boot straight into
              the dashboard: the first-run gate (#274) asks for a sandbox
              app, and the wizard's "Start offline instead" is the
              no-account way past it (#1017).
              Two comment lines of their own, so neither one is wider than
              the git clone line above them. */}
          <pre className="mt-10 max-w-xl overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900/60 p-4 font-mono text-xs leading-relaxed text-zinc-300">
            <code>
              <span className="text-zinc-500">$</span> git clone{" "}
              {repoUrl ?? "<your-repo-url>"} paypal-emulator{"\n"}
              <span className="text-zinc-500">$</span> cd paypal-emulator && npm
              install{"\n"}
              <span className="text-zinc-500">$</span> npm run dev{"\n"}
              <span className="text-zinc-400">
                # the first run asks for a PayPal sandbox app{"\n"}
                {'# "Start offline instead" skips it: no account needed'}
              </span>
            </code>
          </pre>

          {/* Side by side from `lg` up, where each column is 472px; stacked
              below that, where one column is wider than two would be and
              the captions stay readable. The checkout demo is silent and
              loops; the feature tour is narrated, so it waits to be pressed
              and carries captions (#1436). */}
          <div className="mt-12 grid gap-8 lg:grid-cols-2">
            <DemoVideo
              src="/videos/offline-checkout-demo.mp4"
              poster="/videos/offline-checkout-demo-poster.jpg"
              width={1280}
              height={800}
              label="Offline checkout demo"
              description="A separate Next.js store, pointed at PayPal Emulator, sells a $48.00 item. The buyer approves on the emulator's local page, the store captures the payment, and PayPal Emulator's API Requests and Payments pages show every call. No PayPal account and no network."
            />
            <DemoVideo
              src="/videos/explainer-feature-tour.mp4"
              poster="/videos/explainer-feature-tour-poster.jpg"
              width={1920}
              height={1080}
              label="PayPal Emulator feature tour"
              description="A narrated 77-second tour of eight features: the stateful emulator, failure simulation, subscription time-travel, webhooks without a deploy, the recording proxy, recorded journeys, catalog as code and the MCP server. Captions are available in the player."
              captions="/videos/explainer-feature-tour.vtt"
            />
          </div>
        </section>

        {/* Stats */}
        <section className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-zinc-800 bg-zinc-800 sm:grid-cols-4">
          {STATS.map((s) => (
            <div key={s.label} className="bg-zinc-950 p-5">
              <p className="font-mono text-2xl font-semibold tracking-tight text-zinc-50">
                {s.value}
              </p>
              <p className="mt-1 text-xs text-zinc-400">{s.label}</p>
            </div>
          ))}
        </section>

        {/* Architecture diagram */}
        <section className="pt-20">
          <h2 className="text-2xl font-semibold tracking-tight text-zinc-50">
            How it fits together
          </h2>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-zinc-400">
            One PayPal Emulator process gives your app a PayPal API, a webhook
            pipeline, and a dashboard over everything that happens. Point your
            app at one URL; PayPal Emulator decides where it goes.
          </p>
          <div className="mt-6">
            <FlowDiagram />
          </div>
        </section>

        {/* What leaves your machine — the honest version of the old "100%
            local" stat, sitting with the diagram it qualifies. */}
        <section className="pt-20">
          <h2 className="text-2xl font-semibold tracking-tight text-zinc-50">
            What leaves your machine
          </h2>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-zinc-400">
            PayPal Emulator runs on your machine and binds to{" "}
            <code className="font-mono text-zinc-300">127.0.0.1</code>. What
            talks to the outside world depends on the mode you are in, and
            nothing but PayPal and the tunnel you start ever does.
          </p>
          <dl className="mt-6 grid gap-px overflow-hidden rounded-xl border border-zinc-800 bg-zinc-800 sm:grid-cols-2">
            {DATA_FLOW.map((d) => (
              <div key={d.mode} className="bg-zinc-950 p-5">
                <dt className="text-sm font-medium text-zinc-100">{d.mode}</dt>
                <dd className="mt-1.5 text-xs leading-relaxed text-zinc-400">
                  {d.detail}
                </dd>
              </div>
            ))}
          </dl>
          <p className="mt-4 text-xs text-zinc-400">
            <Link
              href="/docs/modes"
              className="text-zinc-300 underline decoration-zinc-700 underline-offset-4 transition-colors hover:text-zinc-100"
            >
              Modes, in detail <span aria-hidden="true">→</span>
            </Link>
          </p>
        </section>

        {/* Features */}
        <section className="pt-20">
          <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
            <div>
              <h2 className="text-2xl font-semibold tracking-tight text-zinc-50">
                The hard parts, handled
              </h2>
              <p className="mt-2 max-w-2xl text-sm leading-relaxed text-zinc-400">
                The happy path is the easy part of a payments integration.
                PayPal Emulator is built around everything else.
              </p>
            </div>
            {/* The grid is the curated subset — LANDING_CARDS, the features
                marked as highlights — and everything PayPal Emulator ships is one
                click away in the matrix, which renders from the same list.
                No count is written here or on /docs/features: both read
                LANDING_CARDS.length. */}
            <Link
              href="/docs/features"
              className="text-sm font-medium text-zinc-300 transition-colors hover:text-zinc-100"
            >
              View all features <span aria-hidden="true">→</span>
            </Link>
          </div>
          <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {LANDING_CARDS.map((f) => (
              <Link
                key={f.title}
                href={f.href}
                className="group rounded-lg border border-zinc-800 bg-zinc-900 p-5 transition-colors hover:border-zinc-700 hover:bg-zinc-800/60"
              >
                <h3 className="text-sm font-medium text-zinc-100">{f.title}</h3>
                <p className="mt-2 text-xs leading-relaxed text-zinc-400">
                  {f.desc}
                </p>
                <p className="mt-3 text-xs text-zinc-400 transition-colors group-hover:text-zinc-400">
                  Docs <span aria-hidden="true">→</span>
                </p>
              </Link>
            ))}
          </div>
        </section>

        {/* Results */}
        <section className="pt-20">
          <h2 className="text-2xl font-semibold tracking-tight text-zinc-50">
            What you ship with
          </h2>
          <div className="mt-8 grid gap-x-8 gap-y-6 sm:grid-cols-2">
            {RESULTS.map((r) => (
              <div key={r.title} className="flex gap-3">
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden
                  className="mt-0.5 flex-shrink-0 text-green-400"
                >
                  <path
                    d="M3 8.5 6.5 12 13 4.5"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                <div>
                  <h3 className="text-sm font-medium text-zinc-100">
                    {r.title}
                  </h3>
                  <p className="mt-1 text-xs leading-relaxed text-zinc-400">
                    {r.desc}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Open source */}
        <section className="mt-20 rounded-xl border border-zinc-800 bg-zinc-900/50 p-8 sm:p-10">
          <h2 className="text-2xl font-semibold tracking-tight text-zinc-50">
            Free, open source, yours
          </h2>
          <p className="mt-3 max-w-2xl text-sm leading-relaxed text-zinc-400">
            PayPal Emulator is MIT-licensed and built to be forked: stamp your
            own repo URL with one command, keep the emulator in your template,
            and give everyone who clones your project a working PayPal from the
            first <code className="font-mono text-zinc-300">npm run dev</code>.
            Issues, ideas, and pull requests are welcome.
          </p>
          <div className="mt-6 flex flex-wrap items-center gap-3">
            <GitHubLink className="flex items-center gap-2 rounded-lg bg-zinc-50 px-4 py-2.5 text-sm font-medium text-zinc-950 transition-colors hover:bg-zinc-200" />
            <Link
              href="/docs"
              className="rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2.5 text-sm font-medium text-zinc-300 transition-colors hover:border-zinc-600 hover:text-zinc-100"
            >
              Explore the docs
            </Link>
          </div>
        </section>

        {/* Footer */}
        <footer className="mt-20 border-t border-zinc-800 py-10">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <Wordmark />
            <div className="flex items-center gap-4 text-xs text-zinc-400">
              <Link
                href="/docs"
                className="transition-colors hover:text-zinc-300"
              >
                Docs
              </Link>
              {!onDocsSite && (
                <Link
                  href="/dashboard"
                  className="transition-colors hover:text-zinc-300"
                >
                  Dashboard
                </Link>
              )}
              <GitHubLink className="flex items-center gap-1.5 transition-colors hover:text-zinc-300" />
              <span>MIT license</span>
            </div>
          </div>
          <p className="mt-6 max-w-3xl text-[11px] leading-relaxed text-zinc-400">
            Not affiliated with PayPal. PayPal and the PayPal logo are
            trademarks of PayPal, Inc. This is an independent open-source
            developer tool that integrates with PayPal&apos;s public APIs and is
            not endorsed by, sponsored by, or associated with PayPal, Inc.
            PayPal Emulator runs on your machine, binds to 127.0.0.1, and should
            never be exposed to a network. {BETA_NOTICE}
          </p>
        </footer>
      </main>
    </div>
  );
}
