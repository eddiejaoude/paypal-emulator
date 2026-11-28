/**
 * The data-dir guard is armed in THIS project too, not just in `unit`.
 *
 * Both guards are `resolve.alias` entries at the root of vitest.config.mts,
 * and the component project picks them up by inheriting the root config
 * (`extends: true`, Vitest 5's default for an inline project) — one setting,
 * in a config block that is edited for unrelated reasons, and no component
 * test reaches `dataDir()` today. So nothing would notice an `extends: false`
 * there until a component test grew a store import and started reading the
 * developer's real `.paypal-emulator`, which is the shape of #285: the file
 * that armed the bug was three modules away and added for an unrelated
 * reason.
 *
 * A jsdom project can do this damage as easily as a node one — the modules
 * under `lib/` are the same files, and `readState` renames an unparseable
 * `state.json` (plaintext credential profiles) aside on a plain READ.
 *
 * Deliberately does not touch `@libsql/client`: the open-side guard is the
 * unit suite's to exercise, and pulling libSQL's native build into a jsdom
 * worker to re-assert the same alias mechanism buys nothing.
 */
import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataDir } from "@/lib/env-flags";
import { QUARANTINE_DATA_DIR } from "../stubs/data-dir-check";

describe("the data dir a component test can reach", () => {
  it("is refused when it is not a throwaway one", () => {
    const original = process.env.PAYPAL_EMULATOR_DATA_DIR;
    delete process.env.PAYPAL_EMULATOR_DATA_DIR;
    try {
      expect(() => dataDir()).toThrow(/no PAYPAL_EMULATOR_DATA_DIR is set/);
      // The path and the test, because a guard that only throws leaves the
      // developer hunting for which file did it.
      expect(() => dataDir()).toThrow(/\.paypal-emulator/);
      expect(() => dataDir()).toThrow(/is refused when it is not a throwaway/);
    } finally {
      process.env.PAYPAL_EMULATOR_DATA_DIR = original;
    }
  });

  it("is the quarantine one until a file asks for its own", () => {
    // Nothing in this file calls tempDataDir(), which makes it the proof
    // that tests/setup.ts reset the variable: without the reset the value
    // here would be whatever the previous file in the worker left, or
    // nothing at all, and either answer decides by file order whether a
    // forgotten tempDataDir() is caught.
    expect(process.env.PAYPAL_EMULATOR_DATA_DIR).toBe(QUARANTINE_DATA_DIR);
    expect(() => dataDir()).toThrow(/quarantine directory/);
    expect(() => dataDir()).toThrow(/call tempDataDir\(\)/);
  });

  it("is allowed when it is", () => {
    const original = process.env.PAYPAL_EMULATOR_DATA_DIR;
    // Not tempDataDir(): nothing here writes a file, so this asserts the
    // guard's boundary rather than needing a directory to exist.
    const throwaway = join(tmpdir(), "paypal-emulator-component-guard");
    process.env.PAYPAL_EMULATOR_DATA_DIR = throwaway;
    try {
      expect(dataDir()).toBe(throwaway);
    } finally {
      if (original === undefined) delete process.env.PAYPAL_EMULATOR_DATA_DIR;
      else process.env.PAYPAL_EMULATOR_DATA_DIR = original;
    }
  });
});
