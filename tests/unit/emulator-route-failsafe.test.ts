/**
 * The emulator route's last-resort catch (app/api/mock/[...path]/route.ts).
 *
 * The emulator's one contract is "answer like PayPal". A handler that THREW
 * used to break it in the worst way available: the throw escaped Next as an
 * HTML error page, so an SDK reported "invalid JSON" from wherever it happened
 * to be parsing, pointing at nothing. #180 was one instance of that (an
 * unguarded `JSON.parse` on a stored webhook body); the guard here is for the
 * NEXT one, whichever handler it turns out to be in.
 *
 * The router is mocked to throw on purpose: the point is not which call fails
 * but that any failure still answers JSON, and there is no legitimate input
 * that makes a fixed handler explode.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as RouteModule from "@/app/api/mock/[...path]/route";

vi.mock("@/lib/emulator/handlers", async (importOriginal) => {
  // Everything else stays real — the bearer check the route runs before the
  // router is the actual `emulatorAuthFailure`, so the request reaching the
  // throw is an authenticated one.
  const actual = await importOriginal<typeof HandlersModule>();
  return {
    ...actual,
    handleEmulatorRequest: () => {
      throw new Error("handler exploded");
    },
  };
});

tempDataDir("route-failsafe", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let route: typeof RouteModule;
let token: string;

// Imported here, not at the top, so the route arrives after tempDataDir has
// pointed PAYPAL_EMULATOR_DATA_DIR at the throwaway directory. Belt and braces since
// #285: lib/db resolves its file path per use, not at module load.
beforeAll(async () => {
  route = await import("@/app/api/mock/[...path]/route");
  const { issueToken } = await import("@/lib/emulator/auth");
  token = issueToken().accessToken;
});

const PATH = "v1/notifications/webhooks-events/WH-MOCK-1";

describe("a handler that throws", () => {
  it("answers PayPal's 500 JSON envelope, and logs the stack", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const res = await route.GET(
        loopbackRequest(`/api/mock/${PATH}`, "GET", {
          headers: { authorization: `Bearer ${token}` },
        }),
      );

      expect(res.status).toBe(500);
      // The whole point: JSON, never Next's `text/html` error page.
      expect(res.headers.get("content-type")).toContain("application/json");
      const failure = (await res.json()) as {
        name: string;
        message: string;
        debug_id: string;
      };
      expect(failure.name).toBe("INTERNAL_SERVER_ERROR");
      expect(failure.debug_id).toMatch(/^mock-/);
      expect(failure.message).toContain("PayPal Emulator bug");

      // The stack goes to the server log under the same debug id the caller
      // was handed, which is what makes a bug report actionable.
      const logged = warn.mock.calls.find((args) =>
        String(args[0]).startsWith("[paypal-emulator] emulator handler threw"),
      );
      expect(logged).toBeDefined();
      expect(String(logged?.[0])).toContain(`GET /${PATH}`);
      expect(String(logged?.[0])).toContain(failure.debug_id);
      expect(logged?.[1]).toBeInstanceOf(Error);
    } finally {
      warn.mockRestore();
    }
  });
});
