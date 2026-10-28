/**
 * The id lockfile — read/write round-trip and the pure get/set helpers.
 * Points PAYPAL_EMULATOR_CATALOG_LOCKFILE at a throwaway path.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { rmSync, writeFileSync, mkdirSync } from "node:fs";
import {
  readLockfile,
  writeLockfile,
  getPlanId,
  setPlanId,
  emptyLockfile,
  lockfilePath,
} from "@/lib/catalog/lockfile";
import { tempDataDir } from "../support/temp-data-dir";

// A throwaway data dir even though nothing here is about the data dir:
// `readLockfile` asks how many credential profiles are stored before it can
// decide whether a flat `sandbox` slot is adoptable, and that read goes
// through state.json. Without this the suite read the developer's real
// credential file — and `readState` moves an unparseable one aside as
// `state.json.corrupt-<stamp>`, so a green run could leave their plaintext
// profiles under a name nothing looks for (#285). Zero profiles is also what
// the assertions below assume: with one, the flat ids get adopted into that
// profile's slot, so a developer's own `.paypal-emulator` decided the behaviour.
tempDataDir("catalog-lockfile", { environment: null, credentials: false });

const DIR = ".tmp-lockfile-unit";
process.env.PAYPAL_EMULATOR_CATALOG_LOCKFILE = `${DIR}/paypal.catalog.lock.json`;

beforeAll(() => rmSync(DIR, { recursive: true, force: true }));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

describe("lockfile helpers (pure)", () => {
  it("get/set are immutable and keyed by plan", () => {
    const empty = emptyLockfile();
    const a = setPlanId(empty, "sandbox", "pro-monthly@USD", "P-1");
    const b = setPlanId(a, "sandbox", "pro-annual@USD", "P-2");
    expect(getPlanId(b, "sandbox", "pro-monthly@USD")).toBe("P-1");
    expect(getPlanId(b, "sandbox", "pro-annual@USD")).toBe("P-2");
    // Neither earlier value was written in place: an apply that mutated the
    // lockfile it was handed would lose the ids it did not touch.
    expect(getPlanId(a, "sandbox", "pro-annual@USD")).toBeUndefined();
    expect(getPlanId(empty, "sandbox", "pro-monthly@USD")).toBeUndefined();
  });

  it("returns undefined for an unknown key", () => {
    expect(getPlanId(emptyLockfile(), "sandbox", "nope@USD")).toBeUndefined();
  });
});

describe("lockfile read/write", () => {
  it("reads an empty lockfile when the file is missing", async () => {
    const lock = await readLockfile();
    expect(lock).toEqual({ version: 1, plans: {} });
  });

  it("round-trips through disk", async () => {
    let lock = emptyLockfile();
    lock = setPlanId(lock, "sandbox", "pro-monthly@EUR", "P-EUR");
    lock = setPlanId(lock, "sandbox", "pro-monthly@USD", "P-USD");
    await writeLockfile(lock);
    const read = await readLockfile();
    expect(getPlanId(read, "sandbox", "pro-monthly@USD")).toBe("P-USD");
    expect(getPlanId(read, "sandbox", "pro-monthly@EUR")).toBe("P-EUR");
  });

  it("throws on a corrupt lockfile instead of treating it as empty", async () => {
    // An "empty" read here would make the next sandbox apply re-create every
    // plan as a permanent duplicate — fail loudly with a fixable message.
    mkdirSync(DIR, { recursive: true });
    writeFileSync(lockfilePath(), "{ not json", "utf8");
    await expect(readLockfile()).rejects.toThrow(/corrupt/);
  });
});
