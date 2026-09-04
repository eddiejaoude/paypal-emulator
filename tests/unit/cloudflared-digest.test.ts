/**
 * Tests for the cloudflared download verification (`scripts/postinstall.cjs`).
 *
 * The binary this script places on disk is later spawned with a tunnel
 * pointed at the developer's machine, and the upstream `cloudflared` package
 * does no checksum verification at all. So the only behaviour that matters
 * here is refusal: a digest that does not match, a release the file has no
 * digest for, or a malformed override must all fail loudly rather than install
 * something.
 */
import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  ASSETS,
  DIGESTS,
  PINNED_VERSION,
  VerificationError,
  assetName,
  expectedDigest,
  sha256,
  verifyDigest,
} = require("../../scripts/postinstall.cjs");

describe("cloudflared asset selection", () => {
  it("maps every platform/arch the cloudflared package supports", () => {
    expect(assetName("linux", "x64")).toBe("cloudflared-linux-amd64");
    expect(assetName("linux", "arm64")).toBe("cloudflared-linux-arm64");
    expect(assetName("darwin", "arm64")).toBe("cloudflared-darwin-arm64.tgz");
    expect(assetName("win32", "x64")).toBe("cloudflared-windows-amd64.exe");
  });

  it("refuses a platform cloudflared publishes nothing for", () => {
    expect(() => assetName("freebsd", "x64")).toThrow(/freebsd\/x64/);
  });

  it("pins a digest for every asset it can select", () => {
    const assets = Object.values(ASSETS).flatMap((byArch) =>
      Object.values(byArch as Record<string, string>),
    );
    expect(assets.length).toBeGreaterThan(0);
    for (const asset of assets)
      expect(DIGESTS[asset]).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("cloudflared digest resolution", () => {
  it("returns the pinned digest for the pinned release", () => {
    expect(expectedDigest("cloudflared-linux-amd64", PINNED_VERSION)).toBe(
      DIGESTS["cloudflared-linux-amd64"],
    );
  });

  it("refuses a version it has no digest for, and says how to supply one", () => {
    expect(() =>
      expectedDigest("cloudflared-linux-amd64", "2099.1.1"),
    ).toThrowError(VerificationError);
    expect(() => expectedDigest("cloudflared-linux-amd64", "2099.1.1")).toThrow(
      /CLOUDFLARED_SHA256/,
    );
  });

  it("accepts an explicit override for an unpinned version", () => {
    const hex = "a".repeat(64);
    expect(
      expectedDigest("cloudflared-linux-amd64", "2099.1.1", hex.toUpperCase()),
    ).toBe(hex);
  });

  it("refuses an override that is not a sha256", () => {
    expect(() =>
      expectedDigest("cloudflared-linux-amd64", PINNED_VERSION, "deadbeef"),
    ).toThrowError(VerificationError);
  });
});

describe("cloudflared digest verification", () => {
  const payload = Buffer.from("not really cloudflared");

  it("passes when the bytes hash to the pinned digest", () => {
    expect(verifyDigest(payload, sha256(payload), { asset: "x" })).toBe(
      sha256(payload),
    );
  });

  it("fails loudly on a mismatch, naming both digests and the url", () => {
    const expected = "b".repeat(64);
    let error: Error | undefined;
    try {
      verifyDigest(payload, expected, {
        asset: "cloudflared-linux-amd64",
        url: "https://example.invalid/cloudflared-linux-amd64",
      });
    } catch (err) {
      error = err as Error;
    }
    expect(error).toBeInstanceOf(VerificationError);
    expect(error?.message).toContain(expected);
    expect(error?.message).toContain(sha256(payload));
    expect(error?.message).toContain(
      "https://example.invalid/cloudflared-linux-amd64",
    );
    expect(error?.message).toMatch(/Nothing was written to disk/);
  });
});
