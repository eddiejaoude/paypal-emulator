/**
 * Changing what PayPal Emulator has to authenticate with, from inside a test.
 *
 * Credentials are stored profiles, so "PayPal Emulator has no credentials" is an edit
 * to `state.json` rather than an edit to the environment. Several files need
 * to flip that mid-run — a guard is only proven by watching it fire
 * and then stand down — and each of them was about to grow its own copy of the
 * same three lines.
 *
 * Writes through `setConfig` rather than straight to `state.json`: the store
 * caches parsed state by the file's mtime, and two writes inside the same
 * millisecond would leave the cache holding the older list.
 */

import {
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  TEST_PROFILE_ID,
  TEST_PROFILE_LABEL,
} from "./temp-data-dir";

/** One stored profile, as `credentials: true` seeds it. */
export interface StoredTestProfile {
  id: string;
  label: string;
  clientId: string;
  secret: string;
  createdAt: string;
  appId: string | null;
  lastTestedAt: string | null;
  lastTestOk: boolean;
  notes: string | null;
  accountEmail: string | null;
}

/** A profile ready to be stored, with everything but the id defaulted. */
export function testProfile(
  overrides: Partial<StoredTestProfile> = {},
): StoredTestProfile {
  return {
    id: TEST_PROFILE_ID,
    label: TEST_PROFILE_LABEL,
    clientId: TEST_CLIENT_ID,
    secret: TEST_CLIENT_SECRET,
    createdAt: "2025-01-01T00:00:00.000Z",
    appId: null,
    lastTestedAt: null,
    lastTestOk: false,
    notes: null,
    accountEmail: null,
    ...overrides,
  };
}

// Deferred import, deliberately: a static import here would be hoisted above
// the caller's tempDataDir() call, so this way lib/state-store first reads
// the data dir afterwards. Belt and braces since #285: it resolves the dir
// per use.
const openStore = () => import("@/lib/state-store");

/** Replace the stored profile list wholesale. */
export async function setStoredProfiles(
  profiles: readonly StoredTestProfile[],
): Promise<void> {
  const { CREDENTIAL_PROFILES_KEY, setConfig } = await openStore();
  await setConfig(CREDENTIAL_PROFILES_KEY, JSON.stringify(profiles));
}

/** Leave PayPal Emulator with nothing to authenticate as. */
export async function clearStoredProfiles(): Promise<void> {
  await setStoredProfiles([]);
}

/** Put the single seeded profile back after a test cleared it. */
export async function restoreStoredProfile(): Promise<void> {
  await setStoredProfiles([testProfile()]);
}
