/**
 * Postinstall / cloudflared installer.
 *
 * The tunnel feature needs the cloudflared binary, which Cloudflare publishes
 * on GitHub releases. The `cloudflared` npm package will download it, but
 * performs NO checksum or signature verification — so Studio does the download
 * itself, against a SHA-256 pinned per platform asset, and never writes
 * unverified bytes to disk. By default nothing is downloaded at all: this
 * script only prints how to opt in.
 *
 *   npm run tunnel:install         — download the pinned cloudflared binary
 *   CLOUDFLARED_AUTO_INSTALL=1 npm install
 *                                  — opt in to downloading during install
 *                                    (e.g. for CI images)
 *
 * Which is why a binary that merely exists is not trusted. The dependency
 * ships its own lifecycle script (`node lib/cloudflared.js bin install`) that
 * fetches the NEWEST release with no verification at all, and it wins the
 * race by construction: npm builds dependencies first and runs the root
 * package's `postinstall` last, so `existsSync(bin)` is already true when this
 * file starts. That ordering is also the fix — being last means this script
 * gets the final say on what stays in node_modules/cloudflared/bin. Anything
 * that does not report PINNED_VERSION is deleted, and only the opt-in paths
 * above put a verified binary back. (Both npm 10 and npm 11 run upstream's
 * script — npm 11 warns about uncovered install scripts and then runs it
 * anyway — so this cannot be left to npm config. A targeted
 * `npm rebuild cloudflared` does skip root scripts and can re-plant an
 * unverified binary; the next install, or `npm run tunnel:install`, removes
 * it again.)
 *
 * The version is pinned so every install gets the same release instead of
 * whatever is "latest" that day. Override with CLOUDFLARED_VERSION=<tag> — but
 * a different tag has different digests, so pair it with
 * CLOUDFLARED_SHA256=<hex> (the digest of the asset for YOUR platform) or the
 * install refuses to run. That tag is also what an existing binary is checked
 * against, so keep the variable exported: a plain `npm install` afterwards
 * compares against the pin again and removes the off-pin binary. Everything
 * except the tunnel (offline emulator, dashboard, sandbox) works without the
 * binary.
 *
 * Digests below are the `assets[].digest` values GitHub publishes for the
 * release (the release itself ships no checksums file):
 *   https://api.github.com/repos/cloudflare/cloudflared/releases/tags/2026.8.2
 * Bumping PINNED_VERSION means refreshing every row from that URL for the new
 * tag; `node -e "…"` one-liners are in the PR for #27.
 */

"use strict";

const {
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} = require("node:fs");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { bin } = require("cloudflared");

/** The release this file carries digests for. */
const PINNED_VERSION = "2026.8.2";

/** Where the digests came from, quoted in every failure message. */
const CHECKSUM_SOURCE = `https://api.github.com/repos/cloudflare/cloudflared/releases/tags/${PINNED_VERSION}`;

const RELEASE_BASE =
  "https://github.com/cloudflare/cloudflared/releases/download";

/**
 * Asset name per platform/arch — the same mapping the `cloudflared` package
 * uses (node_modules/cloudflared/lib/install.js), so the bytes we verify are
 * exactly the bytes it would have fetched. macOS ships a tarball; Linux and
 * Windows ship the executable itself.
 */
const ASSETS = {
  linux: {
    arm64: "cloudflared-linux-arm64",
    arm: "cloudflared-linux-arm",
    x64: "cloudflared-linux-amd64",
    ia32: "cloudflared-linux-386",
  },
  darwin: {
    arm64: "cloudflared-darwin-arm64.tgz",
    x64: "cloudflared-darwin-amd64.tgz",
  },
  win32: {
    x64: "cloudflared-windows-amd64.exe",
    ia32: "cloudflared-windows-386.exe",
  },
};

/** SHA-256 of each asset of PINNED_VERSION. Source: CHECKSUM_SOURCE. */
const DIGESTS = {
  "cloudflared-linux-amd64":
    "fcfb02b575a52ca1af2e3267af4e1517bcdeb30ac48c834c69abaed3c0576ad2",
  "cloudflared-linux-arm64":
    "7747d94570fb390cf47dcb4f9555c193c6355cda9793f0d878d9049e5d6a7790",
  "cloudflared-linux-arm":
    "19809425f60a6261241dfa66a42b4115bab07c295396a3c4d5d7c247fc4e1412",
  "cloudflared-linux-386":
    "39845d980a4b74b9c84530a28d8fea1fe6c476de26460275602162b349f1cbef",
  "cloudflared-darwin-arm64.tgz":
    "9042c2c5d8b2de78e60f313d5fb31b6c5c1cebde787a3caf1f2c9588084ac442",
  "cloudflared-darwin-amd64.tgz":
    "f1727723c586500e2092368ae21871b3df7ddfd2cb097f22d81bee4a9c458bb4",
  "cloudflared-windows-amd64.exe":
    "c29eee2b121f5436a642eed69fd9767da7e7b8c510fa50aaa130337f931357b5",
  "cloudflared-windows-386.exe":
    "6acb072357618fa16c53c43e05438ed728aacd47119f1c6c3aa1a668c3299b43",
};

/**
 * A digest that did not match, or a version we have no digest for. Never soft:
 * a mismatch is the one failure mode this whole file exists to catch.
 */
class VerificationError extends Error {
  constructor(message) {
    super(message);
    this.name = "VerificationError";
  }
}

/** Release asset for a platform/arch pair, or throw naming both. */
function assetName(platform = process.platform, arch = process.arch) {
  const asset = ASSETS[platform]?.[arch];
  if (!asset) {
    throw new Error(
      `cloudflared publishes no asset for ${platform}/${arch} — the tunnel feature is unavailable on this platform.`,
    );
  }
  return asset;
}

/**
 * The digest `asset` must hash to.
 *
 * @param {string} asset      release asset name
 * @param {string} version    release tag being installed
 * @param {string} [override] CLOUDFLARED_SHA256, for a non-pinned version
 */
function expectedDigest(asset, version, override) {
  if (override) {
    const hex = String(override).trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hex)) {
      throw new VerificationError(
        `CLOUDFLARED_SHA256 must be 64 hex characters (a SHA-256 of ${asset}); got "${override}".`,
      );
    }
    return hex;
  }
  if (version !== PINNED_VERSION) {
    throw new VerificationError(
      `No pinned digest for cloudflared ${version} — scripts/postinstall.cjs pins ${PINNED_VERSION}.\n` +
        `  Set CLOUDFLARED_SHA256 to the sha256 of ${asset} for that release, or drop CLOUDFLARED_VERSION.\n` +
        `  Digests: ${CHECKSUM_SOURCE.replace(PINNED_VERSION, version)} (assets[].digest)`,
    );
  }
  const digest = DIGESTS[asset];
  if (!digest) {
    throw new VerificationError(
      `No pinned digest for ${asset} — add it from ${CHECKSUM_SOURCE} (assets[].digest).`,
    );
  }
  return digest;
}

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

/**
 * Throw unless `buffer` hashes to `expected`. Both digests are printed: a
 * mismatch is either a tampered mirror or a moved tag, and the actual hash is
 * what tells the two apart.
 */
function verifyDigest(buffer, expected, { asset, url } = {}) {
  const actual = sha256(buffer);
  if (actual !== expected) {
    throw new VerificationError(
      `SHA-256 mismatch for ${asset ?? "download"} — refusing to install.\n` +
        `  expected ${expected}\n` +
        `  actual   ${actual}\n` +
        `  from     ${url ?? "(unknown url)"}\n` +
        `  Nothing was written to disk. Verify against ${CHECKSUM_SOURCE} before retrying.`,
    );
  }
  return actual;
}

/** Fetch the asset into memory — unverified bytes never reach the filesystem. */
async function downloadAsset(url) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(`${res.status} ${res.statusText} for ${url}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/** Download, verify, then place the binary at `bin`. */
async function installVerified(version) {
  const asset = assetName();
  const expected = expectedDigest(
    asset,
    version,
    process.env.CLOUDFLARED_SHA256,
  );
  const url = `${RELEASE_BASE}/${version}/${asset}`;

  console.log(`  → Downloading cloudflared ${version} (${asset})`);
  const payload = await downloadAsset(url);
  verifyDigest(payload, expected, { asset, url });
  console.log(`  ✓ SHA-256 verified: ${expected}`);

  mkdirSync(path.dirname(bin), { recursive: true });

  if (asset.endsWith(".tgz")) {
    // macOS ships a tarball containing a single `cloudflared` executable.
    const tarball = `${bin}.tgz`;
    writeFileSync(tarball, payload);
    try {
      execFileSync("tar", ["-xzf", path.basename(tarball)], {
        cwd: path.dirname(bin),
      });
      const extracted = path.join(path.dirname(bin), "cloudflared");
      if (extracted !== bin) renameSync(extracted, bin);
    } finally {
      unlinkSync(tarball);
    }
  } else {
    writeFileSync(bin, payload);
  }

  if (process.platform !== "win32") chmodSync(bin, 0o755);
  return bin;
}

/**
 * `cloudflared version 2026.8.2 (built 2026-08-19-08:57 UTC)` → `2026.8.2`.
 * Anything that is not that shape — a wrapper script, a truncated download,
 * an unrelated executable — yields null, which the caller treats as untrusted.
 */
function parseBinaryVersion(output) {
  const match = /^cloudflared version (\S+)/m.exec(String(output ?? ""));
  return match ? match[1] : null;
}

/**
 * Ask the binary on disk what it is. Every failure mode — not executable,
 * wrong architecture, half-written, quarantined by Gatekeeper, hangs — is
 * reported as null rather than thrown: an unidentifiable binary is exactly as
 * untrustworthy as a wrong one, and the caller handles both the same way.
 */
function readBinaryVersion(binPath = bin) {
  try {
    return parseBinaryVersion(
      execFileSync(binPath, ["--version"], {
        encoding: "utf8",
        timeout: 10_000,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  } catch {
    return null;
  }
}

/** The lines printed when nothing is on disk and nothing was asked for. */
function optInHint(version) {
  return [
    `  ℹ cloudflared not downloaded (only the optional tunnel feature needs it).`,
    `  ℹ Opt in with: npm run tunnel:install  (fetches cloudflared ${version}`,
    `  ℹ from Cloudflare's GitHub releases and verifies its pinned SHA-256).`,
  ];
}

/**
 * Decide the fate of a cloudflared that is already on disk, and act on it.
 *
 * `existsSync(bin)` used to be the whole check, which is how the dependency's
 * unverified `latest` download became the binary Studio spawns: it lands
 * before this script runs, so "already present" meant "never verified".
 * A binary is trusted only if it reports the version whose digest we would
 * have checked; anything else is removed, because nothing on disk
 * distinguishes a deliberate off-pin install from an unverified one.
 *
 * @param   {string} version              the release this run trusts
 * @returns {"absent"|"kept"|"removed"}
 */
function auditExistingBinary(
  version,
  {
    binPath = bin,
    readVersion = readBinaryVersion,
    log = console.log,
    warn = console.warn,
  } = {},
) {
  if (!existsSync(binPath)) return "absent";

  const found = readVersion(binPath);
  if (found === version) {
    log(`  ✓ cloudflared ${version} already present (version verified)`);
    return "kept";
  }

  warn(
    `  ⚠ Removing untrusted cloudflared at ${binPath}: it reports ` +
      `${found ? `version ${found}` : "no recognisable version"}, not the ` +
      `pinned ${version}.`,
  );
  warn(
    `  ⚠ Studio never verified those bytes — the cloudflared npm package's own` +
      ` install script downloads the latest release with no checksum.`,
  );
  try {
    unlinkSync(binPath);
  } catch (err) {
    // Leaving it in place would re-bless it on the next run, so this is fatal
    // rather than a warning: the developer has to clear it by hand.
    throw new VerificationError(
      `Could not remove the untrusted cloudflared at ${binPath}: ${err.message}\n` +
        `  Delete that file, then run npm run tunnel:install.`,
    );
  }
  return "removed";
}

async function main() {
  const version = process.env.CLOUDFLARED_VERSION || PINNED_VERSION;
  const explicitInstall = process.argv.includes("--install");
  const autoInstall = process.env.CLOUDFLARED_AUTO_INSTALL === "1";

  let existing;
  try {
    existing = auditExistingBinary(version);
  } catch (err) {
    console.error(`  ✗ ${err.message.split("\n").join("\n  ✗ ")}`);
    process.exitCode = 1;
    return;
  }
  if (existing === "kept") return;

  if (!explicitInstall && !autoInstall) {
    for (const line of optInHint(version)) console.log(line);
    return;
  }

  try {
    await installVerified(version);
    console.log(`  ✓ cloudflared installed successfully`);
  } catch (err) {
    // A digest mismatch (or a version with no pinned digest) is never soft:
    // the download is untrustworthy, so say so and fail the command.
    if (err instanceof VerificationError) {
      console.error(`  ✗ cloudflared verification failed:`);
      console.error(`  ✗ ${err.message.split("\n").join("\n  ✗ ")}`);
      process.exitCode = 1;
      return;
    }
    // Transport failures stay soft on the install path — a proxy or an offline
    // laptop must not break `npm install` for a feature you may never use.
    console.warn(`  ⚠ cloudflared download failed: ${err.message}`);
    console.warn(
      `  ⚠ Studio still works — only the tunnel feature needs this binary.`,
    );
    console.warn(
      `  ⚠ Retry later with: npm run tunnel:install (e.g. off VPN/proxy)`,
    );
    // An explicit install should fail loudly; the postinstall path stays soft.
    if (explicitInstall) process.exitCode = 1;
  }
}

module.exports = {
  ASSETS,
  CHECKSUM_SOURCE,
  DIGESTS,
  PINNED_VERSION,
  VerificationError,
  assetName,
  auditExistingBinary,
  expectedDigest,
  optInHint,
  parseBinaryVersion,
  readBinaryVersion,
  sha256,
  verifyDigest,
};

if (require.main === module) main();
