/**
 * Postinstall — download the cloudflared binary.
 *
 * Runs automatically after `npm install`. Uses the cloudflared package's
 * programmatic API so we get real error messages instead of silent failures.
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
    // Fail loudly — a missing binary means the tunnel feature is broken
    console.error(`  ✗ cloudflared install failed: ${err.message}`);
    process.exit(1);
  }
}

main();
