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
import { format } from "node:util";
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

/** The line Node's console prints for one call: `util.format` over its arguments. */
function printed(args: readonly unknown[]): string {
  return format(...args);
}

/** GET `path` through the route, and the one line it logged for the throw. */
async function throwOn(path: string) {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const res = await route.GET(
      loopbackRequest(`/api/mock/${path}`, "GET", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    const logged = warn.mock.calls.filter((args) =>
      printed(args).startsWith("[paypal-emulator] emulator handler threw"),
    );
    expect(logged).toHaveLength(1);
    return { res, logged: logged[0] ?? [] };
  } finally {
    warn.mockRestore();
  }
}

describe("a handler that throws", () => {
  it("answers PayPal's 500 JSON envelope, and logs the stack", async () => {
    const { res, logged } = await throwOn(PATH);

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
    expect(printed(logged)).toContain(`GET /${PATH}`);
    expect(printed(logged)).toContain(failure.debug_id);
    expect(logged.at(-1)).toBeInstanceOf(Error);
  });

  it("boundary: prints a path holding format directives literally, and still prints the error (#1485)", async () => {
    // `%25` decodes to `%`, so the route sees the segment `WH-%s%o`. Read as
    // a format string, `%s` would swallow the error into the path and `%o`
    // would be left dangling.
    const { logged } = await throwOn(
      "v1/notifications/webhooks-events/WH-%25s%25o",
    );

    const line = printed(logged);
    expect(line).toContain(
      "GET /v1/notifications/webhooks-events/WH-%s%o (debug_id mock-",
    );
    expect(line).toContain("Error: handler exploded");
  });
});
