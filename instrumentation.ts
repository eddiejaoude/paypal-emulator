/**
 * Startup instrumentation — Next.js runs `register()` once per server
 * instance (see node_modules/next/dist/docs/01-app/03-api-reference/
 * 03-file-conventions/instrumentation.md).
 *
 * WHEN it runs differs by command, and the refusal below depends on it:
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
 * it — so no request can reach PayPal from a process this hook has not
 * cleared. Under `next start` the refusal is therefore "before the first
 * request is answered", not "before the port is bound".
 *
 * Two jobs. First the live-intent refusal: Studio targets PayPal's sandbox or
 * its own offline emulator and nothing else, so a process started with the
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
 * The message is printed and the process exited rather than left to the
 * thrown error alone: Next wraps a register() rejection in its own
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

    // Same reason for the dynamic import: this one reaches `node:path` and
    // the "server-only" fence through lib/credential-profiles →
    // lib/state-store. (It does NOT open the database — nothing in that
    // chain touches lib/db — so the reason is the module fences, not SQLite.)
    const { importLegacyEnvCredentials } =
      await import("@/lib/legacy-credential-import");
    await importLegacyEnvCredentials();
  }
}
