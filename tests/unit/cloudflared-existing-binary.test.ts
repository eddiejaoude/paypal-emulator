/**
 * The "binary already on disk" gate in `scripts/postinstall.cjs`.
 *
 * This is the hole the digest pinning was supposed to close: the `cloudflared`
 * npm package's own install script downloads the latest release with no
 * checksum, npm runs it before the root `postinstall`, and the old
 * `existsSync(bin)` check then declared the binary "already present" — so
 * unverified bytes became the binary Studio spawns a public tunnel with.
 *
 * The gate must therefore be a version check, not an existence check: present
 * and pinned is kept, present and anything else is deleted from disk, and an
 * absent binary produces the opt-in hint rather than a silent download.
 */
import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const {
  PINNED_VERSION,
  VerificationError,
  auditExistingBinary,
  optInHint,
  parseBinaryVersion,
  readBinaryVersion,
} = require("../../scripts/postinstall.cjs");

/** A stand-in for node_modules/cloudflared/bin/cloudflared. */
function planted(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "cloudflared-audit-"));
  const binPath = path.join(dir, "cloudflared");
  writeFileSync(binPath, "not really cloudflared");
  return binPath;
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

describe("cloudflared --version parsing", () => {
  it("reads the version out of what the real binary prints", () => {
    expect(
      parseBinaryVersion(
        "cloudflared version 2026.8.2 (built 2026-08-19-08:57 UTC)\n",
      ),
    ).toBe("2026.8.2");
  });

  it("treats output it does not recognise as no version at all", () => {
    expect(parseBinaryVersion("")).toBeNull();
    expect(parseBinaryVersion("bash: cloudflared: cannot execute")).toBeNull();
    expect(parseBinaryVersion(undefined)).toBeNull();
  });

  it("reports null instead of throwing when the file cannot be run", () => {
    // A truncated or wrong-architecture download is as untrustworthy as a
    // wrong version, so it must reach the caller as a value, not an exception.
    const binPath = planted();
    chmodSync(binPath, 0o755);
    expect(readBinaryVersion(binPath)).toBeNull();
  });
});

describe("auditing a cloudflared that is already installed", () => {
  it("keeps a binary that reports the pinned version", () => {
    const binPath = planted();
    const { lines, log, warn } = sinks();

    expect(
      auditExistingBinary(PINNED_VERSION, {
        binPath,
        readVersion: () => PINNED_VERSION,
        log,
        warn,
      }),
    ).toBe("kept");
    expect(existsSync(binPath)).toBe(true);
    expect(lines.join("\n")).toContain(PINNED_VERSION);
  });

  it("deletes a binary that reports any other version, naming both", () => {
    const binPath = planted();
    const { lines, log, warn } = sinks();

    // 2026.8.3 is what upstream's unverified `bin install` actually fetched.
    expect(
      auditExistingBinary(PINNED_VERSION, {
        binPath,
        readVersion: () => "2026.8.3",
        log,
        warn,
      }),
    ).toBe("removed");
    expect(existsSync(binPath)).toBe(false);

    const output = lines.join("\n");
    expect(output).toContain("2026.8.3");
    expect(output).toContain(PINNED_VERSION);
    expect(output).toMatch(/untrusted/);
  });

  it("deletes a binary whose version cannot be read", () => {
    const binPath = planted();
    const { lines, log, warn } = sinks();

    expect(
      auditExistingBinary(PINNED_VERSION, {
        binPath,
        readVersion: () => null,
        log,
        warn,
      }),
    ).toBe("removed");
    expect(existsSync(binPath)).toBe(false);
    expect(lines.join("\n")).toMatch(/no recognisable version/);
  });

  it("checks against CLOUDFLARED_VERSION when one was installed", () => {
    // The override pins a different tag with its own digest; a binary matching
    // that tag was verified by this script and stays.
    const binPath = planted();
    const { log, warn } = sinks();

    expect(
      auditExistingBinary("2099.1.1", {
        binPath,
        readVersion: () => "2099.1.1",
        log,
        warn,
      }),
    ).toBe("kept");
    expect(existsSync(binPath)).toBe(true);
  });

  it("fails loudly when an untrusted binary cannot be removed", () => {
    // Silently continuing would re-bless it on the next run, so a failed
    // delete has to stop the command. A directory stands in for any path
    // unlink refuses (a locked or root-owned file on the developer's box).
    const binPath = mkdtempSync(path.join(tmpdir(), "cloudflared-audit-"));
    const { log, warn } = sinks();

    expect(() =>
      auditExistingBinary(PINNED_VERSION, {
        binPath,
        readVersion: () => "2026.8.3",
        log,
        warn,
      }),
    ).toThrowError(VerificationError);
    expect(existsSync(binPath)).toBe(true);
  });

  it("reports an absent binary instead of installing anything", () => {
    const binPath = path.join(
      mkdtempSync(path.join(tmpdir(), "cloudflared-audit-")),
      "cloudflared",
    );
    const { lines, log, warn } = sinks();

    expect(
      auditExistingBinary(PINNED_VERSION, {
        binPath,
        readVersion: () => {
          throw new Error("must not probe a binary that is not there");
        },
        log,
        warn,
      }),
    ).toBe("absent");
    expect(lines).toEqual([]);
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
