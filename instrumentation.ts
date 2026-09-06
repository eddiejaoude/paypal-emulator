/**
 * Startup instrumentation — the one hook Next.js runs before the server
 * accepts a request (`register`, see node_modules/next/dist/docs/01-app/
 * 03-api-reference/03-file-conventions/instrumentation.md).
 *
 * Its only job here is the live-intent refusal. Studio targets PayPal's
 * sandbox or its own offline emulator and nothing else, so a process started
 * with the variables that used to select production must not run: reading
 * them as "sandbox" would leave a developer believing a gate is watching that
 * no longer exists, and a console warning is indistinguishable from being
 * ignored.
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
      // The Node.js server instance owns the process and reaches this before
      // any request is served, so exiting here is the refusal.
      process.exit(1);
    }
  }
}
