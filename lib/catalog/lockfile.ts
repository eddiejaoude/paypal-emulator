/**
 * The id lockfile — paypal.catalog.lock.json, committed alongside the catalog.
 *
 * PayPal generates plan ids (create ignores any id you send), so the id for a
 * logical plan differs per environment and can't be derived. The lockfile
 * records the PayPal-assigned ids apply captured, keyed by logical plan, so the
 * runtime resolver and drift detection can map "pro-monthly@USD" to the right
 * P-… in sandbox (and live).
 *
 * Offline is deliberately absent — offline ids are deterministic (lib/catalog/
 * ids), so there is nothing to record and nothing to drift on a reset.
 * Products are absent too: their ids are set explicitly on create, so they're
 * the same everywhere and derivable from the key.
 *
 * The path is overridable via STUDIO_CATALOG_LOCKFILE, relative to the
 * working directory — which is how every test server keeps its own.
 */

import "server-only";

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Environments whose ids PayPal assigns (offline is deterministic). */
export type LockEnv = "sandbox" | "live";

export interface Lockfile {
  version: number;
  /** logical plan key ("pro-monthly@USD") → { sandbox?, live? } PayPal ids. */
  plans: Record<string, Partial<Record<LockEnv, string>>>;
}

export function emptyLockfile(): Lockfile {
  return { version: 1, plans: {} };
}

/**
 * Where the lockfile sits: beside the catalog in the repo root, unless
 * STUDIO_CATALOG_LOCKFILE moves it.
 *
 * Every e2e server IS given that variable, pointed inside its own throwaway
 * data dir — playwright.config.ts's `studioServer()` derives it from the same
 * dir it wipes on boot, so a 13th server cannot forget it, and the run is
 * failed if `git status` moves at all. Until #229 this sentence was a claim
 * about a variable nobody set: an apply during a test run wrote the working
 * tree's lockfile, and the claim had already been copied into .env.example.
 *
 * `turbopackIgnore` for the same reason as lib/env-flags.ts's `dataDir()`:
 * the path is read at runtime only, and a `process.cwd()` Turbopack cannot
 * fold makes it trace the whole project into the server bundle.
 */
export function lockfilePath(): string {
  return join(
    /*turbopackIgnore: true*/ process.cwd(),
    process.env.STUDIO_CATALOG_LOCKFILE ?? "paypal.catalog.lock.json",
  );
}

/**
 * Read + parse the lockfile. A MISSING file is a normal state (never applied
 * to sandbox yet) and reads as empty. A CORRUPT file throws: treating it as
 * empty would make the next sandbox apply re-create every plan as a duplicate
 * — plans can never be deleted in PayPal, so that pollution is permanent.
 */
export async function readLockfile(): Promise<Lockfile> {
  let text: string;
  try {
    text = await readFile(lockfilePath(), "utf8");
  } catch {
    return emptyLockfile();
  }
  let parsed: Partial<Lockfile>;
  try {
    parsed = JSON.parse(text) as Partial<Lockfile>;
  } catch {
    throw new Error(
      `${lockfilePath()} is corrupt (not valid JSON). Restore it from git or ` +
        `fix it by hand — refusing to treat it as empty, because that would ` +
        `re-create every sandbox plan as a duplicate on the next apply.`,
    );
  }
  return {
    version: typeof parsed.version === "number" ? parsed.version : 1,
    plans: parsed.plans && typeof parsed.plans === "object" ? parsed.plans : {},
  };
}

/** Write the lockfile as pretty JSON (stable key order for clean diffs). */
export async function writeLockfile(lock: Lockfile): Promise<void> {
  const sortedPlans: Lockfile["plans"] = {};
  for (const key of Object.keys(lock.plans).sort()) {
    // Object.keys only yields keys the object has; the check is what says so
    // to the compiler, and JSON.stringify drops an undefined value anyway.
    const plan = lock.plans[key];
    if (plan) sortedPlans[key] = plan;
  }
  const out: Lockfile = { version: lock.version, plans: sortedPlans };
  const path = lockfilePath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(out, null, 2) + "\n", "utf8");
}

/** The recorded PayPal id for a logical plan key in an environment, or undefined. */
export function getPlanId(
  lock: Lockfile,
  env: LockEnv,
  planKey: string,
): string | undefined {
  return lock.plans[planKey]?.[env];
}

/** Return a new lockfile with the id recorded (pure — does not write). */
export function setPlanId(
  lock: Lockfile,
  env: LockEnv,
  planKey: string,
  id: string,
): Lockfile {
  return {
    ...lock,
    plans: {
      ...lock.plans,
      [planKey]: { ...lock.plans[planKey], [env]: id },
    },
  };
}
