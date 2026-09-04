/**
 * Issue #171. `.studio/state.json` holds credential-profile secrets in plain
 * text, and `writeState()` used to create it with the umask default — observed
 * `-rw-r--r--`, i.e. readable by every account on the machine. It is now
 * created 0600, like the emulator's signing key.
 *
 * Two properties are worth a test. The mode of a freshly written file, because
 * a `writeFileSync` losing its options argument is an easy and invisible
 * regression. And the mode of a file that already existed at 0644, because
 * every install that predates this change has one: the first write has to
 * narrow it, or the fix would only ever reach new checkouts.
 *
 * POSIX modes only — skipped on Windows, where `mode` is not honoured.
 */
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";

// MUST precede the import of the module under test: lib/state-store resolves
// its file path at module load (see tests/support/temp-data-dir), which is why
// the imports below are deferred into each test.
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

  it("does not inherit the mode of a leftover .tmp file", async () => {
    const { setConfig } = await import("@/lib/state-store");

    // A crash between write and rename leaves this behind; `mode` in
    // writeFileSync applies at creation only, so the next write reuses it.
    writeFileSync(`${STATE_FILE}.tmp`, "{}\n", { mode: 0o644 });

    await setConfig("sync_days", "21");

    expect(permissions()).toBe(0o600);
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
