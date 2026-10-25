/**
 * The "binary already on disk" gate in `scripts/postinstall.cjs`.
 *
 * This is the hole the digest pinning was supposed to close: the `cloudflared`
 * npm package's own install script downloads the latest release with no
 * checksum, npm runs it before the root `postinstall`, and the old
 * `existsSync(bin)` check then declared the binary "already present" — so
 * unverified bytes became the binary PayPal Emulator spawns a public tunnel with.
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

/** Collects what the audit prints, kept apart per channel. */
function sinks() {
  const log: string[] = [];
  const warn: string[] = [];
  return {
    printed: { log, warn },
    log: (line: string) => log.push(line),
    warn: (line: string) => warn.push(line),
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

  it("distrusts a binary with no marker as the routine case", () => {
    // Exactly what upstream's unverified `bin install` leaves behind.
    const { trusted, routine, reason } = trustReason(planted(), PINNED_VERSION);
    expect(trusted).toBe(false);
    expect(routine).toBe(true);
    expect(reason).toMatch(/never verified/);
  });

  it("distrusts a marker that is not readable JSON, and not as routine", () => {
    const binPath = planted();
    writeFileSync(markerPathFor(binPath), "{ truncated");
    expect(trustReason(binPath, PINNED_VERSION)).toMatchObject({
      trusted: false,
      routine: false,
    });
  });

  it("distrusts bytes that changed after verification", () => {
    const binPath = planted(verifiedMarker());
    writeFileSync(binPath, `${BYTES}!`);

    const { trusted, routine, reason } = trustReason(binPath, PINNED_VERSION);
    expect(trusted).toBe(false);
    expect(routine).toBe(false);
    expect(reason).toMatch(/bytes changed after verification/);
    expect(reason).toContain(sha256(Buffer.from(`${BYTES}!`)));
  });

  it("distrusts a marker for a different release", () => {
    const binPath = planted(verifiedMarker("2026.8.3"));
    const { trusted, routine, reason } = trustReason(binPath, PINNED_VERSION);
    expect(trusted).toBe(false);
    expect(routine).toBe(false);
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
  it("keeps a verified binary and its marker, on the log channel", () => {
    const binPath = planted(verifiedMarker());
    const { printed, log, warn } = sinks();

    expect(auditExistingBinary(PINNED_VERSION, { binPath, log, warn })).toBe(
      "kept",
    );
    expect(existsSync(binPath)).toBe(true);
    expect(existsSync(markerPathFor(binPath))).toBe(true);
    expect(printed.log).toHaveLength(1);
    expect(printed.log[0]).toContain(PINNED_VERSION);
    expect(printed.warn).toEqual([]);
  });

  // Every untrusted reason deletes the binary and its marker; only the channel
  // differs. No marker is what every fresh install leaves behind, so it is one
  // log line and never stderr. The rest mean a verified install was changed.
  const untrusted: {
    reason: string;
    plant: () => string;
    channel: "log" | "warn";
  }[] = [
    {
      reason: "no marker (upstream's download, every fresh install)",
      plant: () => planted(),
      channel: "log",
    },
    {
      reason: "a marker for another release",
      plant: () => planted(verifiedMarker("2026.8.3")),
      channel: "warn",
    },
    {
      reason: "bytes changed after verification",
      plant: () => {
        const binPath = planted(verifiedMarker());
        writeFileSync(binPath, "swapped after verification");
        return binPath;
      },
      channel: "warn",
    },
    {
      reason: "a marker that is not readable JSON",
      plant: () => {
        const binPath = planted();
        writeFileSync(markerPathFor(binPath), "{ truncated");
        return binPath;
      },
      channel: "warn",
    },
  ];

  it.each(untrusted)(
    "deletes the binary and marker for $reason, reporting on $channel only",
    ({ plant, channel }) => {
      // A hostile release only needs `--version` to be an entry point, so the
      // audit must reach its verdict from the marker alone. `planted()` writes
      // a file that is not executable at all: an audit that spawned it would
      // fail.
      const binPath = plant();
      const { printed, log, warn } = sinks();

      expect(auditExistingBinary(PINNED_VERSION, { binPath, log, warn })).toBe(
        "removed",
      );
      expect(existsSync(binPath)).toBe(false);
      // A stale marker left behind would vouch for the next file to land there.
      expect(existsSync(markerPathFor(binPath))).toBe(false);
      const silent = channel === "log" ? "warn" : "log";
      expect(printed[channel].length).toBeGreaterThan(0);
      expect(printed[silent]).toEqual([]);
    },
  );

  it("prints the routine removal as exactly one line", () => {
    const { printed, log, warn } = sinks();
    auditExistingBinary(PINNED_VERSION, { binPath: planted(), log, warn });
    expect(printed.log).toHaveLength(1);
  });

  it.each([
    { reason: "no marker", marker: undefined },
    { reason: "a marker for another release", marker: "2026.8.3" },
  ])(
    "fails loudly when an untrusted binary with $reason cannot be removed",
    ({ marker }) => {
      // Silently continuing would re-bless it on the next run, so a failed
      // delete has to stop the command. A directory stands in for any path
      // unlink refuses (a locked or root-owned file on the developer's box).
      const binPath = mkdtempSync(path.join(tmpdir(), "cloudflared-audit-"));
      if (marker) {
        writeFileSync(
          markerPathFor(binPath),
          JSON.stringify(verifiedMarker(marker)),
        );
      }
      const { printed, log, warn } = sinks();
      const audit = () =>
        auditExistingBinary(PINNED_VERSION, { binPath, log, warn });

      expect(audit).toThrowError(VerificationError);
      expect(audit).toThrowError(
        "Delete that file, then run npm run tunnel:install.",
      );
      expect(existsSync(binPath)).toBe(true);
      // Nothing claims the removal happened when it did not.
      expect(printed.log).toEqual([]);
    },
  );

  it("reports an absent binary instead of installing anything", () => {
    const binPath = path.join(
      mkdtempSync(path.join(tmpdir(), "cloudflared-audit-")),
      "cloudflared",
    );
    const { printed, log, warn } = sinks();

    expect(auditExistingBinary(PINNED_VERSION, { binPath, log, warn })).toBe(
      "absent",
    );
    expect(printed).toEqual({ log: [], warn: [] });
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
