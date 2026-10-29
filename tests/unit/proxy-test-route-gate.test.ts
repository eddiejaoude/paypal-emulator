/**
 * The test-only route gate (proxy.ts).
 *
 * /paypal-emulator-throw and /dashboard/paypal-emulator-throw force a throw so the two error
 * boundaries can be driven (see e2e/error-boundary.spec.ts), and
 * /paypal-emulator-csp-probe renders a stored payload as markup so the CSP can
 * be proven to refuse it (e2e/csp.spec.ts, #870). Off PAYPAL_EMULATOR_E2E
 * they must be indistinguishable from routes that do not exist — otherwise
 * the seam is a way to crash somebody's PayPal Emulator, or to render a
 * stored payload unescaped on it.
 *
 * Each page also calls `notFound()`, and that used to be enough. It was not
 * for the one under /dashboard while a dashboard-wide loading.tsx put a
 * Suspense boundary above it (removed in #1200): Next flushed the shell, and
 * its 200, before the page ran, and a status cannot be changed once the body
 * is streaming. So the decision moved in front of rendering, into the proxy,
 * where no boundary can undo it, and this is
 * what pins it: production without PAYPAL_EMULATOR_E2E answers 404, and the two live
 * modes (development, or PAYPAL_EMULATOR_E2E=1) still let the request through.
 *
 * Unit-tested because the e2e suite can only see one side of it per server.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { proxy } from "@/proxy";

const TEST_ONLY_PATHS = [
  "/paypal-emulator-throw",
  "/dashboard/paypal-emulator-throw",
  "/paypal-emulator-csp-probe",
];

function localRequest(path: string): NextRequest {
  return new NextRequest(new URL(`http://localhost:2999${path}`), {
    headers: { host: "localhost:2999" },
  });
}

/** `NextResponse.next()` — the request continues to the route. */
function passesThrough(res: Response): boolean {
  return res.headers.get("x-middleware-next") === "1";
}

/** The gate's refusal: an empty 404 that reveals nothing. */
async function isEmpty404(res: Response): Promise<boolean> {
  return (
    res.status === 404 &&
    !passesThrough(res) &&
    (await res.text()) === "" &&
    res.headers.get("content-type") === null
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("proxy — the test-only routes off PAYPAL_EMULATOR_E2E", () => {
  it("answers a production build with an empty 404", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PAYPAL_EMULATOR_E2E", undefined);

    for (const path of TEST_ONLY_PATHS) {
      expect(await isEmpty404(proxy(localRequest(path))), path).toBe(true);
    }
  });

  it("refuses them however the value is spelled short of exactly 1", async () => {
    vi.stubEnv("NODE_ENV", "production");

    for (const value of ["", "0", "true", "yes", "2"]) {
      vi.stubEnv("PAYPAL_EMULATOR_E2E", value);
      for (const path of TEST_ONLY_PATHS) {
        expect(
          await isEmpty404(proxy(localRequest(path))),
          `${path} PAYPAL_EMULATOR_E2E=${value}`,
        ).toBe(true);
      }
    }
  });

  it("leaves the neighbouring dashboard routes alone", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PAYPAL_EMULATOR_E2E", undefined);

    // Only the two exact paths are gated: no prefix matching, so a route that
    // merely starts the same way is still served.
    for (const path of [
      "/dashboard",
      "/dashboard/payments",
      "/paypal-emulator-throwing",
      "/dashboard/paypal-emulator-throw-not",
    ]) {
      expect(passesThrough(proxy(localRequest(path))), path).toBe(true);
    }
  });
});

describe("proxy — the test-only routes where they are meant to work", () => {
  it("passes them through in development", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("PAYPAL_EMULATOR_E2E", undefined);

    for (const path of TEST_ONLY_PATHS) {
      expect(passesThrough(proxy(localRequest(path))), path).toBe(true);
    }
  });

  it("passes them through in a production build under PAYPAL_EMULATOR_E2E=1", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PAYPAL_EMULATOR_E2E", "1");

    for (const path of TEST_ONLY_PATHS) {
      expect(passesThrough(proxy(localRequest(path))), path).toBe(true);
    }
  });
});
