import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { E2E_CATALOG_LOCKFILE, E2E_DATA_DIRS } from "./support/data-dirs.mjs";
import { SEEDED_PROFILE_ID } from "./support/seeded-profile.mjs";

/**
 * The catalog lockfile a sandbox apply writes lands in THIS SERVER'S data dir,
 * and the working tree's copy is never created (#238).
 *
 * #234 stopped the suite rewriting the developer's committed
 * paypal.catalog.lock.json by giving every PayPal Emulator server a
 * PAYPAL_EMULATOR_CATALOG_LOCKFILE inside the throwaway dir it wipes on boot. Three
 * checks watched that, and all three were negative: the config sets the
 * variable (tests/unit/e2e-server-isolation.test.ts), lib/catalog honours it
 * (tests/unit/catalog-lockfile.test.ts), and the working tree does not move
 * across a run (e2e/support/clean-tree-reporter.ts). Nothing had ever watched
 * the write itself, because nothing could: writeLockfile only fires on a
 * SANDBOX plan-create, and the fake PayPal had no product/plan create
 * endpoints, so the path was unreachable from the suite.
 *
 * It is reachable now, and this is the positive observation — both halves in
 * one test, because either alone is half the claim: the file exists in
 * .paypal-emulator-e2e/sandbox with the ids this apply was handed, AND
 * <cwd>/paypal.catalog.lock.json does not exist.
 *
 * The clean-tree reporter cannot stand in for this. It diffs `git status`, and
 * every .paypal-emulator* dir is gitignored — a server writing the developer's REAL
 * .paypal-emulator/ is invisible to it. Which is also why the structural unit test
 * exists, and why this spec asserts a path rather than a tree.
 *
 * Runs on the credentialed "sandbox" server: offline derives its plan ids
 * (lib/catalog/ids.ts) instead of recording them, so sandbox is the only mode
 * in which a lockfile is written at all.
 *
 * @route /api/catalog/[action]
 */

test.describe.configure({ mode: "serial" });

/**
 * Resolved against this file, not the working directory. Both paths are
 * relative to the repo root — the servers' cwd and the config's dir — and a
 * spec that resolved them against process.cwd() would silently check the
 * wrong two files when run from e2e/ (the shape #234 shipped and had to fix
 * in its own reporter).
 */
const REPO_ROOT = join(__dirname, "..");

/**
 * Where PAYPAL_EMULATOR_CATALOG_LOCKFILE points this server: its own throwaway dir,
 * as a reader would type it relative to the repo root.
 */
const ISOLATED = `${E2E_DATA_DIRS.sandbox}/${E2E_CATALOG_LOCKFILE}`;
const ISOLATED_LOCKFILE = join(REPO_ROOT, ISOLATED);

/** Where lib/catalog/lockfile.ts falls back to WITHOUT that variable. */
const COMMITTED_LOCKFILE = join(REPO_ROOT, "paypal.catalog.lock.json");

/** The four plan keys the sample catalog declares (two plans × two currencies). */
const PLAN_KEYS = [
  "pro-annual@EUR",
  "pro-annual@USD",
  "pro-monthly@EUR",
  "pro-monthly@USD",
];

/** This server's shared-state file — dataSource lives here. */
const STATE_FILE = join(REPO_ROOT, E2E_DATA_DIRS.sandbox, "state.json");

interface ApplyResponse {
  mode: string;
  applied: Array<{ action: string; key: string; id: string }>;
  blocked: boolean;
}

/**
 * Both candidate paths and whether each is on disk, keyed by the path as a
 * reader would type it. One assertion over BOTH is what makes a failure
 * self-describing: "the data dir has none and the working tree has one" is a
 * sentence only an unset PAYPAL_EMULATOR_CATALOG_LOCKFILE can produce, where either
 * half alone reads just as well as "the apply did nothing".
 */
function placement(): Record<string, boolean> {
  return {
    [ISOLATED]: existsSync(ISOLATED_LOCKFILE),
    "paypal.catalog.lock.json": existsSync(COMMITTED_LOCKFILE),
  };
}

async function apply(request: APIRequestContext): Promise<ApplyResponse> {
  const res = await request.post("/api/catalog/apply", {
    data: { env: "sandbox" },
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as ApplyResponse;
  // Apply resolves ids per MODE, and only sandbox records them. A server that
  // had drifted to offline would answer 200 having written nothing, which is
  // the one way this spec could pass while proving nothing.
  expect(body.mode).toBe("sandbox");
  expect(body.blocked).toBe(false);
  return body;
}

let savedState: string | null = null;

test.beforeAll(() => {
  // A sandbox apply needs a non-offline PayPal Emulator, and this server's data source
  // is walked through "mock" and back by sandbox-mode.spec.ts. Forced to
  // "real" here and restored afterwards, so this file is order-independent —
  // the same thing approval-real-return.spec.ts does on this server.
  try {
    savedState = readFileSync(STATE_FILE, "utf8");
  } catch {
    savedState = null;
  }
  const parsed = savedState ? JSON.parse(savedState) : { config: {} };
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(
    STATE_FILE,
    `${JSON.stringify({ ...parsed, dataSource: "real" }, null, 2)}\n`,
  );

  // The data dir is this server's to wipe, and it wipes it on boot — removing
  // the lockfile here as well is what makes "absent, then present" hold on a
  // RETRY too, so the file below can only be the one this apply wrote.
  rmSync(ISOLATED_LOCKFILE, { force: true });
});

test.afterAll(() => {
  if (savedState !== null) writeFileSync(STATE_FILE, savedState);
  else rmSync(STATE_FILE, { force: true });
});

test.describe("catalog apply — where the lockfile lands", () => {
  test("a sandbox apply writes the lockfile into the data dir, and never the working tree", async ({
    request,
  }) => {
    // Neither path exists yet. The working-tree one has never existed in this
    // repo (nobody has applied to a real sandbox and committed the result), so
    // it is asserted rather than snapshotted: "does not exist" is the claim,
    // and a spec that quietly weakened it to "unchanged" would report a pass
    // for a developer whose lockfile the suite had just rewritten in place.
    expect(placement()).toEqual({
      [ISOLATED]: false,
      "paypal.catalog.lock.json": false,
    });

    const body = await apply(request);

    // The write path was actually reached: four plans created at the other
    // end, each with an id THAT END chose. Nothing in this repo can derive a
    // P-FAKE-APPLIED-n, which is the point — a plan id is unguessable here,
    // and that is the entire reason a lockfile exists.
    const created = body.applied.filter((c) => c.action === "create-plan");
    expect(created.map((c) => c.key).sort()).toEqual(PLAN_KEYS);
    for (const change of created) {
      expect(change.id).toMatch(/^P-FAKE-APPLIED-\d+$/);
    }

    // Both halves, in one assertion. Either alone is half the claim: a
    // lockfile in the data dir says nothing about what else was written, and
    // an absent working-tree copy is equally true of an apply that never ran.
    expect(placement()).toEqual({
      [ISOLATED]: true,
      "paypal.catalog.lock.json": false,
    });

    // And it holds the ids from THIS apply's response, not an earlier run's,
    // under the slot of the profile that applied them. The slot is
    // `sandbox:<profileId>` rather than a bare `sandbox`: plan ids belong to
    // one PayPal app, so a shared slot handed account B account A's ids,
    // reconciled them against B's token, and overwrote A's mapping.
    expect(JSON.parse(readFileSync(ISOLATED_LOCKFILE, "utf8"))).toEqual({
      version: 1,
      plans: Object.fromEntries(
        created.map((c) => [c.key, { [`sandbox:${SEEDED_PROFILE_ID}`]: c.id }]),
      ),
    });
  });

  test("re-applying resolves those recorded ids and writes nothing new", async ({
    request,
  }) => {
    const before = readFileSync(ISOLATED_LOCKFILE, "utf8");

    const body = await apply(request);

    // Every plan was found by the id the lockfile recorded — the fake serves
    // them by id only, so this is the recorded id being spent, not a name
    // match — and an id that resolved is an id that needs no re-creating.
    expect(body.applied).toEqual([]);
    expect(readFileSync(ISOLATED_LOCKFILE, "utf8")).toBe(before);
    expect(placement()).toEqual({
      [ISOLATED]: true,
      "paypal.catalog.lock.json": false,
    });
  });
});
