/**
 * Startup instrumentation — Next.js runs `register()` once per server
 * instance (see node_modules/next/dist/docs/01-app/03-api-reference/
 * 03-file-conventions/instrumentation.md).
 *
 * WHEN it runs differs by command, and both the refusal and the seed below
 * depend on it:
 *   • `next dev` — eagerly, while the dev server prepares, which it does
 *     inside the socket's `listening` handler: after the port is bound and
 *     written to process.env.PORT, before the first request is served
 *     (node_modules/next/dist/server/lib/start-server.js);
 *   • `next start` — lazily, on the FIRST request: production skips the eager
 *     prepare (next.js "We shouldn't prepare the server in production"), so
 *     the process prints `✓ Ready` first and the hook fires from
 *     BaseServer.handleRequest → prepare() → runInstrumentationHookIfAvailable;
 *   • `next build` — not at all (NEXT_PHASE is the production-build phase).
 *
 * The control still holds in all three: nothing app-side serves before
 * prepare() resolves — route handlers, Server Actions, pages and proxy.ts all
 * sit behind it, and the router serves only public/ and /_next/static without
 * it — so no request can reach PayPal, and no render can read the database,
 * from a process this hook has not cleared. Under both commands that is
 * "before the first request is answered", not "before the port is bound":
 * the port is bound first in each.
 *
 * Four jobs. First the refusals, which share one `catch` because both end the
 * process: live intent, because PayPal Emulator targets PayPal's sandbox or its own
 * offline emulator and nothing else, so a process started with the variables
 * that used to select production must not run — reading them as "sandbox"
 * would leave a developer believing a gate is watching that no longer exists,
 * and a console warning is indistinguishable from being ignored; then the
 * data directory, because a PAYPAL_EMULATOR_DATA_DIR that is set but blank is refused
 * (#368) and the boot is where a developer can still read why.
 *
 * Then the database shutdown hook (`registerDbShutdown` in lib/db.ts), so a
 * stopped server leaves each profile's rows in its `.db` file rather than
 * only in the `-wal` beside it (#868). Here because this is the one place
 * that runs once per server process and nowhere else.
 *
 * Then the offline sample dataset, seeded before the first render rather than
 * by it. `app/dashboard/layout.tsx` also calls `ensureOfflineSeed()`, and
 * that call cannot order anything for the page it wraps: App Router renders a
 * layout and its child segment CONCURRENTLY, so `app/dashboard/page.tsx`
 * issues its `Promise.all` of reads at the same moment the layout is still
 * writing the sample rows. Measured on a fresh data dir, twice, with the
 * emulator unreachable so only the layout could seed:
 *
 *   • request 1 to `/dashboard` rendered the PRE-SYNC FALLBACK — the
 *     fabricated `mockStats` headline ($24,863.50 gross over 312 completed
 *     payments and 546 active subscriptions, and the two
 *     `synced.buyer@email.com` reporting rows that lead `mockPayments`) beside
 *     a scope chip reading "No payment data yet", because `hasSynced()` had
 *     answered false while `sync_meta` was still empty;
 *   • request 1 to `/dashboard/invoices` rendered the "No invoices" empty
 *     state, because that page has no fallback at all;
 *   • request 2 to either rendered the seeded dataset.
 *
 * So every developer's first ever dashboard load showed data that disagreed
 * with itself, and a reload silently replaced it. It was reproducible enough
 * to be captured as a screenshot baseline and reviewed as correct (#274).
 * Seeding here closes the window: `register()` must complete before the
 * server answers a request, so no render can observe a half-seeded offline
 * database. The layout's call stays as the self-heal for a store emptied
 * while the process lives.
 *
 * Last, the wiring block (`printStartupWiring` in lib/startup-wiring.ts,
 * #1025): the dashboard, the `PAYPAL_API_BASE` to point an app at, the
 * credentials that target accepts, the emulator base, the API target, the
 * forward target and the MCP endpoint, so a developer or a coding agent that
 * only reads the terminal can wire an app without opening Connect. It comes
 * last so a refused boot never prints it (the refusal stays the last word)
 * and so it follows the seed. Its URLs come from the port PayPal Emulator is bound
 * to (lib/env.ts `getPayPalEmulatorPort`, unless PAYPAL_EMULATOR_MOCK_URL overrides it), and
 * they are right under both commands because Next writes that port in the
 * `listening` handler before it prepares and runs this hook (#1037, the
 * ordering is argued once beside `getPayPalEmulatorPort`). Under `next start` it
 * prints on the first request, after `✓ Ready`, which is later still. It is
 * information, so a failure to build it is logged and the boot carries on.
 * Silent on CI runners and on the e2e server that sets PAYPAL_EMULATOR_E2E=1.
 *
 * The refusal's message is printed and the process exited rather than left to
 * the thrown error alone: Next wraps a register() rejection in its own
 * "error occurred while loading instrumentation hook" prefix, and in dev it
 * is recoverable — an edit elsewhere would restart the server and the refusal
 * would scroll away. Exiting makes the refusal the last word.
 *
 * Everything runtime-specific is imported INSIDE the NEXT_RUNTIME branch, the
 * shape the instrumentation guide prescribes ("Importing runtime-specific
 * code"). Next compiles this file for the Edge runtime too — proxy.ts and any
 * edge route handler register from that bundle — and a top-level import put
 * lib/env-flags (hence `node:path`) and `process.exit` into it, which the
 * Edge runtime supports neither of: every request logged an unsupported-API
 * warning. NEXT_RUNTIME is a per-bundle build constant, so with the import
 * inside the branch the Edge copy of this hook compiles to nothing.
 */

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Dynamic on purpose: a static import is hoisted out of this branch and
    // into the Edge bundle, which supports neither `node:path` nor
    // `process.exit`. See the file comment.
    const { assertNoLiveIntent, dataDir } = await import("@/lib/env-flags");
    try {
      assertNoLiveIntent();
      // Resolved, not used: `dataDir()` refuses a PAYPAL_EMULATOR_DATA_DIR that is set
      // but blank (#368), and this is where that refusal belongs. Left to its
      // first real caller it would surface as whatever that caller was doing
      // — a SQLite open, a state read inside a render — with the variable's
      // name buried in a stack. Here it is the boot's answer, in the same
      // place the live-intent refusal is, and it costs one `path.resolve`.
      dataDir();
    } catch (err) {
      console.error(
        `[paypal-emulator] ${err instanceof Error ? err.message : err}`,
      );
      // Reached before any route handler, page, Server Action or proxy.ts
      // runs, because all of them are behind the same prepare() this hook is
      // part of. Exiting is the refusal.
      process.exit(1);
    }

    // What the environment widened or got wrong, said once per boot. Not part
    // of the wiring block, which CI and the e2e servers silence: whoever
    // reads a CI container's log is exactly who needs to see that the Host
    // check accepts more than localhost (#1186), or that a variable name was
    // mistyped and changes nothing (#1221). After the refusals, so a refused
    // boot still ends on the refusal. Dynamic for the reason given above.
    const { trustedHostsNotices } = await import("@/lib/request-origin");
    for (const line of trustedHostsNotices()) console.warn(line);
    const { unknownPayPalEmulatorVars } = await import("@/lib/env-names.mjs");
    for (const name of unknownPayPalEmulatorVars(process.env)) {
      console.warn(
        `[paypal-emulator] Ignoring ${name}: PayPal Emulator does not read a ` +
          "variable by that name. Check the spelling against the " +
          "Configuration page, /docs/configuration.",
      );
    }

    // Fold every open database's write-ahead log into its file when the
    // server is stopped, so a copy of the data dir taken afterwards holds the
    // rows (#868). lib/db.ts says why that happens at the signal. Dynamic
    // for the reason given above.
    const { registerDbShutdown } = await import("@/lib/db");
    registerDbShutdown(process);

    // The offline sample dataset. Runs after the refusal, so a process
    // declaring live intent dies without having touched any state.
    //
    // Offline-gated inside `ensureOfflineSeed()`, so a sandbox process never
    // opens offline.db here, and idempotent, so a warm data dir pays one
    // emptiness probe.
    //
    // A failure is logged, not fatal. The dataset is a showcase; refusing to
    // boot over it would turn "your samples are missing" into "PayPal Emulator does
    // not start", and the layout's own call still seeds on the next render.
    //
    // Dynamic for the second time and for the same reason as the one above: a
    // static import is hoisted out of this branch into the Edge bundle, and
    // this chain reaches SQLite (@libsql/client) and `node:fs` through
    // lib/db, neither of which the Edge runtime has.
    const { ensureOfflineSeed } = await import("@/lib/emulator/seed");
    try {
      await ensureOfflineSeed();
    } catch (err) {
      console.error(
        `[paypal-emulator] Could not load the offline sample data at startup: ` +
          `${err instanceof Error ? err.message : err}. PayPal Emulator will retry on ` +
          `the next dashboard load.`,
      );
    }

    // The wiring block (#1025): the URLs and credentials a developer points
    // their app at, printed once so the terminal answers what Connect does.
    // Last, so a refusal above has already exited and stays the last word,
    // and after the seed, so the block is the final thing the boot says.
    // Informational, so a failure is logged rather than fatal. Dynamic for
    // the reason given above: it reaches lib/state-store and `node:fs`.
    const { printStartupWiring } = await import("@/lib/startup-wiring");
    try {
      await printStartupWiring();
    } catch (err) {
      console.error(
        `[paypal-emulator] Could not print PayPal Emulator's wiring at startup: ` +
          `${err instanceof Error ? err.message : err}. The same values are ` +
          `on the dashboard's Connect page.`,
      );
    }
  }
}
