/**
 * Postinstall — download the cloudflared binary.
 *
 * Runs automatically after `npm install`. Uses the cloudflared package's
 * programmatic API so we get real error messages instead of silent failures.
 *
 * A failed download must NOT fail the install: the tunnel is an optional
 * feature, and everything else (offline emulator, dashboard, sandbox) works
 * without it. Studio surfaces the missing binary with a retry hint when the
 * tunnel is actually started.
 */

"use strict";

const { existsSync } = require("node:fs");
const { install, bin } = require("cloudflared");

// Pinned so every install gets the same audited binary instead of whatever
// GitHub release is "latest" that day (the cloudflared package does no
// checksum verification, so an unpinned download is a supply-chain risk).
// Override with CLOUDFLARED_VERSION=<release-tag> (or "latest") if needed.
const CLOUDFLARED_VERSION = process.env.CLOUDFLARED_VERSION || "2026.8.2";

async function main() {
  if (existsSync(bin)) {
    console.log(`  ✓ cloudflared binary already present`);
    return;
  }

  console.log(`  → Downloading cloudflared ${CLOUDFLARED_VERSION} to ${bin}`);

  try {
    await install(bin, CLOUDFLARED_VERSION);
    console.log(`  ✓ cloudflared installed successfully`);
  } catch (err) {
    console.warn(`  ⚠ cloudflared download failed: ${err.message}`);
    console.warn(
      `  ⚠ Studio still works — only the tunnel feature needs this binary.`,
    );
    console.warn(
      `  ⚠ Retry later with: node scripts/postinstall.cjs (e.g. off VPN/proxy)`,
    );
  }
}

main();
