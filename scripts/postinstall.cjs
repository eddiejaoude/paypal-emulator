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

async function main() {
  if (existsSync(bin)) {
    console.log(`  ✓ cloudflared binary already present`);
    return;
  }

  console.log(`  → Downloading cloudflared binary to ${bin}`);

  try {
    await install(bin);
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
