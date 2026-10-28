/**
 * A PayPal credential pair in the process environment is INERT (#289).
 *
 * `PAYPAL_CLIENT_ID` / `PAYPAL_CLIENT_SECRET` used to be PayPal Emulator's
 * credentials, and then — for one release — a pair still in `.env.local` was
 * imported once on boot as a stored profile. Neither is true any more: a
 * sandbox is added in the first-run wizard, the header switcher's "+", or
 * Settings, and proved against PayPal's sandbox before it is stored.
 *
 * This file is the fence around that. The failure it guards against is
 * silent and expensive: a reader who re-adds an env read (a "convenience"
 * for CI, a resurrected import) gives `.env.local` authority over which
 * PayPal app PayPal Emulator authenticates as, and the plaintext file the whole
 * feature exists to retire becomes load-bearing again. Nothing on screen
 * would say so — PayPal Emulator would simply have credentials nobody typed into it.
 *
 * Asserted through the REAL boot hook and the real resolver, with a pair
 * exported and an empty data dir, because that is exactly the shape of the
 * mistake: an env read anywhere on the boot path shows up here as a profile
 * that appeared from nowhere.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tempDataDir } from "../support/temp-data-dir";

// No profile seeded: everything below asks whether the environment can
// produce one. `environment: null` leaves the mode to fall out of the stored
// profiles, so a pair that WAS read would also flip PayPal Emulator to sandbox mode.
const dir = tempDataDir("env-credentials-inert", {
  environment: null,
  credentials: false,
  noForwardUrl: true,
});

/** A real-shaped pair: long, unbroken, and never a real credential. */
const ENV_CLIENT_ID = `AeEnvPairThatMustNotBeRead${"0".repeat(50)}abcd`;
const ENV_SECRET = `EEnvSecretThatMustNotBeRead${"0".repeat(50)}wxyz`;

const previousRuntime = process.env.NEXT_RUNTIME;
const previousAllowLive = process.env.PAYPAL_EMULATOR_ALLOW_LIVE;

beforeAll(() => {
  process.env.PAYPAL_CLIENT_ID = ENV_CLIENT_ID;
  process.env.PAYPAL_CLIENT_SECRET = ENV_SECRET;
  // The hook only does work in the Node bundle; the Edge copy compiles to
  // nothing (see instrumentation.ts). Unset, register() would return early
  // and this file would pass without having exercised the boot path at all.
  process.env.NEXT_RUNTIME = "nodejs";
  // The same real register() refuses live intent, and this is the only unit
  // test that calls it. A PAYPAL_EMULATOR_ALLOW_LIVE inherited from the developer's
  // shell therefore takes the boot hook's `process.exit(1)` branch, and the
  // case below dies as `process.exit unexpectedly called with "1"` — a
  // failure that says nothing about credentials.
  delete process.env.PAYPAL_EMULATOR_ALLOW_LIVE;
});

afterAll(() => {
  delete process.env.PAYPAL_CLIENT_ID;
  delete process.env.PAYPAL_CLIENT_SECRET;
  if (previousRuntime === undefined) delete process.env.NEXT_RUNTIME;
  else process.env.NEXT_RUNTIME = previousRuntime;
  if (previousAllowLive === undefined)
    delete process.env.PAYPAL_EMULATOR_ALLOW_LIVE;
  else process.env.PAYPAL_EMULATOR_ALLOW_LIVE = previousAllowLive;
});

it("boots with a pair exported and stores no profile from it", async () => {
  const { register } = await import("@/instrumentation");
  await register();

  const { listCredentialProfiles, getActiveProfileId, resolveCredentials } =
    await import("@/lib/credential-profiles");

  expect(await listCredentialProfiles()).toEqual([]);
  expect(await getActiveProfileId()).toBeNull();
  // The question every PayPal call asks. A pair that reached this answer
  // would be signing real requests as an app nobody chose in the UI.
  expect(await resolveCredentials()).toBeNull();
});

it("leaves no credential trace in the state file", async () => {
  const statePath = join(dir, "state.json");
  const config: Record<string, string> = existsSync(statePath)
    ? (JSON.parse(readFileSync(statePath, "utf8")).config ?? {})
    : {};

  // A stored profile list or an active selection would each mean something
  // on the boot path had read the environment.
  expect(config.credential_profiles ?? "[]").toBe("[]");
  expect(config.active_credential_profile ?? "").toBe("");
  // And the secret itself is nowhere on disk, whatever key it might arrive
  // under.
  const raw = existsSync(statePath) ? readFileSync(statePath, "utf8") : "";
  expect(raw).not.toContain(ENV_SECRET);
  expect(raw).not.toContain(ENV_CLIENT_ID);
});

it("stays offline, because a pair is not a stored sandbox", async () => {
  const { hasStoredCredentials, storedProfileCount } =
    await import("@/lib/state-store");

  expect(hasStoredCredentials()).toBe(false);
  expect(storedProfileCount()).toBe(0);

  // The mode a dashboard render would show. Sandbox mode is only reachable
  // through a stored profile, so an env read would surface here as PayPal Emulator
  // silently going online against an app the developer never added.
  const { getMode } = await import("@/lib/env");
  expect(await getMode()).toBe("offline");
});
