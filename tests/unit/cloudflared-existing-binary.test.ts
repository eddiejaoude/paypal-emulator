/**
 * The "binary already on disk" gate in `scripts/postinstall.cjs`.
 *
 * This is the hole the digest pinning was supposed to close: the `cloudflared`
 * npm package's own install script downloads the latest release with no
 * checksum, npm runs it before the root `postinstall`, and the old
 * `existsSync(bin)` check then declared the binary "already present" — so
 * unverified bytes became the binary Studio spawns a public tunnel with.
 *
 * The gate is therefore provenance, not existence and not self-report: only
 * the marker `installVerified` writes after a digest check, re-hashed against
 * the file it describes, keeps a binary alive. Asking the binary its own
 * `--version` would both execute the suspect bytes and trust their answer.
 */
import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const {
  PINNED_VERSION,
  VerificationError,
  auditExistingBinary,
  markerPathFor,
  optInHint,
  sha256,
  trustReason,
} = require("../../scripts/postinstall.cjs");

const BYTES = "not really cloudflared, but the only bytes we vouch for";

/**
 * A stand-in for node_modules/cloudflared/bin/cloudflared, optionally with the
 * marker a verified install would have left beside it.
 */
function planted(marker?: Record<string, unknown>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "cloudflared-audit-"));
  const binPath = path.join(dir, "cloudflared");
  writeFileSync(binPath, BYTES);
  if (marker) writeFileSync(markerPathFor(binPath), JSON.stringify(marker));
  return binPath;
}

/** The marker a successful `installVerified` writes for `BYTES`. */
function verifiedMarker(version = PINNED_VERSION) {
  return {
    version,
    asset: "cloudflared-linux-amd64",
    assetDigest: "a".repeat(64),
    binaryDigest: sha256(Buffer.from(BYTES)),
  };
}

/** Collects everything the audit prints, whichever sink it used. */
function sinks() {
  const lines: string[] = [];
  return {
    lines,
    log: (line: string) => lines.push(line),
    warn: (line: string) => lines.push(line),
  };
}

describe("deciding whether an installed cloudflared is trusted", () => {
  it("trusts a binary whose marker matches its bytes", () => {
    const binPath = planted(verifiedMarker());
    expect(trustReason(binPath, PINNED_VERSION)).toEqual({
      trusted: true,
      reason: `sha256 ${sha256(Buffer.from(BYTES))}`,
    });
  });

  it("distrusts a binary with no marker, naming the reason", () => {
    // Exactly what upstream's unverified `bin install` leaves behind.
    const { trusted, reason } = trustReason(planted(), PINNED_VERSION);
    expect(trusted).toBe(false);
    expect(reason).toMatch(/never verified/);
  });

  it("distrusts a marker that is not readable JSON", () => {
    const binPath = planted();
    writeFileSync(markerPathFor(binPath), "{ truncated");
    expect(trustReason(binPath, PINNED_VERSION).trusted).toBe(false);
  });

  it("distrusts bytes that changed after verification", () => {
    const binPath = planted(verifiedMarker());
    writeFileSync(binPath, `${BYTES}!`);

    const { trusted, reason } = trustReason(binPath, PINNED_VERSION);
    expect(trusted).toBe(false);
    expect(reason).toMatch(/bytes changed after verification/);
    expect(reason).toContain(sha256(Buffer.from(`${BYTES}!`)));
  });

  it("distrusts a marker for a different release", () => {
    const binPath = planted(verifiedMarker("2026.8.3"));
    const { trusted, reason } = trustReason(binPath, PINNED_VERSION);
    expect(trusted).toBe(false);
    expect(reason).toContain("2026.8.3");
    expect(reason).toContain(PINNED_VERSION);
  });

  it("checks against CLOUDFLARED_VERSION when that is what was installed", () => {
    // The override pins another tag with its own digest; the marker records it.
    const binPath = planted(verifiedMarker("2099.1.1"));
    expect(trustReason(binPath, "2099.1.1").trusted).toBe(true);
  });
});

describe("auditing a cloudflared that is already installed", () => {
  it("keeps a verified binary and its marker", () => {
    const binPath = planted(verifiedMarker());
    const { lines, log, warn } = sinks();

    expect(auditExistingBinary(PINNED_VERSION, { binPath, log, warn })).toBe(
      "kept",
    );
    expect(existsSync(binPath)).toBe(true);
    expect(existsSync(markerPathFor(binPath))).toBe(true);
    expect(lines.join("\n")).toContain(PINNED_VERSION);
  });

  it("deletes an unverified binary, without ever running it", () => {
    // A hostile release only needs `--version` to be an entry point, so the
    // audit must reach its verdict from the marker alone. `planted()` writes a
    // file that is not executable at all: an audit that spawned it would fail.
    const binPath = planted();
    const { lines, log, warn } = sinks();

    expect(auditExistingBinary(PINNED_VERSION, { binPath, log, warn })).toBe(
      "removed",
    );
    expect(existsSync(binPath)).toBe(false);
    expect(lines.join("\n")).toMatch(/Removing untrusted cloudflared/);
  });

  it("deletes a binary whose bytes no longer match its marker", () => {
    const binPath = planted(verifiedMarker());
    writeFileSync(binPath, "swapped after verification");
    const { log, warn } = sinks();

    expect(auditExistingBinary(PINNED_VERSION, { binPath, log, warn })).toBe(
      "removed",
    );
    expect(existsSync(binPath)).toBe(false);
  });

  it("deletes a binary verified as another release, and its marker with it", () => {
    // A stale marker left behind would vouch for the next file to land there.
    const binPath = planted(verifiedMarker("2026.8.3"));
    const { lines, log, warn } = sinks();

    expect(auditExistingBinary(PINNED_VERSION, { binPath, log, warn })).toBe(
      "removed",
    );
    expect(existsSync(binPath)).toBe(false);
    expect(existsSync(markerPathFor(binPath))).toBe(false);
    expect(lines.join("\n")).toContain("2026.8.3");
  });

  it("fails loudly when an untrusted binary cannot be removed", () => {
    // Silently continuing would re-bless it on the next run, so a failed
    // delete has to stop the command. A directory stands in for any path
    // unlink refuses (a locked or root-owned file on the developer's box).
    const binPath = mkdtempSync(path.join(tmpdir(), "cloudflared-audit-"));
    const { log, warn } = sinks();

    expect(() =>
      auditExistingBinary(PINNED_VERSION, { binPath, log, warn }),
    ).toThrowError(VerificationError);
    expect(existsSync(binPath)).toBe(true);
  });

  it("reports an absent binary instead of installing anything", () => {
    const binPath = path.join(
      mkdtempSync(path.join(tmpdir(), "cloudflared-audit-")),
      "cloudflared",
    );
    const { lines, log, warn } = sinks();

    expect(auditExistingBinary(PINNED_VERSION, { binPath, log, warn })).toBe(
      "absent",
    );
    expect(lines).toEqual([]);
  });
});

describe("the marker a verified install writes", () => {
  it("lives beside the binary, so removing the binary can remove it", () => {
    expect(markerPathFor("/tmp/bin/cloudflared")).toBe(
      "/tmp/bin/cloudflared.verified.json",
    );
  });

  it("records the digest of the file, not of the downloaded asset", () => {
    // macOS ships a .tgz, so the asset digest cannot verify what was extracted.
    const binPath = planted(verifiedMarker());
    const marker = JSON.parse(readFileSync(markerPathFor(binPath), "utf8"));
    expect(marker.binaryDigest).toBe(sha256(readFileSync(binPath)));
    expect(marker.binaryDigest).not.toBe(marker.assetDigest);
  });
});

describe("the hint printed when no binary is installed", () => {
  it("names the opt-in command, the version and the verification", () => {
    const hint = optInHint(PINNED_VERSION).join("\n");
    expect(hint).toContain("npm run tunnel:install");
    expect(hint).toContain(PINNED_VERSION);
    expect(hint).toMatch(/SHA-256/);
  });
});
