/**
 * lib/env-flags with one assertion wrapped around `dataDir()`: the directory
 * it answers with has to be the throwaway one the test file redirected
 * `PAYPAL_EMULATOR_DATA_DIR` to. Everything else in the module is re-exported
 * untouched.
 *
 * `dataDir()` is the single chokepoint every piece of PayPal Emulator's local state
 * goes through — lib/state-store.ts (`state.json`), lib/db.ts (the SQLite
 * files), lib/cassette-store.ts and lib/emulator/cert.ts — so guarding it
 * covers what the libSQL guard structurally cannot see.
 *
 * That gap was real, not theoretical. The libSQL guard only fires when a
 * database is OPENED, so the census behind #285 only ever counted database
 * openers: three unit files reached the developer's real `state.json` through
 * `readState()` without any temp data dir, and two of them RENAMED it —
 * `readState` moves an unparseable file aside as `state.json.corrupt-<ts>`,
 * so a green run could leave the developer's plaintext credential profiles
 * gone from where every other tool looks for them. That file is also the one
 * `writeState()` replaces by rename, which makes it the more dangerous half
 * of #285, and it never opens a database.
 *
 * This guard also fires EARLIER than the libSQL one: at the moment the path
 * is resolved, before the read or the write that uses it. A guard that only
 * fires on `createClient` reports the damage; this one prevents it.
 *
 * Wired in as a `resolve.alias` in vitest.config.mts and, since #304, in
 * vitest.contract.config.mts (anchored to the exact
 * specifier, so this file's own relative import of the real module is not
 * redirected into itself). Every importer in the app uses the `@/lib/…` form,
 * so there is no path around it.
 */
import { dataDir as realDataDir } from "../../lib/env-flags";
import { refusal, refuse } from "./data-dir-check";

export * from "../../lib/env-flags";

export function dataDir(): string {
  const dir = realDataDir();
  const reason = refuse(dir);
  if (reason !== null) {
    throw refusal(`Refusing to use the data directory ${dir}`, reason);
  }
  return dir;
}
