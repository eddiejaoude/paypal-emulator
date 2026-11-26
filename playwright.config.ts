import { defineConfig, devices } from "@playwright/test";
import type { PlaywrightTestProject } from "@playwright/test";
import {
  E2E_CATALOG_FILE,
  E2E_CATALOG_LOCKFILE,
  E2E_DATA_DIRS,
  serverCoverageDir,
} from "./e2e/support/data-dirs.mjs";
import { MISSING_CLOUDFLARED_BIN } from "./e2e/support/cloudflared";
import { E2E_LOGIN_CLIENTS_ENV } from "./e2e/support/login";
import {
  BASE_PORT,
  BYPASS_PORT,
  CASSETTE_RECORD_PORT,
  CASSETTE_REPLAY_PORT,
  DEAD_FORWARD_URL,
  DESTRUCTIVE_PORT,
  FAKE_PAYPAL_PORT,
  FORWARD_PORT,
  SANDBOX_FAKE_PAYPAL_PORT,
  SANDBOX_PORT,
  SETUP_FAKE_PAYPAL_PORT,
  SETUP_PORT,
  SINK_HOOK_URL,
  SINK_PORT,
  SURFACES_PORT,
  SWITCH_FAKE_PAYPAL_PORT,
  SWITCH_PORT,
  TUNNEL_PORT,
  VISUAL_PORT,
} from "./e2e/support/ports";
import {
  EVIDENCE_SERVER_ENV,
  PR_EVIDENCE,
  evidenceUse,
} from "./e2e/support/pr-evidence";
import {
  readTestSelection,
  selectWebServers,
  webServersOf,
} from "./e2e/support/server-selection";

/**
 * E2E suite — 12 PayPal Emulator servers, one per environment a spec needs. Ports are
 * the DEFAULT base (E2E_PORT shifts the whole map; see e2e/support/ports.ts).
 *
 * Every one of them keeps its data in its own child of ONE disposable root,
 * .paypal-emulator-e2e/ (.paypal-emulator-e2e/offline, .paypal-emulator-e2e/switch, …), named in
 * e2e/support/data-dirs.mjs and wiped on that server's boot. The developer's
 * own data stays in .paypal-emulator/, beside it rather than above it, so no server
 * and no reset ever writes there (#830):
 *
 *   • port 3999 (project "chromium"): offline mode against a throwaway database
 *     (.paypal-emulator-e2e/offline), so the bulk of tests never touch the developer's
 *     real .paypal-emulator data and never hit PayPal, regardless of what's in
 *     .env.local.
 *
 *   • port 3998 (project "switch"): the SAME build with dummy credentials, so
 *     the environment toggle is switchable and env-switch.spec.ts can prove the
 *     non-destructive Offline ⇄ Sandbox round trip. Switching just changes
 *     which SQLite file is active. It does make PayPal calls, and more than
 *     one: measured against the fake, a forward switch costs TWO token
 *     exchanges — the first-sync attempt (the sandbox here never syncs, so
 *     every forward switch tries again) plus the Overview's balance card,
 *     whose one-slot 60-second cache is keyed on the API base and so is
 *     invalidated by the mode flip itself — and any further uncached
 *     /dashboard render costs one. They all go to its own fake on 3984, which
 *     answers 401 invalid_client to every one. The spec asserts the switch
 *     survives that failure; nothing here leaves the machine (#229).
 *     Its own data dir (.paypal-emulator-e2e/switch) keeps it isolated.
 *
 *   • ports 3997 / 3996 (projects "forward" / "forward-bypass"): the same
 *     build again, this time WITH a PAYPAL_EMULATOR_FORWARD_URL pointing at a recording
 *     sink on port 3995. The fail-closed policy is a claim about what never
 *     reaches the developer's app, so proving it needs somewhere to stand at
 *     the far end and confirm nothing arrived. The second of the two runs with
 *     PAYPAL_EMULATOR_FORWARD_UNVERIFIED=true, so the development bypass is exercised
 *     for real rather than asserted about.
 *
 *   • port 3994 (project "tunnel"): PayPal Emulator with credentials, a SEEDED tunnel
 *     webhook registration and its PayPal API base pointed at a fake PayPal on
 *     3993. That is the only way to reach the registered-tunnel path, where
 *     verification actually returns SUCCESS / FAILURE / no answer at all.
 *
 *   • port 3992 (project "sandbox"): credentials present and every PayPal call
 *     routed to its OWN fake on 3991, so syncAll's SUCCESS path is provable —
 *     rows written, dataSource flipped to real — along with per-type sync and
 *     the non-offline refusal branches, all of which are dark on an offline
 *     server (#73 §2.4, §2.6). Its own fake, not the tunnel's: those specs
 *     drive that one's verification mode and event queue.
 *
 *   • port 3990 (project "destructive"): its own data dir for the actions that
 *     are hostile to a shared database — resetAllData, loadMockData,
 *     updateSyncDays (#73 §2.4). Its PAYPAL_EMULATOR_FORWARD_URL points at a port
 *     nothing binds, which is also how the "unreachable" verdict of
 *     /api/health/forward-target gets proven.
 *
 *   • port 3989 (projects "a11y", "mobile", "webkit"): the surface audits.
 *     They mostly read, so one offline server serves all three — but not
 *     the shared one, because the /approve audit has to create an order and
 *     the status reason audit a suspended subscription, and no other spec
 *     should meet them.
 *
 *   • port 3988 (project "visual"): the screenshot server, alone on an
 *     untouched seed and running with a FROZEN clock so the dataset it
 *     renders is the same one, to the millisecond, on every run
 *     (e2e/support/frozen-clock.cjs), and with its timezone pinned on both
 *     sides of the render so that dataset also reads as the same STRINGS
 *     whatever the developer's shell says (#379).
 *
 *   • ports 3987 / 3986 (project "cassette"): the record-then-replay pair.
 *     Recording is sandbox-only and replay offline-only, so the one spec
 *     needs both: it records against the sandbox project's fake on 3991,
 *     copies the cassette file across as a developer would commit it, and
 *     replays it on the offline server, which has its own data dir so the
 *     copied cassette is the only thing it can answer from.
 *
 *   • ports 3983 / 3982 (project "setup"): the ONBOARDING pair. This PayPal Emulator
 *     boots with zero stored profiles and nothing pinning offline, which is
 *     the only state the first-run gate fires in — every other server here is
 *     deliberately past it. Its own fake PayPal answers the wizard's token
 *     exchange, so "PayPal accepted these credentials" and "PayPal refused
 *     them" are both reachable without a real sandbox app.
 *
 * `next build` runs once as a pre-step (the `pretest` / `test:e2e:coverage` npm
 * scripts), not inside a webServer command: Playwright boots webServers before
 * globalSetup, so the build cannot live in globalSetup, and keeping it out of
 * the server commands means NODE_V8_COVERAGE instruments only the servers, not
 * the build (#73 §1.6). All 12 PayPal Emulator servers therefore share the one
 * pre-built .next and just wait for its BUILD_ID before `next start`.
 *
 * A full run boots all seventeen entries in `webServer`. A focused one boots
 * only what its spec files can reach: `npx playwright test <spec>
 * --project=<name>` gets the servers of the projects and files it selected,
 * read from the command line by e2e/support/server-selection.ts (#539).
 *
 * Tests share one stateful database per server and run in a single worker —
 * determinism over speed for a suite this size.
 */

const PORT = BASE_PORT;

/** Every server waits for the shared, pre-built .next before `next start`. */
const WAIT_FOR_BUILD = `node -e "(function w(){fs.existsSync('.next/BUILD_ID')?process.exit(0):setTimeout(w,500)})()"`;

/** COVERAGE=1 turns on server-side V8 coverage collection for the run. */
const COVERAGE = process.env.COVERAGE === "1";

/**
 * The instant the "visual" SERVER believes it is. Any fixed ISO string would
 * do; this one is a Tuesday afternoon, so the seeded dataset reads as a
 * normal working day rather than a suspiciously round number.
 *
 * Deliberately BEFORE the seed's newest row (2026-06-14): that ordering is
 * what stops refreshSampleTimestamps re-basing the sample dates, so the
 * payments table keeps its fixed "Jun 14, 2026" strings (lib/sample-freshness
 * only shifts a dataset forward once it is stale, and a clock earlier than the
 * data never makes it stale). Right for every ABSOLUTE date on screen.
 *
 * Which is exactly why the BROWSER clock is a SEPARATE, later instant, not
 * this one shared across both halves. The sidebar activity feed renders
 * "Xd ago" from the browser's Date.now() after hydration (by design, #24), and
 * a browser pinned to this server instant would date the June rows in the
 * future and render "-128333m ago". So the visual project pins the browser
 * clock a day AFTER the seed's newest row instead (e2e/visual.spec.ts,
 * visualBrowserNow + the beforeEach), so ages are positive and stable. This is
 * the clock's version of the two-pins-per-thing pattern the timezone comment
 * on this server's env records for #379: one pin per side, both asserted, and
 * here the two sides deliberately hold DIFFERENT instants because the seed
 * sits between them (#481).
 */
const FROZEN_NOW = "2026-03-17T14:23:45.000Z";

type PayPalEmulatorServerSpec = {
  /**
   * stable id, also the NODE_V8_COVERAGE sub-dir for this server's dumps, and
   * the key of its throwaway data dir in e2e/support/data-dirs.mjs: a strict
   * child of .paypal-emulator-e2e, wiped on boot, that no other server shares
   */
  name: keyof typeof E2E_DATA_DIRS;
  port: number;
  /**
   * The credential pair to seed into that dir as a stored profile, for a
   * server that has to be able to reach PayPal. Omitted means zero profiles:
   * combine with PAYPAL_EMULATOR_OFFLINE=1 for an offline server, or omit that too on
   * the one server whose subject is the first-run gate.
   */
  profile?: { clientId: string; secret: string };
  /** the server's exact environment (kept verbatim per entry) */
  env: Record<string, string>;
};

/**
 * The one shape every PayPal Emulator Next `webServer` entry takes (#25). The data dir is
 * wiped HERE, not in globalSetup — Playwright boots web servers before
 * globalSetup runs, and deleting the SQLite file under a live connection poisons
 * every later write (SQLITE_READONLY_DBMOVED).
 *
 * The same step seeds the credential profile, because that is where a
 * credential lives: a credential comes from a stored profile in `state.json`
 * and from nowhere else, so a server that is given none boots with zero
 * profiles and redirects every spec to /setup.
 *
 * The data dir itself is looked up by `name`, never typed per entry: every
 * server's directory is a child of the one .paypal-emulator-e2e root, named in
 * e2e/support/data-dirs.mjs, which is also the only list the reset helper
 * will wipe and the one the specs read a server's files through (#830).
 */
function paypalEmulatorServer({
  name,
  port,
  profile,
  env,
}: PayPalEmulatorServerSpec) {
  const dataDir = E2E_DATA_DIRS[name];
  const seed = profile ? ` ${profile.clientId} ${profile.secret}` : "";
  return {
    command:
      `node e2e/support/reset-data-dir.mjs ${dataDir}${seed} && ` +
      `${WAIT_FOR_BUILD} && npx next start -p ${port}`,
    url: `http://localhost:${port}`,
    reuseExistingServer: false,
    timeout: 300_000,
    // SIGTERM, not Playwright's default SIGKILL-to-the-process-group: `next
    // start` installs a SIGTERM handler that flushes the V8 coverage dump before
    // exiting, and SIGKILL is untrappable so it would write nothing (#73 §1.2).
    gracefulShutdown: { signal: "SIGTERM", timeout: 15_000 } as const,
    env: {
      // No PayPal Emulator server the suite launches can spawn a Cloudflare Quick
      // Tunnel: they are all pointed at a binary that does not exist, so
      // startTunnel's refusal is the branch under test on every machine
      // whether or not `npm run tunnel:install` has been run (#185). Listed
      // first so a server that ever needs something else can override it.
      CLOUDFLARED_BIN: MISSING_CLOUDFLARED_BIN,
      // PAYPAL_ENVIRONMENT, blanked for EVERY server. `next start` loads
      // .env.local, and Next's loadEnvConfig never overwrites a variable
      // already present in process.env — so an entry that simply does not
      // mention it is exactly how the developer's own value gets in. Setting
      // it to the empty string is what keeps it out, and empty is safe: it is
      // not "live", so the live-intent boot refusal in lib/env-flags.ts stays
      // quiet. (PAYPAL_EMULATOR_ALLOW_LIVE is deliberately NOT listed: it declares
      // live intent however it is set, empty included.)
      //
      // This was a live bug on a machine with a real .env.local:
      // PAYPAL_ENVIRONMENT=live in a contributor's file killed all 12 servers
      // on boot, with the reason buried in a webServer log and nothing on
      // screen but twelve timeouts. A suite whose result depends on what is
      // in the developer's .env.local is not a suite. Listed here rather than
      // per entry so a 13th server cannot forget it. Credentials need no
      // entry beside it: they are never environment-sourced, so the only
      // credential a server has is the one seeded into the data dir its
      // command wipes.
      PAYPAL_ENVIRONMENT: "",
      // Blanked for the same reason: a PAYPAL_EMULATOR_TRUSTED_HOSTS exported
      // in the developer's shell or .env.local would widen every server's
      // Host check, and e2e/proxy-gate.spec.ts would then be proving the
      // developer's list rather than the default. The tunnel server sets its
      // own, for e2e/trusted-hosts.spec.ts (#1186).
      PAYPAL_EMULATOR_TRUSTED_HOSTS: "",
      // The data dir, and the catalog source and id lockfile inside it. All
      // three derived from the one directory this entry's `name` is assigned
      // — the dir the command wipes on boot — rather than repeated per entry,
      // because the failure mode is silence. Without PAYPAL_EMULATOR_CATALOG_FILE a
      // catalog "Save" writes the paypal.catalog.ts the repo commits; without
      // PAYPAL_EMULATOR_CATALOG_LOCKFILE, lib/catalog/lockfile.ts falls back to
      // <cwd>/paypal.catalog.lock.json, so a sandbox apply during the suite
      // writes the developer's working tree and nothing says so; without
      // PAYPAL_EMULATOR_DATA_DIR it is worse, because the server then reads and writes
      // the developer's real .paypal-emulator/, which is gitignored and therefore
      // invisible to the tree guard as well (#229). A 13th server cannot
      // forget what it never types.
      //
      // One string, two resolvers, and they agree only by an invariant this
      // file has to keep: the wipe resolves `dataDir` against the repository
      // the reset helper sits in (e2e/support/reset-data-dir.mjs), while
      // `next start` resolves these three against its own working directory.
      // That directory is the repository root because no entry sets `cwd`
      // and Playwright's default is the config file's directory
      // (`webServer.cwd` in @playwright/test's types), which is the root.
      // An entry that set `cwd`, or this config moving below the root, would
      // wipe one directory and boot the server on another.
      PAYPAL_EMULATOR_DATA_DIR: dataDir,
      PAYPAL_EMULATOR_CATALOG_FILE: `${dataDir}/${E2E_CATALOG_FILE}`,
      PAYPAL_EMULATOR_CATALOG_LOCKFILE: `${dataDir}/${E2E_CATALOG_LOCKFILE}`,
      // PW_PR_EVIDENCE=1 freezes this server's clock and timezone for a
      // comparable before and after pair (e2e/support/pr-evidence.ts, #498).
      // Ahead of `env`, so a server that pins its own (visual) keeps them.
      ...(PR_EVIDENCE ? EVIDENCE_SERVER_ENV : {}),
      ...env,
      // Each server writes its dump to its own sub-dir so they don't clobber,
      // named in e2e/support/data-dirs.mjs because scripts/coverage-e2e.mjs
      // checks that every one of them wrote a dump (#1007).
      ...(COVERAGE ? { NODE_V8_COVERAGE: serverCoverageDir(name) } : {}),
    },
  };
}

/**
 * Projects that need their own credentialed / forwarding server. chromium runs
 * everything they don't claim, so its testIgnore is DERIVED from their
 * testMatch — one source of truth, no hand-maintained duplicate regex.
 *
 * "setup" is the only server that boots with NO stored profile and nothing
 * pinning offline, which is the exact state the first-run gate fires in.
 * Every other server is deliberately past that gate, so the onboarding flow
 * is unreachable from all of them.
 */
const dedicatedProjects = [
  {
    name: "switch",
    port: SWITCH_PORT,
    // contract-compare rides this server because it needs both halves: a
    // sandbox call (the stored profile, answered by this server's fake) and
    // an offline one, and this is the server whose API target flips. It runs
    // first and leaves the toggle on the sandbox, where env-switch starts.
    testMatch: /(contract-compare|env-switch)\.spec\.ts/,
  },
  {
    name: "setup",
    port: SETUP_PORT,
    testMatch: /setup\.spec\.ts/,
  },
  {
    name: "forward",
    port: FORWARD_PORT,
    // webhook-resend rides this server for the same reason the policy spec
    // does: "forwarded exactly once" is only provable at the far end. search
    // (the ⌘K palette, #95) rides it too: its fire-event action only "appears
    // in the feed" when a forward target exists to deliver and record it.
    // journey-handler rides it because the guide's sixth step is the
    // developer's own handler answering, and a server with no target can only
    // ever report that step unconfigured (#444). health-history rides it for
    // the same reason: a handler answering 500 is half of what the Health
    // page's behavior history has to tell apart from an API failure (#353).
    // webhook-verify rides it because a delivery is stamped as verified by
    // the developer's handler only when a forward to that handler carried
    // its transmission id (#1268), and this is the server that forwards.
    // connect-fire rides it for the locked forward target on Connect step 2
    // and a fire that the sink answers (#1244, #1248).
    testMatch:
      /(webhook-forward-policy|webhook-resend|search|journey-handler|health-history|webhook-verify|connect-fire)\.spec\.ts/,
  },
  {
    name: "forward-bypass",
    port: BYPASS_PORT,
    testMatch: /webhook-forward-bypass\.spec\.ts/,
  },
  {
    name: "tunnel",
    port: TUNNEL_PORT,
    // dashboard-freshness rides this server because it is the one with both
    // halves of #334: a PayPal that verifies a capture delivery, and one that
    // answers the plans and endpoints a returning tab re-syncs.
    // trusted-hosts rides it because it needs a server whose Host check is
    // widened (PAYPAL_EMULATOR_TRUSTED_HOSTS below) and that runs under
    // `next start`, which proves the value is read at runtime (#1186).
    testMatch:
      /(webhook-tunnel-verification|dashboard-freshness|trusted-hosts)\.spec\.ts/,
  },
  {
    name: "sandbox",
    port: SANDBOX_PORT,
    // approval-real-return rides this server for the same reason the sync spec
    // does: it is the only one that is NOT offline, so /approve can classify a
    // real PayPal return and fetch the resource from the fake (#68).
    // catalog-lockfile-isolation rides it because a lockfile is only WRITTEN
    // in sandbox mode — offline derives its plan ids instead — so this is the
    // one server on which the write path exists at all (#238).
    // credential-profiles rides it because saving a profile runs a real
    // sandbox token exchange, and this server's fake is what answers it.
    // sandbox-snapshot rides it too: the snapshot is a state of a PayPal Emulator
    // that is ON the sandbox, and "no PayPal call" is only countable at this
    // server's fake (#292).
    testMatch:
      /(sandbox-mode|sandbox-snapshot|approval-real-return|catalog-lockfile-isolation|credential-profiles|sandboxes)\.spec\.ts/,
  },
  {
    name: "destructive",
    port: DESTRUCTIVE_PORT,
    // header-status rides this server because its forward target is
    // configured and dead: the widest chip state, the one that wrapped the
    // header at 1024px, and the red state the collapsed "Status" button has
    // to count (#1206). Offline, so the other chips are in their resting
    // states too. connect-unanswered rides it for the same dead target: a
    // Connect fire nobody answers (#1248).
    testMatch: /(destructive|header-status|connect-unanswered)\.spec\.ts/,
  },
  {
    name: "cassette",
    port: CASSETTE_RECORD_PORT,
    // Recording is sandbox-only and replay is offline-only, so this spec needs
    // BOTH: it records against the fake through the sandbox-mode server below,
    // copies the cassette file across, and replays it on its own offline
    // PayPal Emulator (CASSETTE_REPLAY_PORT, addressed absolutely from the spec).
    testMatch: /cassette\.spec\.ts/,
  },
];

/**
 * Specs that address a server OTHER than their project's own, absolutely,
 * by the ports they import from e2e/support/ports.ts: the one fact a focused
 * run cannot read off a project's baseURL (#539). Keyed by file name, the
 * value is the ports that spec dials beyond its own server; what those
 * servers need in turn (a fake, the sink) follows from their env.
 *
 * A spec that starts importing another server's port needs its row here, or
 * a focused run of it starts without that server and the spec fails on a
 * refused connection. tests/unit/e2e-server-selection.test.ts compares this
 * table with every spec's imports and names the row that is missing.
 */
export const CROSS_SERVER_SPECS: Readonly<Record<string, readonly number[]>> = {
  // proves the throw routes 404 on a server without PAYPAL_EMULATOR_E2E
  "error-boundary.spec.ts": [SWITCH_PORT],
  // drives the tunnel server's poll loop; the fake PayPal and sink it also
  // imports come with that server, whose env dials both
  "poll-mode.spec.ts": [TUNNEL_PORT],
  // records on the cassette project's server, replays on this one
  "cassette.spec.ts": [CASSETTE_REPLAY_PORT],
};

/**
 * Project-level overrides of the top-level `retries`, by project name; a name
 * absent from here inherits it. Only "visual" is listed, and only at 0.
 *
 * A screenshot comparison is deterministic by construction here — one frozen
 * clock, one pinned device — so re-asking it cannot produce a different true
 * answer, only a different reported one. Two ways that bites (#175): a real
 * cross-platform mismatch spends three attempts and, if the render ever were
 * unstable, lands in the report as "flaky" rather than failed; and a MISSING
 * baseline — every screenshot on a Linux runner, since the committed ones are
 * darwin-only — makes Playwright write the actual render to disk and fail,
 * which the next attempt would compare against the file the first one wrote.
 * @playwright/test 1.62 happens not to retry that second case; `retries: 0`
 * is what makes it never depend on that, on any version.
 *
 * The other half of #175 lives in e2e/visual.spec.ts, which skips the project
 * outright — with a logged reason — when CI has no baselines for its platform.
 *
 * A FILE whose retry cannot pass past its opening tests sets `retries: 0` in
 * its own `test.describe.configure` instead, which outranks both this and the
 * top-level value: e2e/sandbox-mode.spec.ts, whose first test needs a server
 * that has never synced, so a retry after its full sync has run always fails
 * there (#952). It is not a "sandbox" entry here because the cause is that
 * one file's first test, not the project, and because this map only reaches
 * the surface projects.
 */
const PROJECT_RETRIES: Record<string, number> = { visual: 0 };

/**
 * The surface suites (#80). They read; they never drive an action that
 * rewrites the database, so three of them share one server — and the fourth,
 * `visual`, gets its own precisely because the a11y audit of /approve has to
 * create an order, and a screenshot of the payments table must be of the
 * untouched seed.
 *
 * Each one brings its own `use`, which is the point: a Pixel 7 is a device
 * (412×839 at DSR 2.625, touch, mobile UA), not a narrow window, and WebKit
 * is a different engine rather than a different viewport.
 *
 * Every entry's `use` carries `satisfies PlaywrightTestProject["use"]`,
 * including the three that are a bare device descriptor today, and on those
 * entries that clause is the only thing that excess-property checks them.
 * This array is a plain const with no contextual type, and by the time the
 * entries reach `projects` below they have been spread in alongside
 * `dedicatedProjects`, to whose shape the element union is subtype-reduced —
 * so `defineConfig` never compares a surface `use` against the project type.
 * Excess-property checking is the easy half to blame and it is not the whole
 * story: a wrong VALUE for a known key goes unreported too. Measured on this
 * file at 83e828d1, where no clause sat on the seeded entry or on the
 * `projects` spread, all three at `tsc --noEmit` exit 0: a `colourScheme`
 * typo hand-written into "a11y", `colorScheme: "purple" as const`
 * hand-written into "mobile", and `colorScheme: "purple"` in the visual
 * literal below with its own clause deleted. With the clause each lands
 * on the offending line: TS2561 for the typo, TS2353 when the key has no
 * near-miss to suggest, TS2322 for the value.
 *
 * An unknown KEY needs the clause HERE, on the entry. A wrong VALUE is
 * caught here and again by the clause on the `projects` spread below, and
 * both were measured with the entry clause removed and that one kept: the
 * "a11y" typo is exit 0 again, because the key reaches the spread through
 * `...p.use` and excess-property checking needs a fresh literal, while
 * "mobile"'s `colorScheme: "purple"` is still a TS1360 there naming the
 * property. So the entry clause is what a typo depends on (#249).
 *
 * On the descriptor entries the clause reports nothing today, which is
 * exactly why it goes in before there is a key for it to catch: every
 * property a device descriptor carries is a genuine `use` option, so it
 * costs nothing now and is already there the day someone tidies a key into
 * one of them. Why the type is `PlaywrightTestProject["use"]` rather than
 * `Partial<PlaywrightTestOptions>` is argued in the visual entry below,
 * where the clause was first needed.
 */
const surfaceProjects = [
  {
    name: "visual",
    port: VISUAL_PORT,
    testMatch: /visual\.spec\.ts/,
    use: {
      ...devices["Desktop Chrome"],
      // How the page RENDERS is pinned here, next to the frozen clock that
      // decides what it renders. Two of the three keys move nothing on their
      // own: `toHaveScreenshot` passes `animations: "disabled"` by default
      // (there is no `expect` block in this config to change it), and
      // measured, flipping `colorScheme` to "light" and turning reduced
      // motion off both move ZERO pixels across all six (#216). `timezoneId`
      // is the one that does, and its own paragraph below says why.
      //
      // `colorScheme` is a statement of intent that begins to matter the day
      // the app grows a light theme — today the app forces dark in CSS
      // rather than following the media query.
      //
      // `reducedMotion` is load-bearing for a reason that inverts the
      // obvious one, so do not shorten this. `animations: "disabled"` does
      // not leave a finite animation alone; it CALLS `finish()` on it
      // (playwright-core coreBundle.js: finite endTime -> `animation
      // .finish()`, infinite -> `cancel()`). The landing diagram's mode
      // cycle advances on that animation's END event —
      // `onAnimationEnd={() => setMode(NEXT_MODE[mode])}` at
      // components/landing/flow-diagram-inner.tsx:442, on a span carrying the
      // finite `--animate-tab-progress: tab-progress 9s linear forwards`. So
      // taking a screenshot FIRES the event and advances the mode: measured,
      // one advance per screenshot with the preference absent ("Offline · no
      // credentials" -> "Sandbox · tunnel"), zero with it applied, because
      // under reduce flow-diagram-inner.tsx:404 never starts the cycle and
      // the span is never rendered. The matcher is what makes this option
      // MORE necessary, not less.
      //
      // The option's other two consumers: components/ui/toast.tsx:338, which
      // behaves as intended, and the `animate-ping`/`pulse`/`spin` half of
      // the reduced-motion block in app/globals.css. Its ReactFlow half USED
      // to be a no-op: four `dashdraw` animations still `running` with
      // matchMedia true (measured, #252), because that override and React
      // Flow's own rule are the same selector at the same specificity, both
      // unlayered, and React Flow's stylesheet loads later, so source order
      // won it the cascade. Fixed by scoping the override under `.react-flow`
      // (raising its specificity); e2e/visual.spec.ts now asserts zero
      // `dashdraw` under reduce and four running under no-preference. So this
      // block IS honoured now, but for a reason that took three tries to get
      // right, which is why the assertion, not the CSS reading, is the proof.
      //
      // The two keys sit at different depths for a historical reason, not a
      // type one. `colorScheme` is a test option in its own right. So is
      // `reducedMotion` from @playwright/test 1.63
      // (`PlaywrightTestOptions.reducedMotion`, types/test.d.ts), and its
      // fixture defaults from `contextOptions.reducedMotion`
      // (playwright/lib/index.js:251), so both spellings reach the context
      // on the installed version. The nested form is kept here because it is
      // what e2e/mcp.spec.ts and e2e/payment-actions.spec.ts use and what the
      // committed baselines were measured under. Under `PW_PR_EVIDENCE=1`,
      // `evidenceUse` (e2e/support/pr-evidence.ts) adds the top-level key
      // with the same `reduce`, which wins over this one
      // (playwright/lib/index.js:327-328) and asks for the same thing.
      //
      // `satisfies` is load-bearing, not decoration: it is the only thing
      // that excess-property checks this literal, for the reason recorded in
      // this array's comment above (#249). A wrong value here is caught by
      // the clause on the `projects` spread as well; an unknown key is
      // caught only by this one: a misspelt `reducedMotionX` is a TS2561 at
      // this line instead of a silent no-op (measured on 1.63.0). It is
      // `PlaywrightTestProject["use"]` and NOT
      // `Partial<PlaywrightTestOptions>` on purpose: the latter rejects
      // worker options that belong here perfectly well — `trace: "on"` is a
      // TS2353 under it (re-measured on 1.63.0) — which would be a guard
      // giving a confidently wrong answer. The runtime assertion in
      // e2e/visual.spec.ts stays either way, because no type can tell you
      // whether Playwright actually DELIVERED the option to the context
      // (#216).
      colorScheme: "dark" as const,

      // `timezoneId` is the third render pin, and the only one of the three
      // that moves pixels. The frozen clock fixes the INSTANT; the timezone
      // decides the STRING, and lib/format.ts builds its Intl.DateTimeFormat
      // instances with no `timeZone` (lib/format.ts:39-56), so without this
      // the baselines were per-developer as well as per-platform: the June
      // rows of the payments table read "03:23 PM" in Europe/London and
      // "02:23 PM" in UTC. Measured before the pin: `TZ=UTC` on this Mac
      // failed the payments table against the committed darwin baseline on
      // 16183 pixels and a 16px height change, which reads as a visual
      // regression and is nothing of the kind (#379). UTC rather than
      // Europe/London because it is what GitHub's runners and the Playwright
      // image already default to, so one environment needs an override
      // instead of all of them.
      //
      // This pins the BROWSER. The `TZ: "UTC"` beside PAYPAL_EMULATOR_FROZEN_NOW in
      // this server's `env` pins the SERVER, and BOTH are needed rather than
      // either: the payments table is a client component
      // (components/dashboard/payments-client.tsx:431), so its dates are
      // formatted on the server AND again during hydration, and the
      // hydration re-render is what the screenshot catches. Measured with
      // the server pinned alone, browser on Europe/London: the SSR HTML says
      // "02:23 PM", the DOM says "03:23 PM", the page carries React error
      // #418 (a text hydration mismatch), and the run passes against the
      // Europe/London baseline — a pin that changed nothing it was added
      // for. e2e/visual.spec.ts asserts both halves for the same reason it
      // asserts `reducedMotion`: no type can tell you what Playwright and
      // Next actually delivered.
      timezoneId: "UTC",
      contextOptions: { reducedMotion: "reduce" as const },
    } satisfies PlaywrightTestProject["use"],
  },
  {
    name: "a11y",
    port: SURFACES_PORT,
    testMatch: /a11y\.spec\.ts/,
    use: devices["Desktop Chrome"] satisfies PlaywrightTestProject["use"],
  },
  {
    name: "mobile",
    port: SURFACES_PORT,
    testMatch: /mobile-shell\.spec\.ts/,
    use: devices["Pixel 7"] satisfies PlaywrightTestProject["use"],
  },
  {
    name: "webkit",
    port: SURFACES_PORT,
    testMatch: /webkit-readonly\.spec\.ts/,
    use: devices["Desktop Safari"] satisfies PlaywrightTestProject["use"],
  },
];

const chromiumTestIgnore = new RegExp(
  [...dedicatedProjects, ...surfaceProjects]
    .map((p) => p.testMatch.source)
    .join("|"),
);

const suite = defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  // Flake tolerance for the whole suite EXCEPT the "visual" project, whose
  // screenshot comparisons are deterministic and must not be re-asked, and
  // e2e/sandbox-mode.spec.ts, whose retry cannot pass once its full sync has
  // run — see PROJECT_RETRIES (#175, #952).
  retries: process.env.CI ? 2 : 0,
  // The JSON reporter feeds the CI "retried-but-passed" flake report; keep list
  // and html as before.
  //
  // orphan-reaper is FIRST, and it does its work in its constructor:
  // reporters are constructed before the webServer plugins start, which is
  // the last moment a port a previous run left held can still be cleared
  // (e2e/support/orphan-reaper.ts, #450). Before clean-tree as well as before
  // the servers, so that a server it stops has finished writing by the time
  // the tree is recorded.
  //
  // coverage-inputs-reset is SECOND, also in its constructor: under
  // COVERAGE=1 it empties the dump, ledger and cache directories
  // scripts/coverage-e2e.mjs checks, so the report step reads only this
  // run's (e2e/support/coverage-inputs-reset.ts, #1007). After the reaper,
  // because a server the reaper stops writes its dump there as it exits.
  //
  // clean-tree runs everywhere, CI or not: it is the assertion that the run
  // left the working tree alone, and it fails the run when it did not
  // (e2e/support/clean-tree-reporter.ts, #229). It comes before `list`,
  // `html` and `json` because the multiplexer calls `onEnd` in array order
  // and each reporter sees what the previous ones left in the shared result,
  // so listed last it would fail a run `json` had already serialised as
  // passed and `list` had already printed green.
  reporter: process.env.CI
    ? [
        ["./e2e/support/orphan-reaper.ts"],
        ["./e2e/support/coverage-inputs-reset.ts", { root: __dirname }],
        ["./e2e/support/clean-tree-reporter.ts"],
        ["list"],
        ["html"],
        ["json", { outputFile: "playwright-report/results.json" }],
      ]
    : [
        ["./e2e/support/orphan-reaper.ts"],
        ["./e2e/support/coverage-inputs-reset.ts", { root: __dirname }],
        ["./e2e/support/clean-tree-reporter.ts"],
        ["list"],
      ],
  use: {
    trace: "on-first-retry",
  },
  // All three `use` literals below carry the same `satisfies
  // PlaywrightTestProject["use"]` clause the surfaceProjects entries do, and
  // what the clause is FOR differs by literal, so do not collapse them.
  // Measured at 83e828d1, seeding each literal in turn:
  //
  //   • "chromium" and the dedicatedProjects map ARE compared against the
  //     project type without it, because `defineConfig` contextually types
  //     this array: a `colourScheme` typo in "chromium" and
  //     `ignoreHTTPSErrors: "yes"` in the map each failed, as a TS2769 "No
  //     overload matches this call" that printed the entry's whole inferred
  //     type through nested "not assignable" clauses and named no line but
  //     the entry's. The clause does not replace that check; it adds the one
  //     diagnostic a reader can act on, a TS2322 or TS2561 on the key.
  //   • the surfaceProjects map literal is NOT checked without it. Both
  //     seeds written directly into `{ ...p.use, baseURL }` were exit 0,
  //     because that entry is the element the subtype reduction described
  //     above this array drops, so `defineConfig` never sees its `use`. Here
  //     the clause is the only check there is, on the same footing as the
  //     entry clauses above (#249).
  //
  // The general lesson is not "hoisting loses the check": the
  // dedicatedProjects map is hoisted too and still reported its wrong value.
  // It is that whichever literal survives the union reduction is decided by
  // the OTHER entries' shapes, several lines away, so no literal here can be
  // read as checked. The clause is what makes each one answer for itself.
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${PORT}`,
      } satisfies PlaywrightTestProject["use"],
      // These need their own servers (credentials / a forward target), so they
      // run under the dedicated projects below.
      testIgnore: chromiumTestIgnore,
    },
    ...dedicatedProjects.map((p) => ({
      name: p.name,
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${p.port}`,
      } satisfies PlaywrightTestProject["use"],
      testMatch: p.testMatch,
    })),
    ...surfaceProjects.map((p) => ({
      name: p.name,
      use: {
        ...p.use,
        baseURL: `http://localhost:${p.port}`,
      } satisfies PlaywrightTestProject["use"],
      testMatch: p.testMatch,
      // `undefined` for a project with no override, which Playwright reads as
      // "inherit the top-level retries".
      retries: PROJECT_RETRIES[p.name],
    })),
  ],
  webServer: [
    paypalEmulatorServer({
      name: "offline",
      port: PORT,
      env: {
        // Force offline mode no matter what .env.local contains. With no
        // profile seeded this server also has zero credentials, so the pin is
        // belt and braces — and it is what keeps the first-run gate quiet.
        PAYPAL_EMULATOR_OFFLINE: "1",
        PAYPAL_EMULATOR_FORWARD_URL: "",
        // Every synced type is due the moment it is stamped, so the chip's
        // refusal to call PayPal on its own offline is what sync-indicator
        // .spec.ts actually observes, rather than nothing being due (#334).
        PAYPAL_EMULATOR_RESUME_SYNC_DUE_MS: "0",
        PAYPAL_EMULATOR_MOCK_URL: `http://127.0.0.1:${PORT}/api/mock`,
        // Unlocks the dev/test-only throw routes the error-boundary spec
        // needs. Set HERE only: every other server leaves them 404, which is
        // what proves the gate (see e2e/error-boundary.spec.ts).
        PAYPAL_EMULATOR_E2E: "1",
        // The one mock Log in with PayPal client e2e/login-consent.spec.ts
        // signs in through (#983). Every other server registers none, so the
        // a11y audit of /connect on the surfaces server reads the
        // "no client registered" state.
        PAYPAL_EMULATOR_LOGIN_CLIENTS: E2E_LOGIN_CLIENTS_ENV,
      },
    }),
    {
      // The env-switch server's PayPal: the same script as the two fakes
      // below, started in BAD_CREDENTIALS mode so it answers every token
      // exchange with PayPal's own 401 invalid_client. That is what the dummy
      // credentials used to earn from api-m.sandbox.paypal.com, minus the
      // network (#229).
      command: `node e2e/support/fake-paypal.mjs`,
      url: `http://127.0.0.1:${SWITCH_FAKE_PAYPAL_PORT}/_mode`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        FAKE_PAYPAL_PORT: String(SWITCH_FAKE_PAYPAL_PORT),
        FAKE_PAYPAL_MODE: "BAD_CREDENTIALS",
      },
    },
    paypalEmulatorServer({
      name: "switch",
      port: SWITCH_PORT,
      // Dummy credentials, stored as the one profile in this server's data
      // dir — that is what makes the environment toggle switchable now that
      // nothing reads the environment pair.
      profile: { clientId: "test-client-id", secret: "test-client-secret" },
      env: {
        // Every PayPal call is routed to the refusing fake above. TWO paths on
        // this server reach a token exchange, not one: each first-sync attempt
        // (sandbox never syncs successfully here, so every forward switch
        // tries again) and the Overview's balance card. Measured at the fake,
        // that is 2 exchanges per forward switch and 1 per /dashboard render
        // whose cache has lapsed — the balance cache holds one entry keyed on
        // the API base, so a mode flip invalidates it on its own. Both paths
        // get the 401 they got from real PayPal before, which is what
        // env-switch.spec.ts asserts the switch survives — the failed sync is
        // the subject, and it must stay failed (#229).
        PAYPAL_EMULATOR_PAYPAL_API_BASE: `http://127.0.0.1:${SWITCH_FAKE_PAYPAL_PORT}`,
        PAYPAL_EMULATOR_FORWARD_URL: "",
        PAYPAL_EMULATOR_MOCK_URL: `http://127.0.0.1:${SWITCH_PORT}/api/mock`,
      },
    }),
    {
      // The onboarding server's PayPal. Starts in SUCCESS mode: the wizard's
      // "Add sandbox" runs a real token exchange, and setup.spec.ts flips
      // this to BAD_CREDENTIALS for the one case that proves a refused pair
      // persists nothing.
      command: `node e2e/support/fake-paypal.mjs`,
      url: `http://127.0.0.1:${SETUP_FAKE_PAYPAL_PORT}/_mode`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { FAKE_PAYPAL_PORT: String(SETUP_FAKE_PAYPAL_PORT) },
    },
    paypalEmulatorServer({
      name: "setup",
      port: SETUP_PORT,
      // No `profile` and no PAYPAL_EMULATOR_OFFLINE, deliberately: zero stored
      // profiles with no data source chosen is the ONE state the first-run
      // gate fires in, and this is the only server in the suite that is in
      // it. Everything the wizard then does — the save, the offline escape —
      // moves this server out of that state, which is why setup.spec.ts is
      // serial and why nothing else runs here.
      env: {
        PAYPAL_EMULATOR_PAYPAL_API_BASE: `http://127.0.0.1:${SETUP_FAKE_PAYPAL_PORT}`,
        PAYPAL_EMULATOR_FORWARD_URL: "",
        PAYPAL_EMULATOR_MOCK_URL: `http://127.0.0.1:${SETUP_PORT}/api/mock`,
      },
    }),
    {
      // The forward target both webhook-forwarding servers deliver to.
      // Its inbox is what makes "this was never forwarded" provable.
      command: `node e2e/support/forward-sink.mjs`,
      url: `http://127.0.0.1:${SINK_PORT}/_received`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { SINK_PORT: String(SINK_PORT) },
    },
    paypalEmulatorServer({
      name: "forward",
      port: FORWARD_PORT,
      env: {
        // Fail-closed by default: no PAYPAL_EMULATOR_FORWARD_UNVERIFIED here.
        PAYPAL_EMULATOR_OFFLINE: "1",
        PAYPAL_EMULATOR_FORWARD_URL: SINK_HOOK_URL,
        PAYPAL_EMULATOR_MOCK_URL: `http://127.0.0.1:${FORWARD_PORT}/api/mock`,
      },
    }),
    paypalEmulatorServer({
      name: "bypass",
      port: BYPASS_PORT,
      env: {
        // The development bypass, switched on — so the escape hatch and its
        // warnings are tested, not just described.
        PAYPAL_EMULATOR_OFFLINE: "1",
        PAYPAL_EMULATOR_FORWARD_URL: SINK_HOOK_URL,
        PAYPAL_EMULATOR_FORWARD_UNVERIFIED: "true",
        PAYPAL_EMULATOR_MOCK_URL: `http://127.0.0.1:${BYPASS_PORT}/api/mock`,
      },
    }),
    {
      // A PayPal that answers whatever the test needs it to.
      command: `node e2e/support/fake-paypal.mjs`,
      url: `http://127.0.0.1:${FAKE_PAYPAL_PORT}/_mode`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { FAKE_PAYPAL_PORT: String(FAKE_PAYPAL_PORT) },
    },
    paypalEmulatorServer({
      name: "tunnel",
      port: TUNNEL_PORT,
      profile: { clientId: "e2e-tunnel-client", secret: "e2e-tunnel-secret" },
      env: {
        // The registered-tunnel path: credentials present, a webhook id seeded,
        // and every PayPal call routed to the fake above. Both seams are
        // environment-variable-only, and the API base one is loopback-only
        // (lib/env.ts) — no value either of them can take reaches PayPal.
        PAYPAL_EMULATOR_PAYPAL_API_BASE: `http://127.0.0.1:${FAKE_PAYPAL_PORT}`,
        PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID: "WH-E2E-TUNNEL",
        PAYPAL_EMULATOR_FORWARD_URL: SINK_HOOK_URL,
        // Two seconds instead of five minutes, so dashboard-freshness.spec.ts
        // can see a returning tab re-sync an overdue type (#334).
        PAYPAL_EMULATOR_RESUME_SYNC_DUE_MS: "2000",
        PAYPAL_EMULATOR_MOCK_URL: `http://127.0.0.1:${TUNNEL_PORT}/api/mock`,
        // One name the Host check accepts besides loopback, so
        // e2e/trusted-hosts.spec.ts can prove a trusted Host passes while its
        // Origin, a Cloudflare edge header and an untrusted Host do not.
        PAYPAL_EMULATOR_TRUSTED_HOSTS: "trusted-e2e.test",
      },
    }),
    {
      // The sandbox project's own PayPal. Same script as the fake above, a
      // different port: that one's verification mode and event queue belong
      // to the tunnel and poll specs.
      command: `node e2e/support/fake-paypal.mjs`,
      url: `http://127.0.0.1:${SANDBOX_FAKE_PAYPAL_PORT}/_mode`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { FAKE_PAYPAL_PORT: String(SANDBOX_FAKE_PAYPAL_PORT) },
    },
    paypalEmulatorServer({
      name: "sandbox",
      port: SANDBOX_PORT,
      profile: { clientId: "test-client-id", secret: "test-secret" },
      env: {
        // A PayPal Emulator that is genuinely NOT offline: credentials present, mode
        // sandbox, and every PayPal call answered by the fake above with
        // canned data. That is what makes a successful sync — rows written and
        // dataSource flipped to "real" — provable, and what turns each
        // action's non-offline refusal branch into a reachable path.
        PAYPAL_EMULATOR_PAYPAL_API_BASE: `http://127.0.0.1:${SANDBOX_FAKE_PAYPAL_PORT}`,
        PAYPAL_EMULATOR_FORWARD_URL: "",
        PAYPAL_EMULATOR_MOCK_URL: `http://127.0.0.1:${SANDBOX_PORT}/api/mock`,
      },
    }),
    paypalEmulatorServer({
      name: "destructive",
      port: DESTRUCTIVE_PORT,
      env: {
        // Offline and alone: resetAllData wipes every table, so it needs a
        // database no other spec is standing on.
        PAYPAL_EMULATOR_OFFLINE: "1",
        // Configured but dead, so the forward-target health check's
        // "unreachable" verdict is a real network outcome here.
        PAYPAL_EMULATOR_FORWARD_URL: DEAD_FORWARD_URL,
        PAYPAL_EMULATOR_MOCK_URL: `http://127.0.0.1:${DESTRUCTIVE_PORT}/api/mock`,
      },
    }),
    paypalEmulatorServer({
      name: "surfaces",
      port: SURFACES_PORT,
      env: {
        // Offline, on its own seed: the axe audit, the Pixel 7 project and
        // the WebKit project all read every route, the /approve audit
        // creates one order, and the status reason audit in
        // e2e/a11y.spec.ts creates and suspends one subscription. That is
        // why they are not on the shared offline server, where those
        // records would appear mid-suite in somebody else's table.
        PAYPAL_EMULATOR_OFFLINE: "1",
        PAYPAL_EMULATOR_FORWARD_URL: "",
        PAYPAL_EMULATOR_MOCK_URL: `http://127.0.0.1:${SURFACES_PORT}/api/mock`,
      },
    }),
    paypalEmulatorServer({
      name: "visual",
      port: VISUAL_PORT,
      env: {
        PAYPAL_EMULATOR_OFFLINE: "1",
        PAYPAL_EMULATOR_FORWARD_URL: "",
        PAYPAL_EMULATOR_MOCK_URL: `http://127.0.0.1:${VISUAL_PORT}/api/mock`,
        // A frozen clock, and the only server that has one in a normal run:
        // the seed writes now-relative timestamps and the dashboard renders
        // them as absolute strings, so without this every screenshot differs
        // from the last by the width of a changed date — which masking cannot
        // fix, because a masked table cell still resizes its column
        // (e2e/support/frozen-clock.cjs). Under PW_PR_EVIDENCE=1 every PayPal Emulator
        // server is frozen too, at EVIDENCE_NOW (e2e/support/pr-evidence.ts),
        // and this server keeps FROZEN_NOW because this `env` is spread after
        // EVIDENCE_SERVER_ENV in paypalEmulatorServer and wins.
        NODE_OPTIONS: "--require ./e2e/support/frozen-clock.cjs",
        // This freezes the SERVER clock only. Its BROWSER half is not a
        // context option here (no `use.clock` in @playwright/test 1.63,
        // checked against the installed types): the visual spec pins it per
        // page with page.clock.setFixedTime, and to a DIFFERENT, later
        // instant, because the seed sits after this one. Under
        // PW_PR_EVIDENCE=1 the coverage fixture pins every page to
        // EVIDENCE_NOW first, and the visual spec's own pin replaces it. The
        // FROZEN_NOW comment above has the reasoning (#481).
        PAYPAL_EMULATOR_FROZEN_NOW: FROZEN_NOW,
        // A pinned timezone beside that clock, because the clock fixes the
        // instant and the process still decides the string (#379). This is
        // the SERVER half; the browser half is `timezoneId` on the visual
        // project above, and the comment there has the measurement for why
        // neither half is enough on its own.
        TZ: "UTC",
      },
    }),
    paypalEmulatorServer({
      name: "cassette-record",
      port: CASSETTE_RECORD_PORT,
      profile: { clientId: "test-client-id", secret: "test-secret" },
      env: {
        // Sandbox, on the BASE-9 fake: the only mode cassette recording is
        // allowed in, and the fake is what makes a recorded create → capture →
        // refund session reproducible.
        PAYPAL_EMULATOR_PAYPAL_API_BASE: `http://127.0.0.1:${SANDBOX_FAKE_PAYPAL_PORT}`,
        PAYPAL_EMULATOR_FORWARD_URL: "",
        PAYPAL_EMULATOR_MOCK_URL: `http://127.0.0.1:${CASSETTE_RECORD_PORT}/api/mock`,
      },
    }),
    paypalEmulatorServer({
      name: "cassette-replay",
      port: CASSETTE_REPLAY_PORT,
      env: {
        // Offline, and alone on its data dir: the cassette the spec copies in
        // is the only recording it can answer from, so a hit, a fall-through
        // to the emulator and a strict miss are each unambiguous.
        PAYPAL_EMULATOR_OFFLINE: "1",
        PAYPAL_EMULATOR_FORWARD_URL: "",
        PAYPAL_EMULATOR_MOCK_URL: `http://127.0.0.1:${CASSETTE_REPLAY_PORT}/api/mock`,
      },
    }),
  ],
});

/**
 * Hand Playwright only the servers this command line selected (#539): all of
 * them for a bare `playwright test`, UI mode, or any process that is not the
 * CLI (a test worker, Vitest importing this file). Said out loud when it is
 * fewer, so a spec that fails on a refused connection in a focused run has
 * the reason one scroll up.
 */
const allWebServers = webServersOf(suite);
const selectedWebServers = selectWebServers(
  suite,
  __dirname,
  CROSS_SERVER_SPECS,
  readTestSelection(process.argv),
);
if (selectedWebServers.length < allWebServers.length) {
  console.log(
    `[e2e servers] starting ${selectedWebServers.length} of ` +
      `${allWebServers.length} web servers for this selection: ` +
      `${selectedWebServers.map((server) => server.url).join(", ")}. ` +
      `A spec that cannot connect to a server outside that list needs its ` +
      `row in CROSS_SERVER_SPECS (playwright.config.ts); a run with no ` +
      `--project and no test filter starts all of them.`,
  );
}

/**
 * PW_PR_EVIDENCE=1 layers the evidence pins over every project's `use`
 * (e2e/support/pr-evidence.ts, #498). Over the project rather than the
 * top-level `use`, because every project spreads a device descriptor and a
 * project's `use` wins over the top level. Retries, reporters and the project
 * list are the same in both modes; without the flag `suite.projects` is
 * handed over untouched.
 */
const projects = PR_EVIDENCE
  ? suite.projects?.map((project) => ({
      ...project,
      use: evidenceUse(project.use),
    }))
  : suite.projects;

const config = { ...suite, projects, webServer: selectedWebServers };
export default config;
