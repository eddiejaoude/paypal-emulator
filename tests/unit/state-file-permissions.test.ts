/**
 * Issue #171. `.paypal-emulator/state.json` holds credential-profile secrets in plain
 * text, and `writeState()` used to create it with the umask default — observed
 * `-rw-r--r--`, i.e. readable by every account on the machine. It is now
 * created 0600, like the emulator's signing key.
 *
 * Three properties are worth a test. The mode of a freshly written file,
 * because a `writeFileSync` losing its options argument is an easy and
 * invisible regression. The mode of a file that already existed at 0644,
 * because every install that predates this change has one: the first write
 * has to narrow it, or the fix would only ever reach new checkouts.
 *
 * And a leftover `state.json.tmp`, which is where the guarantee used to leak.
 * `writeState` wrote to that FIXED path with `{ mode: 0o600 }`, renamed, then
 * chmod'd the result. POSIX honours `mode` only when `open(2)` CREATES the
 * file, so a leftover tmp from a crash between write and rename — sitting at
 * 0644 — was reused: it received every profile secret at 0644, was renamed
 * into place at 0644, and was narrowed only afterwards. The old test asserted
 * just the FINAL mode, so it passed while that window existed. The tmp name
 * is unique per write now, opened with `wx`, and chmod'd before the rename,
 * so a leftover is never reused at all — which is what the third case below
 * asserts, because "was not reused" is observable and "was 0600 half a
 * millisecond ago" is not.
 *
 * POSIX modes only — skipped on Windows, where `mode` is not honoured and
 * neither it nor `chmod` sets an ACL. SECURITY.md and the README say so.
 */
import {
  chmodSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";

// MUST precede the store's first READ of the data dir, which is why the
// imports below are deferred into each test. Belt and braces since #285:
// lib/state-store resolves the dir per use (see tests/support/temp-data-dir).
const dir = tempDataDir("state-perms", {
  environment: "sandbox",
  credentials: true,
});
const STATE_FILE = join(dir, "state.json");

/** The permission bits, ignoring the file-type bits stat also carries. */
function permissions(): number {
  return statSync(STATE_FILE).mode & 0o777;
}

const posixOnly = process.platform === "win32" ? describe.skip : describe;

posixOnly("state.json permissions", () => {
  it("creates the file 0600 on first write", async () => {
    const { setConfig, getConfig } = await import("@/lib/state-store");

    await setConfig("sync_days", "14");

    expect(permissions()).toBe(0o600);
    // Narrowing the mode must not have cost the store its actual job.
    expect(await getConfig("sync_days", "7")).toBe("14");
  });

  it("narrows a pre-existing 0644 file on the next write", async () => {
    const { setConfig, getConfig } = await import("@/lib/state-store");

    // What an install predating this change looks like on disk.
    chmodSync(STATE_FILE, 0o644);
    expect(permissions()).toBe(0o644);

    await setConfig("sync_days", "30");

    expect(permissions()).toBe(0o600);
    expect(await getConfig("sync_days", "7")).toBe("30");
  });

  it("never reuses a leftover 0644 .tmp, so no secret is written into it", async () => {
    const { setConfig } = await import("@/lib/state-store");
    const LEFTOVER = `${STATE_FILE}.tmp`;
    const SECRET = "secret-that-must-not-land-in-a-0644-file";

    // What a crash between write and rename leaves behind. `mode` in
    // writeFileSync applies at CREATION only, so the old fixed-name write
    // opened this very file and inherited its 0644.
    writeFileSync(LEFTOVER, "{}\n", { mode: 0o644 });
    expect(statSync(LEFTOVER).mode & 0o777).toBe(0o644);

    await setConfig("sync_days", SECRET);

    // The real state file is 0600, as before.
    expect(permissions()).toBe(0o600);

    // The leftover was not touched: same bytes, same mode, still there. That
    // is the assertion the old one was missing — it checked only the final
    // mode of state.json, which the trailing chmod made right whether or not
    // the secrets had just been written world-readable and renamed.
    expect(readFileSync(LEFTOVER, "utf8")).toBe("{}\n");
    expect(statSync(LEFTOVER).mode & 0o777).toBe(0o644);
    expect(readFileSync(LEFTOVER, "utf8")).not.toContain(SECRET);

    // And the write's own tmp is gone — renamed into place, not left for the
    // next process to inherit. Only the leftover this test planted remains.
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([
      "state.json.tmp",
    ]);
  });

  it("keeps a stored profile secret behind those permissions", async () => {
    const { addCredentialProfile } = await import("@/lib/credential-profiles");

    const added = await addCredentialProfile({
      label: "Second app",
      clientId: "AC-SECOND-APP",
      secret: "secret-that-must-not-be-world-readable",
    });
    expect(added).toEqual({ id: expect.any(String) });

    // The secret really is on disk in plain text — that is precisely why the
    // mode matters, and why SECURITY.md no longer claims otherwise.
    expect(readFileSync(STATE_FILE, "utf8")).toContain(
      "secret-that-must-not-be-world-readable",
    );
    expect(permissions()).toBe(0o600);
  });
});
