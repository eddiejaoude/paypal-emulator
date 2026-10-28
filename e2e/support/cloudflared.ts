/**
 * Where the e2e suite tells cloudflared its binary is (#185).
 *
 * `startTunnel`'s honest, reachable behaviour in a test suite is its REFUSAL:
 * a suite must not open a public Quick Tunnel to the developer's machine. That
 * refusal is decided by `existsSync(bin)` in lib/tunnel.ts, where `bin` is the
 * upstream package's `process.env.CLOUDFLARED_BIN || <package>/bin/cloudflared`
 * (node_modules/cloudflared/lib/constants.js). Left to chance, the branch under
 * test is therefore whatever the machine happens to have on disk — and the
 * three specs that cover it used to `test.skip()` themselves into silence on
 * any checkout that had run `npm run tunnel:install`.
 *
 * So every PayPal Emulator server the suite launches is pointed HERE instead
 * (playwright.config.ts). The path is absolute and outside the repo, so it is
 * the same verdict on every machine, before and after `npm run tunnel:install`,
 * and no spec needs to ask what is installed. The specs assert it is missing
 * rather than skipping on it: if a machine ever did have this path, the suite
 * says so loudly instead of quietly spawning a real tunnel.
 */
export const MISSING_CLOUDFLARED_BIN =
  "/nonexistent/paypal-emulator-e2e/cloudflared";
