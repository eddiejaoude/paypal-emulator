/**
 * The e2e suite's PayPal Emulator: the real one, from this repository's
 * production build, started through the test helper's `start()` (#1201)
 * with a fresh data directory of its own, and stopped when Playwright stops
 * its web servers.
 *
 *   node tests/support/paypal-emulator.mjs <port> <forward url>
 *
 * playwright.config.ts runs it as a web server, after building the root.
 * `<forward url>` is the storefront's webhook route, so the capture's
 * PAYMENT.CAPTURE.COMPLETED reaches the handler under test.
 */
import { start } from "@paypal-emulator/test";

const [port, forwardUrl] = process.argv.slice(2);
const paypalEmulator = await start({ port: Number(port), forwardUrl });
console.log(
  `PayPal Emulator is ready at ${paypalEmulator.baseUrl}, data directory ${paypalEmulator.dataDir}.`,
);

// Playwright stops a web server with SIGTERM (gracefulShutdown in
// playwright.config.ts), and Ctrl+C sends SIGINT. Either way the server and
// its data directory go before this process does.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    void paypalEmulator.stop().then(() => process.exit(0));
  });
}
