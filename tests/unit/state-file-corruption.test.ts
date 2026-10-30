/**
 * A corrupt `state.json` must not present as a fresh install.
 *
 * `readState()` used to catch ENOENT and a JSON parse failure identically and
 * return the empty state, silently. Since Phase 2 that file is the ONLY place
 * a PayPal credential lives, and the empty state is what arms the first-run
 * wizard, so one hand-edited trailing comma — in a file /docs/modes and
 * SECURITY.md both name — destroyed every stored profile:
 *
 *   1. `readState()` swallows the parse error and answers "nothing chosen";
 *   2. `firstRunUnanswered()` is therefore true, and /dashboard redirects to
 *      /setup — the developer's sandbox has apparently vanished;
 *   3. they press "Start offline instead", which writes
 *      `{ dataSource: "mock", config: {} }` over the top. Profile secrets,
 *      the active selection, `paypal_emulator_tunnel_webhook_ids` and the sync window
 *      are all gone, with no copy anywhere.
 *
 * A missing file IS a fresh install; a file that exists but cannot be read is
 * a developer's secrets. The two are separated now: the unreadable file is
 * moved aside to `state.json.corrupt-<timestamp>` and the reason is printed
 * before anything can overwrite it. PayPal Emulator still boots (this runs inside the
 * database-file resolver, where throwing would take the whole app down), but
 * the bytes survive and can be renamed back.
 *
 * A THIRD outcome is neither of those: the file could not be opened at all.
 * EACCES after a permission change, EMFILE under fd exhaustion, EBUSY from a
 * Windows lock — the bytes were never seen, so calling it corrupt is a guess,
 * and acting on that guess renamed a perfectly VALID state.json aside and
 * presented the wizard: this fix reproducing the very bug it exists to
 * prevent. Nor may it read as the empty state, because `writeState` renames a
 * new file over the name without ever opening the old one. So it refuses,
 * and the file is left exactly where it is.
 *
 * The inner `credential_profiles` list has the same hole on a WRITE path, and
 * its own guard: degrading to `[]` and serialising that back is a delete, so
 * the writers refuse instead.
 */

import {
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import type * as NodeFs from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";

// The open failure EACCES, EMFILE and EBUSY produce, injected. Making one for
// real needs `chmod 000` (which root, i.e. half the CI containers in the
// world, ignores) or an fd-exhausted process, neither of which a unit test
// can arrange portably. Only `state.json` and only while the flag is set:
// everything else in node:fs is the real thing, because this file asserts
// against files on disk.
const injected = vi.hoisted(() => ({
  readFailure: null as NodeJS.ErrnoException | null,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  const real = actual.readFileSync as (...args: unknown[]) => unknown;
  return {
    ...actual,
    readFileSync: (...args: unknown[]) => {
      if (injected.readFailure && String(args[0]).endsWith("state.json")) {
        throw injected.readFailure;
      }
      return real(...args);
    },
  };
});

const dir = tempDataDir("state-file-corruption", {
  environment: null,
  credentials: false,
});
const STATE_FILE = join(dir, "state.json");

/** An `open(2)` refusal, exactly as node reports one. */
function unopenable(): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(
    `EACCES: permission denied, open '${STATE_FILE}'`,
  );
  err.code = "EACCES";
  err.syscall = "open";
  err.path = STATE_FILE;
  return err;
}

// Deferred so tempDataDir() above sets PAYPAL_EMULATOR_DATA_DIR before lib/state-store
// first reads it. Belt and braces since #285: the dir is resolved per use.
const {
  firstRunUnanswered,
  preservedStateFile,
  setDataSource,
  UNREADABLE_PROFILE_LIST_MESSAGE,
} = await import("@/lib/state-store");
const { addCredentialProfile } = await import("@/lib/credential-profiles");

const SECRET = "EPrivateSecret000000000000000000000000001234";

/** A stored profile, as `state.json` really holds it. */
const PROFILE = {
  id: "marketplace",
  label: "Marketplace",
  clientId: "AeXampleClientId0000000000000000000000007890",
  secret: SECRET,
  createdAt: "2025-01-01T00:00:00.000Z",
  appId: "APP-80W284485P519543T",
  lastTestedAt: "2025-01-01T00:00:00.000Z",
  lastTestOk: true,
  notes: null,
  accountEmail: null,
};

/** A valid state file carrying one profile, its tunnel record and the rest. */
function validStateJson(): string {
  return JSON.stringify(
    {
      dataSource: "real",
      config: {
        credential_profiles: JSON.stringify([PROFILE]),
        active_credential_profile: "marketplace",
        paypal_emulator_tunnel_webhook_ids: '["WH-OWNED-BY-PAYPAL-EMULATOR"]',
        sync_days: "7",
      },
    },
    null,
    2,
  );
}

/**
 * That file, broken the way the reviewer's example breaks it: a trailing
 * comma left by a hand edit.
 */
function writeCorruptStateFile(): string {
  const corrupt = `${validStateJson().replace(/\}\s*$/, ",\n}")}\n`;
  writeFileSync(STATE_FILE, corrupt, { mode: 0o600 });
  return corrupt;
}

/**
 * The same file, valid, with an mtime nothing can have cached: `readState`
 * answers from an mtime-keyed cache, and a cache hit returns before the open
 * this file is here to fail.
 */
function writeValidStateFile(): string {
  const valid = `${validStateJson()}\n`;
  writeFileSync(STATE_FILE, valid, { mode: 0o600 });
  utimesSync(STATE_FILE, new Date(1_000), new Date(1_000));
  return valid;
}

/** Every `state.json.corrupt-*` the store has moved aside. */
function preservedFiles(): string[] {
  return readdirSync(dir).filter((f) => f.startsWith("state.json.corrupt-"));
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  injected.readFailure = null;
});

describe("an unreadable state.json", () => {
  it("is left exactly where it is when it could not be opened at all", async () => {
    const valid = writeValidStateFile();
    const before = preservedFiles();
    injected.readFailure = unopenable();

    // The read the dashboard layout's first-run gate performs. It refuses,
    // because nothing here knows what the file says: the guess it used to
    // make was "corrupt", which renamed this perfectly valid file to
    // state.json.corrupt-<ts> and sent the developer to the wizard with
    // their profiles apparently gone — the data-loss symptom this whole
    // module exists to prevent, reproduced from a transient EACCES.
    expect(() => firstRunUnanswered()).toThrow(/could not read/);

    // Nothing moved aside, and the file is byte-identical under the name
    // PayPal Emulator reads.
    expect(preservedFiles()).toEqual(before);
    injected.readFailure = null;
    expect(readFileSync(STATE_FILE, "utf8")).toBe(valid);

    // And the write that destroyed profiles cannot run either: every writer
    // reads through the same function first, so the throw fences the rename
    // that would have replaced these bytes. (Returning the empty state here
    // would NOT have been enough — writeState renames a new file over this
    // name without ever opening the old one.)
    injected.readFailure = unopenable();
    await expect(setDataSource("mock")).rejects.toThrow(/could not read/);
    injected.readFailure = null;
    expect(readFileSync(STATE_FILE, "utf8")).toBe(valid);
  });

  it("is moved aside with its secrets intact before anything overwrites it", async () => {
    const corrupt = writeCorruptStateFile();

    // The read that the dashboard layout's gate performs. PayPal Emulator does not
    // throw here on purpose — `readState` runs on every database-file
    // resolution — so the file has to be rescued rather than defended.
    expect(firstRunUnanswered()).toBe(true);

    // Rescued at the moment it was found unreadable, NOT at the moment
    // something tried to write: by the time the wizard's escape hatch runs,
    // the developer's bytes are already safe under a second name.
    const [preserved] = preservedFiles();
    expect(preserved).toBeDefined();
    expect(preserved).toMatch(
      /^state\.json\.corrupt-\d{4}-\d{2}-\d{2}T[\d-]+Z$/,
    );
    expect(readFileSync(join(dir, preserved!), "utf8")).toBe(corrupt);

    // Loud, not silent. A file that vanished without a word is the whole
    // reason this was worth fixing.
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("could not be read as JSON"),
    );

    // Now the thing that used to destroy it: "Start offline instead".
    await setDataSource("mock");

    // PayPal Emulator carries on — the escape hatch still works, so a corrupt file
    // does not brick the dashboard.
    expect(JSON.parse(readFileSync(STATE_FILE, "utf8"))).toMatchObject({
      dataSource: "mock",
    });

    // …and the profile survived it. Exactly one preserved copy, still
    // holding the secret and the tunnel-ownership record.
    expect(preservedFiles()).toEqual([preserved]);
    const rescued = readFileSync(join(dir, preserved!), "utf8");
    expect(rescued).toContain(SECRET);
    expect(rescued).toContain("WH-OWNED-BY-PAYPAL-EMULATOR");
  });

  it("refuses a profile write when the stored list itself is unreadable", async () => {
    // Outer JSON fine, inner list truncated — a write path that degraded to
    // `[]` here would serialise the new profile ALONE over the top, deleting
    // pairs that fixing one character would have brought back.
    const stored = '[{"id":"marketplace","clientId":"AeXample","secret":"';
    writeFileSync(
      STATE_FILE,
      `${JSON.stringify(
        { dataSource: "real", config: { credential_profiles: stored } },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );

    const result = await addCredentialProfile({
      label: "Second app",
      clientId: "AeSecondClientId000000000000000000000007890",
      secret: "ESecondSecret00000000000000000000000001234",
    });

    expect(result).toEqual({ error: UNREADABLE_PROFILE_LIST_MESSAGE });
    // The unreadable text is still there to be fixed by hand — untouched,
    // not replaced by a list holding only the profile that was just refused.
    expect(
      JSON.parse(readFileSync(STATE_FILE, "utf8")).config.credential_profiles,
    ).toBe(stored);
  });
});

/**
 * What the browser is told. The rename is a `console.error` in the terminal,
 * and the developer is looking at a first-run wizard — which is what a
 * preserved file and the original data-loss bug have in common. The notice
 * (components/layout/preserved-state-notice.tsx) is the difference.
 */
describe("the preserved file the UI names", () => {
  it("is found from the data dir, not from having done the rename", () => {
    const before = preservedFiles();
    // Written by HAND: no read in this test corrupts anything, which is the
    // case that matters. This was first written as a module variable set by
    // the rename, and Next gives instrumentation, proxy.ts, Server Actions
    // and the RSC render separate module graphs — the rename happens on the
    // boot path, so the render that has to report it held a different copy of
    // the module and the notice never appeared. Also why it survives a
    // restart: the file is still there, and so are the only copies of the
    // secrets.
    const older = join(dir, "state.json.corrupt-2020-01-01T00-00-00-000Z");
    const newer = join(dir, "state.json.corrupt-2030-01-01T00-00-00-000Z");
    writeFileSync(older, "{}", { mode: 0o600 });
    writeFileSync(newer, "{}", { mode: 0o600 });

    // The newest, because that is the one holding the state the developer
    // was last running with.
    expect(preservedStateFile()).toBe(newer);

    // And it stops naming a file the developer has dealt with: the message
    // tells them to rename it back, so a notice that outlived the file would
    // send them looking for one that is not there.
    rmSync(older);
    rmSync(newer);
    expect(preservedStateFile()).toBe(
      before.length > 0 ? join(dir, before.toSorted().at(-1)!) : null,
    );
  });
});
