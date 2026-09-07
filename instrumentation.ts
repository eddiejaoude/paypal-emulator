/**
 * Startup instrumentation — Next.js runs `register()` once per server
 * instance (see node_modules/next/dist/docs/01-app/03-api-reference/
 * 03-file-conventions/instrumentation.md).
 *
 * WHEN it runs differs by command, and both the refusal and the seed below
 * depend on it:
 *   • `next dev` — eagerly, while the dev server prepares, before it listens;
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
 * from a process this hook has not cleared. Under `next start` that is
 * "before the first request is answered", not "before the port is bound".
 *
 * Three jobs. First the live-intent refusal: Studio targets PayPal's sandbox
 * or its own offline emulator and nothing else, so a process started with the
 * variables that used to select production must not run — reading them as
 * "sandbox" would leave a developer believing a gate is watching that no
 * longer exists, and a console warning is indistinguishable from being
 * ignored.
 *
 * Then the one-time import of the `.env.local` credential pair
 * (lib/legacy-credential-import.ts). It belongs here because it has to happen
 * before the first request decides whether to send the developer to the
 * first-run wizard, and it runs AFTER the refusal because a process declaring
 * live intent must die without having touched any state.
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
    const { assertNoLiveIntent } = await import("@/lib/env-flags");
    try {
      assertNoLiveIntent();
    } catch (err) {
      console.error(`[studio] ${err instanceof Error ? err.message : err}`);
      // Reached before any route handler, page, Server Action or proxy.ts
      // runs, because all of them are behind the same prepare() this hook is
      // part of. Exiting is the refusal.
      process.exit(1);
    }

    // Same reason for the dynamic import: this chain reaches `node:path`,
    // `node:fs` and the "server-only" fence — through lib/credential-profiles
    // → lib/state-store, and through lib/db, which it imports for the
    // `sandbox.db` adoptions below. It still OPENS no database: the two
    // functions called here rename and enumerate files, and nothing on the
    // path calls getDb(). The Edge bundle is the reason for the shape either
    // way, and @libsql/client is now one more thing it must not contain.
    const { adoptStrandedSandboxDb, importLegacyEnvCredentials } =
      await import("@/lib/legacy-credential-import");
    await importLegacyEnvCredentials();
    // After the import, so the profile it just created is the "exactly one
    // stored profile" a leftover sandbox.db can be adopted for.
    await adoptStrandedSandboxDb();

    // Runs AFTER the credential import, because that import is what decides
    // whether a profile exists — and `seedOfflineData()` asks the same
    // first-run question before it records a data source.
    //
    // Offline-gated inside `ensureOfflineSeed()`, so a sandbox process never
    // opens offline.db here, and idempotent, so a warm data dir pays one
    // emptiness probe.
    //
    // A failure is logged, not fatal. The dataset is a showcase; refusing to
    // boot over it would turn "your samples are missing" into "Studio does
    // not start", and the layout's own call still seeds on the next render.
    //
    // Dynamic for the third time and for the same reason as the two above: a
    // static import is hoisted out of this branch into the Edge bundle, and
    // this chain reaches SQLite (@libsql/client) and `node:fs` through
    // lib/db, neither of which the Edge runtime has.
    const { ensureOfflineSeed } = await import("@/lib/emulator/seed");
    try {
      await ensureOfflineSeed();
    } catch (err) {
      console.error(
        `[studio] Could not load the offline sample data at startup: ` +
          `${err instanceof Error ? err.message : err}. Studio will retry on ` +
          `the next dashboard load.`,
      );
    }
  }
}
