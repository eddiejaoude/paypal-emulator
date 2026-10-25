/**
 * `revealCredentialProfile` — the one path that hands a stored PayPal
 * credential back to a browser.
 *
 * Settings' "Show credentials" exists because PayPal Emulator holds the pair a
 * developer pasted in and shows the mask everywhere else, so the value they
 * need for their own `.env` was the one thing they had to go back to PayPal's
 * dashboard for. That makes this action the exception to the rule the rest of
 * `lib/credential-profiles` enforces, and the three things below are what keep
 * it an exception rather than a hole:
 *
 *   • it answers with exactly the pair that was stored, for the id asked for;
 *   • an id nothing stores is refused, rather than answered with an empty pair
 *     the UI would put on the clipboard and call a credential;
 *   • a request that is not addressed to loopback never reaches the state file
 *     at all, because a Server Action is a public endpoint and PayPal Emulator's tunnel
 *     covers the whole app.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";

tempDataDir("reveal-credential-profile", {
  environment: null,
  credentials: false,
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The gate reads the request, so the host it sees is this test's variable —
// the refusal below is the same action called from somewhere it must not be.
const incoming = vi.hoisted(() => ({ host: "127.0.0.1:2999" }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: incoming.host }),
}));

// Deferred so tempDataDir() above sets PAYPAL_EMULATOR_DATA_DIR before lib/state-store
// first reads it, as every store-backed spec here does.
const { ACTIVE_PROFILE_KEY, CREDENTIAL_PROFILES_KEY, setConfig } =
  await import("@/lib/state-store");
const { addCredentialProfile } = await import("@/lib/credential-profiles");
const { revealCredentialProfile } = await import("@/app/actions/credentials");

const CLIENT_ID = "AeXampleClientId0000000000000000000000007890";
const SECRET = "EPrivateSecret000000000000000000000000001234";

async function storedProfileId(): Promise<string> {
  const added = await addCredentialProfile({
    label: "Marketplace",
    clientId: CLIENT_ID,
    secret: SECRET,
  });
  if ("error" in added) throw new Error(added.error);
  return added.id;
}

beforeEach(async () => {
  incoming.host = "127.0.0.1:2999";
  await setConfig(CREDENTIAL_PROFILES_KEY, "[]");
  await setConfig(ACTIVE_PROFILE_KEY, "");
});

describe("revealCredentialProfile", () => {
  it("answers with the pair that was stored", async () => {
    const id = await storedProfileId();

    expect(await revealCredentialProfile(id)).toEqual({
      success: true,
      clientId: CLIENT_ID,
      secret: SECRET,
    });
  });

  it("refuses an id nothing stores, naming it", async () => {
    // The shape matters as much as the message: the caller renders copy chips
    // from `clientId` / `secret`, so a failure must carry neither.
    await storedProfileId();

    expect(await revealCredentialProfile("deleted-in-another-tab")).toEqual({
      success: false,
      error: 'No credential profile named "deleted-in-another-tab".',
    });
  });

  it("refuses a request that is not addressed to loopback", async () => {
    const id = await storedProfileId();
    incoming.host = "paypal-emulator.example.trycloudflare.com";

    await expect(revealCredentialProfile(id)).rejects.toThrow(
      /only accepts requests addressed to localhost/,
    );
  });
});
