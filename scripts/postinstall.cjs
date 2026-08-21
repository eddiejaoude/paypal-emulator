/**
 * Postinstall / cloudflared installer.
 *
 * The tunnel feature needs the cloudflared binary, which is downloaded from
 * Cloudflare's GitHub releases by the `cloudflared` npm package. That package
 * performs NO checksum/signature verification, so Studio does not download
 * it silently: by default this script only prints how to opt in.
 *
 *   npm run tunnel:install         — download the pinned cloudflared binary
 *   CLOUDFLARED_AUTO_INSTALL=1 npm install
 *                                  — opt in to downloading during install
 *                                    (e.g. for CI images)
 *
 * The version is pinned so every install gets the same release instead of
 * whatever is "latest" that day. Override with CLOUDFLARED_VERSION=<tag>.
 * Everything except the tunnel (offline emulator, dashboard, sandbox) works
 * without the binary.
 */

"use strict";

const { existsSync } = require("node:fs");
const { install, bin } = require("cloudflared");

const CLOUDFLARED_VERSION = process.env.CLOUDFLARED_VERSION || "2026.8.2";

const explicitInstall = process.argv.includes("--install");
const autoInstall = process.env.CLOUDFLARED_AUTO_INSTALL === "1";

async function main() {
  if (existsSync(bin)) {
    console.log(`  ✓ cloudflared binary already present`);
    return;
  }

  if (!explicitInstall && !autoInstall) {
    console.log(
      `  ℹ cloudflared not downloaded (only the optional tunnel feature needs it).`,
    );
    console.log(
      `  ℹ Opt in with: npm run tunnel:install  (fetches cloudflared ${CLOUDFLARED_VERSION}`,
    );
    console.log(
      `  ℹ from Cloudflare's GitHub releases — the upstream package does no checksum verification).`,
    );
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
      `  ⚠ Retry later with: npm run tunnel:install (e.g. off VPN/proxy)`,
    );
    // An explicit install should fail loudly; the postinstall path stays soft.
    if (explicitInstall) process.exitCode = 1;
  }
}

main();
