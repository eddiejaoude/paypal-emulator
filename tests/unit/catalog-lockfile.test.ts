/**
 * The id lockfile — read/write round-trip and the pure get/set helpers.
 * Points STUDIO_CATALOG_LOCKFILE at a throwaway path.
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

const DIR = ".tmp-lockfile-unit";
process.env.STUDIO_CATALOG_LOCKFILE = `${DIR}/paypal.catalog.lock.json`;

beforeAll(() => rmSync(DIR, { recursive: true, force: true }));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

describe("lockfile helpers (pure)", () => {
  it("get/set are immutable and keyed by env", () => {
    const empty = emptyLockfile();
    const a = setPlanId(empty, "sandbox", "pro-monthly@USD", "P-1");
    const b = setPlanId(a, "live", "pro-monthly@USD", "P-2");
    expect(getPlanId(b, "sandbox", "pro-monthly@USD")).toBe("P-1");
    expect(getPlanId(b, "live", "pro-monthly@USD")).toBe("P-2");
    // Original untouched.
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

  it("treats a corrupt lockfile as empty (never wedges apply)", async () => {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(lockfilePath(), "{ not json", "utf8");
    const lock = await readLockfile();
    expect(lock).toEqual({ version: 1, plans: {} });
  });
});
