/**
 * The id lockfile — paypal.catalog.lock.json, committed alongside the catalog.
 *
 * PayPal generates plan ids (create ignores any id you send), so the id for a
 * logical plan differs per PayPal APP and can't be derived. The lockfile
 * records the PayPal-assigned ids apply captured, keyed by logical plan and
 * then by the sandbox profile whose app assigned them, so the runtime
 * resolver and drift detection can map "pro-monthly@USD" to the right P-… for
 * the account PayPal Emulator is currently authenticating as (see `sandboxSlot`).
 *
 * Offline is deliberately absent — offline ids are deterministic (lib/catalog/
 * ids), so there is nothing to record and nothing to drift on a reset.
 * Products are absent too: their ids are set explicitly on create, so they're
 * the same everywhere and derivable from the key.
 *
 * The path is overridable via PAYPAL_EMULATOR_CATALOG_LOCKFILE: relative to the
 * working directory, or absolute, and a blank value is refused rather than
 * treated as a filename (`resolvePathOverride`). That is how every test
 * server keeps its own.
 */

import "server-only";

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { resolvePathOverride } from "@/lib/env-flags";
import {
  profileListAuthoritative,
  readCredentialProfiles,
} from "@/lib/state-store";

/**
 * The key a plan's PayPal-assigned id is recorded under: one slot PER SANDBOX
 * PROFILE, `sandbox:<profileId>`.
 *
 * It used to be the single literal `"sandbox"` for every profile, and that
 * made the lockfile lie about which account a plan id belongs to. A plan lives
 * inside ONE PayPal app: applying the catalog under profile B reconciled
 * profile A's recorded ids against B's token, found them missing, created new
 * plans and overwrote A's mapping — after which switching back to A created
 * duplicates, and in between `resolve.ts` handed checkout flows the other
 * account's plan id. PayPal enforces plan ownership, so those calls fail
 * loudly rather than moving money in the wrong account, but the mapping was
 * still being destroyed. Plans cannot be deleted in PayPal, so the duplicates
 * are permanent.
 *
 * With NO stored profile there is nothing to key by, so the unattributed
 * `"sandbox"` slot is used — the same slot every pre-per-profile lockfile
 * wrote, which is why `readLockfile` can adopt one for a machine with exactly
 * one profile.
 */
export function sandboxSlot(profileId: string | null): string {
  return profileId
    ? `${LEGACY_SANDBOX_SLOT}:${profileId}`
    : LEGACY_SANDBOX_SLOT;
}

/** The slot every lockfile wrote before ids were keyed per profile. */
const LEGACY_SANDBOX_SLOT = "sandbox";

export interface Lockfile {
  version: number;
  /**
   * logical plan key ("pro-monthly@USD") → slot ("sandbox:<profileId>") →
   * the PayPal id that profile's app assigned.
   */
  plans: Record<string, Record<string, string>>;
}

export function emptyLockfile(): Lockfile {
  return { version: 1, plans: {} };
}

/**
 * Where the lockfile sits: beside the catalog in the repo root, unless
 * PAYPAL_EMULATOR_CATALOG_LOCKFILE moves it.
 *
 * Every e2e server IS given that variable, pointed inside its own throwaway
 * data dir — playwright.config.ts's `paypalEmulatorServer()` derives it from the same
 * dir it wipes on boot, so a 13th server cannot forget it, and the run is
 * failed if `git status` moves at all. Until #229 this sentence was a claim
 * about a variable nobody set: an apply during a test run wrote the working
 * tree's lockfile, and the claim had already been copied into .env.example.
 *
 * An absolute override is honoured and a blank one refused, both of them in
 * `resolvePathOverride` (lib/env-flags.ts) so this file and catalog/save.ts
 * cannot drift apart on the same question. The refusal has to reach the
 * caller, which is why `readLockfile` below calls this ABOVE its try block:
 * inside it, the throw would be caught by the same handler that turns a
 * missing file into an empty lockfile.
 */
export function lockfilePath(): string {
  return resolvePathOverride(
    "PAYPAL_EMULATOR_CATALOG_LOCKFILE",
    process.env.PAYPAL_EMULATOR_CATALOG_LOCKFILE,
    "paypal.catalog.lock.json",
  );
}

/**
 * Read + parse the lockfile. A MISSING file is a normal state (never applied
 * to sandbox yet) and reads as empty. A CORRUPT file throws: treating it as
 * empty would make the next sandbox apply re-create every plan as a duplicate
 * — plans can never be deleted in PayPal, so that pollution is permanent.
 *
 * A pre-per-profile lockfile is adopted on the way through, and only when the
 * owner is not a guess: exactly one stored profile means the ids under the
 * unattributed `"sandbox"` slot can only be that profile's app's. The old slot
 * is KEPT as well — with two profiles nothing can say which of them applied
 * it, and dropping the only record of a plan id that cannot be re-derived is
 * worse than leaving a line nothing reads.
 */
export async function readLockfile(): Promise<Lockfile> {
  // ABOVE the try: a refused override (see `lockfilePath`) is a configuration
  // fault the caller must see, and the handler below exists to turn a missing
  // file into an empty lockfile. Inside, the two were indistinguishable, and
  // that is how a blank PAYPAL_EMULATOR_CATALOG_LOCKFILE reached the first PayPal
  // create before anything complained (#255).
  const path = lockfilePath();
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return emptyLockfile();
  }
  let parsed: Partial<Lockfile>;
  try {
    parsed = JSON.parse(text) as Partial<Lockfile>;
  } catch {
    throw new Error(
      `${path} is corrupt (not valid JSON). Restore it from git or ` +
        `fix it by hand. Refusing to treat it as empty, because that would ` +
        `re-create every sandbox plan as a duplicate on the next apply.`,
    );
  }
  return adoptLegacySlot({
    version: typeof parsed.version === "number" ? parsed.version : 1,
    plans: parsed.plans && typeof parsed.plans === "object" ? parsed.plans : {},
  });
}

/**
 * Copy unattributed ids into the sole stored profile's slot. See above.
 *
 * When the owner IS a guess (zero or several stored profiles, or a list
 * PayPal Emulator cannot trust), the flat ids are kept and left unread, and that is
 * said out loud. Silence made the upgrade invisible: the developer's recorded
 * plan ids look lost, and the first apply under either profile re-creates
 * every plan in whichever app those ids belonged to. Plans cannot be deleted
 * in PayPal, so those duplicates are permanent — a sentence naming the keys
 * is what lets the developer move the line under the right slot first.
 *
 * Reported once per set of flat ids, because `readLockfile` also runs on the
 * runtime resolve path (lib/catalog/resolve.ts) and a per-request sentence is
 * one nobody reads.
 */
function adoptLegacySlot(lock: Lockfile): Lockfile {
  const profiles = profileListAuthoritative() ? readCredentialProfiles() : [];
  const only = profiles.length === 1 ? profiles[0] : undefined;
  if (!only) {
    reportUnadoptedLegacySlot(lock, profiles.length);
    return lock;
  }
  const slot = sandboxSlot(only.id);
  const plans: Lockfile["plans"] = {};
  let adopted = false;
  for (const [planKey, ids] of Object.entries(lock.plans)) {
    const legacy = ids[LEGACY_SANDBOX_SLOT];
    if (legacy !== undefined && ids[slot] === undefined) {
      plans[planKey] = { ...ids, [slot]: legacy };
      adopted = true;
    } else {
      plans[planKey] = ids;
    }
  }
  return adopted ? { version: lock.version, plans } : lock;
}

/** The flat ids the sentence above was already printed for. */
let unadoptedReported: string | null = null;

function reportUnadoptedLegacySlot(lock: Lockfile, profileCount: number): void {
  const flat = Object.entries(lock.plans).flatMap(([planKey, ids]) => {
    const legacy = ids[LEGACY_SANDBOX_SLOT];
    return legacy === undefined ? [] : `${planKey} = ${legacy}`;
  });
  if (flat.length === 0) return;
  const signature = flat.join(", ");
  if (unadoptedReported === signature) return;
  unadoptedReported = signature;
  console.warn(
    `[paypal-emulator] ${lockfilePath()} records plan ids under the unattributed ` +
      `"${LEGACY_SANDBOX_SLOT}" slot (${signature}), written before ids were ` +
      "keyed per sandbox profile. PayPal Emulator cannot say which PayPal app " +
      "assigned them: " +
      (profileCount === 0
        ? "no sandbox profile is stored"
        : `${profileCount} sandbox profiles are stored`) +
      ". Those ids are being kept but not read, so the next catalog apply " +
      "creates fresh plans in whichever app it runs against. Move each line " +
      `under "${LEGACY_SANDBOX_SLOT}:<profileId>" to keep them.`,
  );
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

/** The recorded PayPal id for a logical plan key in one slot, or undefined. */
export function getPlanId(
  lock: Lockfile,
  slot: string,
  planKey: string,
): string | undefined {
  return lock.plans[planKey]?.[slot];
}

/** Return a new lockfile with the id recorded (pure — does not write). */
export function setPlanId(
  lock: Lockfile,
  slot: string,
  planKey: string,
  id: string,
): Lockfile {
  return {
    ...lock,
    plans: {
      ...lock.plans,
      [planKey]: { ...lock.plans[planKey], [slot]: id },
    },
  };
}
