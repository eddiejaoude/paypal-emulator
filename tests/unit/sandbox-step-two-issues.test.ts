/**
 * The issue codes a Test Lab step-two refusal carries (#1022). The Orders
 * panel offers its approve control on ORDER_NOT_APPROVED only, because a 422
 * is also INSTRUMENT_DECLINED on an order the buyer already approved, and a
 * status code cannot tell the two apart.
 *
 * `fetch` is stubbed; the action and the API client under it are real.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";

tempDataDir("sandbox-step-two-issues", {
  environment: "sandbox",
  credentials: true,
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

const { sandboxCaptureOrder, sandboxAuthorizeOrder } =
  await import("@/app/actions/sandbox");
const { clearPayPalToken } = await import("@/lib/paypal-api");

function respond(body: unknown, status: number): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function refusal(issue: string) {
  return {
    name: "UNPROCESSABLE_ENTITY",
    details: [{ issue, description: `${issue} described.` }],
    message: "The requested action could not be performed.",
  };
}

/** PayPal answering the token mint, then `answer` for the order call. */
function stubPayPal(answer: () => Response): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/v1/oauth2/token")) {
        return respond({ access_token: "token", expires_in: 3600 }, 200);
      }
      return answer();
    }),
  );
}

beforeEach(() => {
  vi.unstubAllGlobals();
  clearPayPalToken();
});

describe("a step-two refusal names PayPal's issue", () => {
  it.each([
    ["capture", sandboxCaptureOrder],
    ["authorize", sandboxAuthorizeOrder],
  ] as const)(
    "%s before approval carries ORDER_NOT_APPROVED beside its 422",
    async (_, act) => {
      stubPayPal(() => respond(refusal("ORDER_NOT_APPROVED"), 422));
      const result = await act("ORD-STEP-TWO-1");
      expect(result.success).toBe(false);
      expect(result.statusCode).toBe(422);
      expect(result.issues).toEqual([
        "ORDER_NOT_APPROVED",
        "UNPROCESSABLE_ENTITY",
      ]);
    },
  );

  it("boundary: a declined instrument is a 422 that does not claim a missing approval", async () => {
    stubPayPal(() => respond(refusal("INSTRUMENT_DECLINED"), 422));
    const result = await sandboxCaptureOrder("ORD-STEP-TWO-1");
    expect(result.statusCode).toBe(422);
    expect(result.issues).not.toContain("ORDER_NOT_APPROVED");
    expect(result.issues).toContain("INSTRUMENT_DECLINED");
  });

  it("boundary: a body that is not JSON names nothing", async () => {
    stubPayPal(() => respond("Not Found", 404));
    const result = await sandboxCaptureOrder("ORD-STEP-TWO-1");
    expect(result.success).toBe(false);
    expect(result.issues).toEqual([]);
  });

  it("boundary: a success carries no issues", async () => {
    stubPayPal(() =>
      respond({ id: "ORD-STEP-TWO-1", status: "COMPLETED" }, 201),
    );
    const result = await sandboxCaptureOrder("ORD-STEP-TWO-1");
    expect(result.success).toBe(true);
    expect(result.issues).toBeUndefined();
  });
});
