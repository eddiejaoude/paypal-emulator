import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import type * as EventBusModule from "@/lib/event-bus";
import type * as DbModule from "@/lib/db";
import { tempDataDir } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import { at } from "../support/at";
import { explainPayPalError } from "@/lib/paypal-errors";
import { credentialHintFor } from "@/lib/credential-hint";

/**
 * The recording proxy (app/api/paypal/[...path]/route.ts) against a stubbed
 * target and a stubbed database, so the things e2e cannot see get asserted
 * directly: that a NON-OFFLINE process forwards to the sandbox API base and
 * records the row as "sandbox" — every e2e server is either offline or
 * pointed at a loopback fake, so no suite covers the real base — what
 * actually lands in the api_logs row, that binary bodies cross unmangled,
 * and the upstream deadline.
 *
 * lib/env is NOT mocked, deliberately. Stubbing `getApiBase` to the sandbox
 * literal made every URL assertion below a reading of the stub: the file
 * claimed to prove where a credentialed call goes and proved only what the
 * mock was told to say (#274 review). Credentials and PAYPAL_ENVIRONMENT=sandbox
 * in a throwaway data directory put the real resolution on the non-offline
 * branch instead, so `getApiBase()` runs its own code and the expected URL
 * is the one PayPal Emulator would really dial.
 */
tempDataDir("proxy-route", {
  environment: "sandbox",
  credentials: true,
  noForwardUrl: true,
});

/**
 * The one seam that could still move the base out from under the assertions:
 * a loopback PAYPAL_EMULATOR_PAYPAL_API_BASE exported in the developer's shell would
 * be honoured by the real `getApiBase()`. Cleared for the same reason
 * tempDataDir clears PAYPAL_EMULATOR_FORWARD_URL — a test must not read the
 * environment it was launched from.
 */
delete process.env.PAYPAL_EMULATOR_PAYPAL_API_BASE;

/** The one base a non-offline PayPal Emulator resolves with no override set. */
const SANDBOX_BASE = "https://api-m.sandbox.paypal.com";

const hoisted = vi.hoisted(() => ({
  /** Statements addApiLog handed the (fake) database. */
  executed: [] as { sql: string; args: unknown[] }[],
}));

const transferHoisted = vi.hoisted(() => ({
  emitTransfer: vi.fn(),
}));

vi.mock("@/lib/event-bus", async (importOriginal) => ({
  ...(await importOriginal<typeof EventBusModule>()),
  emitTransfer: transferHoisted.emitTransfer,
}));

type FakeStatement = string | { sql: string; args: unknown[] };

vi.mock("@/lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()),
  getDb: async () => ({
    execute: async (statement: FakeStatement) => {
      if (typeof statement !== "string") hoisted.executed.push(statement);
      return { rows: [] };
    },
    // One recorded request is ONE write batch: the row plus a link per
    // resource id its path or answer named (lib/api-log-store.ts), so the
    // recorder has to see a batch as well as a lone statement.
    batch: async (statements: FakeStatement[]) => {
      for (const statement of statements) {
        if (typeof statement !== "string") hoisted.executed.push(statement);
      }
      return [];
    },
  }),
}));

/** Positional args of the api_logs INSERT, in column order. */
const TARGET_ARG = 5;
const REQUEST_HEADERS_ARG = 7;
const REQUEST_BODY_ARG = 8;
const RESPONSE_BODY_ARG = 9;
const REQUEST_ID_ARG = 11;
const SCENARIO_ARG = 13;
const ORIGIN_ARG = 14;
const RESPONSE_HEADERS_ARG = 15;
const USER_AGENT_ARG = 17;
const AUTH_ASSERTION_ARG = 18;

/** The answer headers the recorded api_logs row stored (#1220). */
function loggedResponseHeaders(): Record<string, string> {
  return JSON.parse(
    String(loggedInsert().args[RESPONSE_HEADERS_ARG]),
  ) as Record<string, string>;
}

const CREDENTIAL_KIND_ARG = 16;

/** A Basic header for a pair, built at run time so no fixture holds one. */
function basic(clientId: string, secret: string): string {
  return `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`;
}

/** A client id with a PayPal sandbox id's shape (around 80 characters). */
const PAYPAL_SHAPED_ID = `AZ${"q".repeat(78)}`;

/** The target column of the recorded api_logs row. */
function loggedTarget(): string {
  return String(loggedInsert().args[TARGET_ARG]);
}

function storedLog(): { requestBody: string; responseBody: string } {
  const insert = loggedInsert();
  return {
    requestBody: String(insert.args[REQUEST_BODY_ARG]),
    responseBody: String(insert.args[RESPONSE_BODY_ARG]),
  };
}

function loggedInsert(): { sql: string; args: unknown[] } {
  const insert = hoisted.executed.find((statement) =>
    statement.sql.includes("INSERT OR REPLACE INTO api_logs"),
  );
  if (!insert) throw new Error("nothing was recorded");
  return insert;
}

function proxyRequest(
  path: string,
  { method = "POST", ...init }: RequestInit = {},
): Request {
  return loopbackRequest(`/api/paypal/${path}`, method, init);
}

/**
 * The route module, imported per call rather than at the top of the file, so
 * `tempDataDir` above has redirected `.paypal-emulator` before lib/state-store reads
 * the mode from it. Belt and braces since #285: state-store resolves the dir
 * per use, so a static import would read the same directory.
 */
async function post(request: Request): Promise<Response> {
  const { POST } = await import("@/app/api/paypal/[...path]/route");
  return POST(request);
}

let fetchMock: Mock;

beforeEach(() => {
  hoisted.executed.length = 0;
  transferHoisted.emitTransfer.mockClear();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("forwarding to PayPal's sandbox", () => {
  it("sends an ordinary mutation to the sandbox base and records it there", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ id: "ORD-1", status: "CREATED" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await post(
      proxyRequest("v2/checkout/orders", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intent: "CAPTURE" }),
      }),
    );

    expect(res.status).toBe(201);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `${SANDBOX_BASE}/v2/checkout/orders`,
    );
    // The Requests page names where the call went, and "sandbox" is the only
    // non-offline answer there is.
    expect(loggedTarget()).toBe("sandbox");
  });

  it("records the PayPal-Request-Id it was sent, and none when it was sent none", async () => {
    // The proxy is the ONLY writer of this column, on both targets: the
    // emulator route deliberately records nothing (see the note at the log
    // write in app/api/paypal/[...path]/route.ts), so a change that moved
    // the write there would lose the sandbox half entirely. The offline half
    // is pinned end to end in e2e/proxy-log.spec.ts.
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ id: "ORD-1" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );

    await post(
      proxyRequest("v2/checkout/orders", {
        headers: {
          "content-type": "application/json",
          // Padded, because a header value is whatever the caller's client
          // put there and a stored id with spaces round it matches nothing.
          "paypal-request-id": "  idem-key-42  ",
        },
        body: JSON.stringify({ intent: "CAPTURE" }),
      }),
    );
    expect(loggedInsert().args[REQUEST_ID_ARG]).toBe("idem-key-42");
    expect(loggedTarget()).toBe("sandbox");

    hoisted.executed.length = 0;
    await post(
      proxyRequest("v2/checkout/orders", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intent: "CAPTURE" }),
      }),
    );
    // NULL, not "", not "none": a placeholder is a value a later lookup
    // would match on.
    expect(loggedInsert().args[REQUEST_ID_ARG]).toBeNull();
  });

  it("links every id of an answer too large to store whole", async () => {
    // A reporting page runs past the 20 KB storage cap, and JSON cut off
    // mid-string does not parse: extracting from the STORED copy found no
    // ids at all on a 26 KB answer, so a developer's biggest calls were the
    // ones with no timeline link (found in review). The route therefore
    // extracts from the whole redacted answer before truncating it.
    const details = Array.from({ length: 60 }, (_, index) => ({
      transaction_info: {
        transaction_id: `TXN-BIG-${String(index).padStart(4, "0")}`,
        transaction_note: "x".repeat(400),
      },
    }));
    const body = JSON.stringify({ transaction_details: details });
    expect(body.length).toBeGreaterThan(20_000);
    fetchMock.mockResolvedValue(
      new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await post(
      proxyRequest("v1/reporting/transactions?start_date=2026-09-01", {
        method: "GET",
      }),
    );

    // Stored truncated, linked in full: the cap on links is MAX_RESOURCE_REFS
    // (20), and it is a cap on the answer rather than on what fitted.
    expect(storedLog().responseBody).toContain("[truncated]");
    const links = hoisted.executed.filter((statement) =>
      statement.sql.includes("INSERT OR REPLACE INTO api_log_resources"),
    );
    expect(links).toHaveLength(20);
    expect(links.map((link) => String(link.args[1]))).toContain("TXN-BIG-0000");
    expect(new Set(links.map((link) => String(link.args[2])))).toEqual(
      new Set(["transaction"]),
    );
  });

  it("forwards verify-webhook-signature to PayPal, not to the emulator", async () => {
    // The one path with a PayPal Emulator-signed shortcut (a poll-mode transmission id
    // is answered locally), so a real PayPal transmission id has to be seen
    // leaving for PayPal rather than verified in-process.
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ verification_status: "SUCCESS" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await post(
      proxyRequest("v1/notifications/verify-webhook-signature", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transmission_id: "8b2fd090-real-paypal" }),
      }),
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `${SANDBOX_BASE}/v1/notifications/verify-webhook-signature`,
    );
    expect(loggedTarget()).toBe("sandbox");
  });

  /** The handler-verification stamps the proxy asked the store to write. */
  function stamps(): unknown[][] {
    return hoisted.executed
      .filter((statement) =>
        statement.sql.includes("SET handler_verification = ?"),
      )
      .map((statement) => statement.args);
  }

  const SANDBOX_POSTBACK = JSON.stringify({
    transmission_id: "8b2fd090-real-paypal",
    webhook_event: { id: "WH-1268-SANDBOX" },
  });

  it("stamps PayPal's verdict on the delivery a handler's call names, with no reason (#1268)", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ verification_status: "FAILURE" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await post(
      proxyRequest("v1/notifications/verify-webhook-signature", {
        headers: { "content-type": "application/json" },
        body: SANDBOX_POSTBACK,
      }),
    );

    // PayPal's answer, untouched: no reason, because PayPal gives none.
    expect(await res.json()).toEqual({ verification_status: "FAILURE" });
    expect(res.headers.get("x-paypal-emulator-verification-reason")).toBeNull();
    expect(stamps()).toEqual([
      [
        "failed",
        expect.any(String),
        null,
        "WH-1268-SANDBOX",
        "WH-1268-SANDBOX",
        "8b2fd090-real-paypal",
      ],
    ]);
  });

  it("stamps nothing for PayPal Emulator's own sender, and never tells PayPal who it was", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ verification_status: "SUCCESS" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await post(
      proxyRequest("v1/notifications/verify-webhook-signature", {
        headers: {
          "content-type": "application/json",
          "x-paypal-emulator-origin": "explorer",
        },
        body: SANDBOX_POSTBACK,
      }),
    );

    expect(stamps()).toEqual([]);
    const sent = fetchMock.mock.calls[0]?.[1] as {
      headers: Record<string, string>;
    };
    expect(Object.keys(sent.headers)).not.toContain("x-paypal-emulator-origin");
  });

  it("forwards the OAuth exchange", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ token_type: "Bearer" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await post(
      proxyRequest("v1/oauth2/token", {
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=client_credentials",
      }),
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("links in a forwarded answer (#1133)", () => {
  /**
   * The links sandbox answered a create with, measured 2026-10-29: the API
   * links on api.sandbox.paypal.com (not the api-m host PayPal Emulator
   * called), the buyer's on www.sandbox.paypal.com.
   */
  const SANDBOX_CREATE = JSON.stringify({
    id: "ORD-LINKS",
    status: "CREATED",
    links: [
      {
        href: "https://api.sandbox.paypal.com/v2/checkout/orders/ORD-LINKS",
        rel: "self",
        method: "GET",
      },
      {
        href: "https://www.sandbox.paypal.com/checkoutnow?token=ORD-LINKS",
        rel: "approve",
        method: "GET",
      },
      {
        href: "https://api.sandbox.paypal.com/v2/checkout/orders/ORD-LINKS/capture",
        rel: "capture",
        method: "POST",
      },
    ],
  });

  it("answers sandbox's API links on the proxy's base and records them as the app got them", async () => {
    // Deferred like the route, so tempDataDir is in place first.
    const { getProxyBaseUrl } = await import("@/lib/env");
    const proxy = getProxyBaseUrl();
    fetchMock.mockResolvedValue(
      new Response(SANDBOX_CREATE, {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await post(
      proxyRequest("v2/checkout/orders", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intent: "CAPTURE" }),
      }),
    );

    const answered = await res.text();
    expect(
      (JSON.parse(answered) as { links: { href: string }[] }).links.map(
        (link) => link.href,
      ),
    ).toEqual([
      `${proxy}/v2/checkout/orders/ORD-LINKS`,
      "https://www.sandbox.paypal.com/checkoutnow?token=ORD-LINKS",
      `${proxy}/v2/checkout/orders/ORD-LINKS/capture`,
    ]);
    expect(storedLog().responseBody).toBe(answered);
  });

  it("leaves an answer that is not JSON byte for byte", async () => {
    const text = `"href":"https://api.sandbox.paypal.com/v2/checkout/orders/ORD-LINKS"`;
    fetchMock.mockResolvedValue(
      new Response(text, {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );

    const res = await post(
      proxyRequest("v2/checkout/orders", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intent: "CAPTURE" }),
      }),
    );

    expect(await res.text()).toBe(text);
  });
});

describe("what gets recorded", () => {
  it("stores a token exchange with the credentials masked, and answers with the real ones", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: "A21AAJ-real-bearer-token",
          token_type: "Bearer",
          expires_in: 32400,
          scope: "https://uri.paypal.com/services/payments/payment",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const res = await post(
      proxyRequest("v1/oauth2/token", {
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: "Basic Y2xpZW50OnNlY3JldA==",
        },
        body: "grant_type=client_credentials&client_secret=EL1tVxAjhT7c",
      }),
    );

    // The caller gets the real token — the proxy is transparent.
    expect(((await res.json()) as { access_token: string }).access_token).toBe(
      "A21AAJ-real-bearer-token",
    );

    const stored = storedLog();
    expect(stored.responseBody).not.toContain("A21AAJ-real-bearer-token");
    expect(stored.responseBody).toContain("••••••••");
    expect(stored.responseBody).toContain("32400");
    expect(stored.requestBody).not.toContain("EL1tVxAjhT7c");
    expect(stored.requestBody).toContain("grant_type=client_credentials");
  });

  it("forwards binary bodies untouched and logs a placeholder", async () => {
    // 0xff 0xfe is not valid UTF-8: a decode-then-re-encode round trip
    // would replace it, so byte equality proves the bytes were never decoded.
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]);
    fetchMock.mockResolvedValue(
      new Response(png, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );

    const res = await post(
      proxyRequest("v2/invoicing/invoices/INV-1/generate-qr-code", {
        headers: { "content-type": "image/png" },
        body: png,
      }),
    );

    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
    const forwarded = fetchMock.mock.calls[0]?.[1] as { body: ArrayBuffer };
    expect(new Uint8Array(forwarded.body)).toEqual(png);

    const stored = storedLog();
    expect(stored.requestBody).toBe("<binary image/png, 7 bytes>");
    expect(stored.responseBody).toBe("<binary image/png, 7 bytes>");
  });

  it("forwards PayPal's negative-testing header and records it with the call", async () => {
    // The emulator and the sandbox both honour PayPal-Mock-Response, and the
    // proxy is the base URL PayPal Emulator tells an app to use: dropping the header
    // here made the documented negative-testing path unreachable (#351).
    fetchMock.mockResolvedValue(new Response("{}", { status: 422 }));
    const mock = '{"mock_application_codes":"INSTRUMENT_DECLINED"}';

    await post(
      proxyRequest("v2/checkout/orders/ORD-1/capture", {
        headers: { "paypal-mock-response": mock },
      }),
    );

    const forwarded = fetchMock.mock.calls[0]?.[1] as {
      headers: Record<string, string>;
    };
    expect(forwarded.headers["paypal-mock-response"]).toBe(mock);
    expect(
      JSON.parse(String(loggedInsert().args[REQUEST_HEADERS_ARG])) as Record<
        string,
        string
      >,
    ).toMatchObject({ "paypal-mock-response": mock });
  });

  it("records the test scenario a call was sent under, and never forwards it", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 422 }));

    await post(
      proxyRequest("v2/checkout/orders/ORD-1/capture", {
        headers: { "x-paypal-emulator-scenario": "mock-INSTRUMENT_DECLINED" },
      }),
    );

    expect(loggedInsert().args[SCENARIO_ARG]).toBe("mock-INSTRUMENT_DECLINED");
    const forwarded = fetchMock.mock.calls[0]?.[1] as {
      headers: Record<string, string>;
    };
    expect(Object.keys(forwarded.headers)).not.toContain(
      "x-paypal-emulator-scenario",
    );
  });

  it("records no scenario the call could not have been", async () => {
    // The header can come from any local caller, so a row is only labelled
    // with a scenario PayPal documents for this very method and path.
    const cases: Array<[path: string, scenario: string]> = [
      // A card decline, on a capture: PayPal documents it on create only.
      ["v2/checkout/orders/ORD-1/capture", "decline-CCREJECT-IF"],
      // Not a scenario at all, and an inherited key that is not one either.
      ["v2/checkout/orders", "decline-NOPE"],
      ["v2/checkout/orders", "constructor"],
    ];
    for (const [path, scenario] of cases) {
      hoisted.executed.length = 0;
      fetchMock.mockResolvedValue(new Response("{}", { status: 201 }));
      await post(
        proxyRequest(path, {
          headers: { "x-paypal-emulator-scenario": scenario },
        }),
      );
      expect(loggedInsert().args[SCENARIO_ARG], scenario).toBeNull();
    }
  });

  it("records which part of PayPal Emulator sent a call, and never forwards it", async () => {
    // #1052: the readers that mean "your app" leave a row with an origin
    // out, so the origin has to reach the row and must not reach PayPal.
    fetchMock.mockResolvedValue(new Response("{}", { status: 200 }));

    await post(
      proxyRequest("v1/catalogs/products", {
        method: "GET",
        headers: { "x-paypal-emulator-origin": "explorer" },
      }),
    );

    expect(loggedInsert().args[ORIGIN_ARG]).toBe("explorer");
    const forwarded = fetchMock.mock.calls[0]?.[1] as {
      headers: Record<string, string>;
    };
    expect(Object.keys(forwarded.headers)).not.toContain(
      "x-paypal-emulator-origin",
    );
    // Not among the recorded headers either: the column is where it lives.
    expect(
      Object.keys(
        JSON.parse(String(loggedInsert().args[REQUEST_HEADERS_ARG])) as Record<
          string,
          string
        >,
      ),
    ).not.toContain("x-paypal-emulator-origin");
  });

  it("records no origin for the developer's app, or for a word it does not know", async () => {
    // No header is the developer's app, and the only value a "your app"
    // reader counts. An unknown value is stored as none rather than as a
    // claim no reader can name; a prototype key is not a sender either.
    for (const origin of [undefined, "my-app", "constructor", "EXPLORER"]) {
      hoisted.executed.length = 0;
      fetchMock.mockResolvedValue(new Response("{}", { status: 200 }));
      await post(
        proxyRequest("v1/catalogs/products", {
          method: "GET",
          ...(origin
            ? { headers: { "x-paypal-emulator-origin": origin } }
            : {}),
        }),
      );
      expect(loggedInsert().args[ORIGIN_ARG], String(origin)).toBeNull();
    }
  });

  describe("the kind of client id a developer's token exchange sent (#1192)", () => {
    it.each([
      ["an 80-character id", PAYPAL_SHAPED_ID, "paypal-shaped"],
      ["the emulator's pair", "paypal-emulator-mock", "emulator-pair"],
      [
        "the emulator's pair with padding",
        " paypal-emulator-mock ",
        "emulator-pair",
      ],
      ["boundary: a short id", "short-id", "other"],
      ["boundary: an id with a space", `${"q".repeat(30)} x`, "other"],
    ])("stamps %s", async (_, clientId, kind) => {
      fetchMock.mockResolvedValue(new Response("{}", { status: 401 }));
      await post(
        proxyRequest("v1/oauth2/token", {
          headers: { authorization: basic(clientId, "s3cret-value") },
          body: "grant_type=client_credentials",
        }),
      );
      expect(loggedInsert().args[CREDENTIAL_KIND_ARG]).toBe(kind);
    });

    it.each<[string, string, RequestInit]>([
      [
        "a call PayPal Emulator sent itself",
        "v1/oauth2/token",
        {
          headers: {
            authorization: basic(PAYPAL_SHAPED_ID, "s3cret-value"),
            "x-paypal-emulator-origin": "explorer",
          },
        },
      ],
      [
        "another path",
        "v2/checkout/orders",
        { headers: { authorization: basic(PAYPAL_SHAPED_ID, "s3cret-value") } },
      ],
      [
        "a GET on the token path",
        "v1/oauth2/token",
        {
          method: "GET",
          headers: { authorization: basic(PAYPAL_SHAPED_ID, "s3cret-value") },
        },
      ],
      [
        "a Bearer call",
        "v1/oauth2/token",
        { headers: { authorization: "Bearer A21AA-some-token" } },
      ],
      [
        "a malformed Basic header",
        "v1/oauth2/token",
        {
          headers: {
            authorization: `Basic ${Buffer.from("no-colon-in-it").toString("base64")}`,
          },
        },
      ],
      ["no Authorization header", "v1/oauth2/token", {}],
    ])("boundary: no stamp for %s", async (_, path, init) => {
      fetchMock.mockResolvedValue(new Response("{}", { status: 401 }));
      await post(proxyRequest(path, init));
      expect(loggedInsert().args[CREDENTIAL_KIND_ARG]).toBeNull();
    });

    it("never stores, forwards to a log or prints the secret", async () => {
      const marker = "SECRET-MARKER-7f3a9c";
      const log = vi.spyOn(console, "log");
      const warn = vi.spyOn(console, "warn");
      const error = vi.spyOn(console, "error");
      const info = vi.spyOn(console, "info");
      fetchMock.mockResolvedValue(
        new Response(
          JSON.stringify({
            error: "invalid_client",
            error_description: "Client Authentication failed",
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
      );
      await post(
        proxyRequest("v1/oauth2/token", {
          headers: { authorization: basic("paypal-emulator-mock", marker) },
          body: "grant_type=client_credentials",
        }),
      );

      const insert = loggedInsert();
      expect(insert.args[CREDENTIAL_KIND_ARG]).toBe("emulator-pair");
      for (const value of insert.args) {
        expect(String(value)).not.toContain(marker);
      }
      // The Basic header itself is masked, so its base64 is not stored either.
      expect(JSON.stringify(insert.args)).not.toContain(
        Buffer.from(`paypal-emulator-mock:${marker}`).toString("base64"),
      );

      // What the inspector and the hint render from that row: built from the
      // stored columns alone, as the pages build them.
      const explanations = explainPayPalError(
        Number(insert.args[3]),
        String(insert.args[RESPONSE_BODY_ARG]),
        {
          path: String(insert.args[2]),
          target: String(insert.args[TARGET_ARG]),
          credentialKind: "emulator-pair",
        },
      );
      expect(at(explanations, 0).cause).toMatch(/paypal-emulator-mock pair/);
      expect(JSON.stringify(explanations)).not.toContain(marker);
      const hint = credentialHintFor(
        {
          id: String(insert.args[0]),
          target: String(insert.args[TARGET_ARG]),
          credentialKind: "emulator-pair",
          createdAt: String(insert.args[10]),
        },
        "sandbox",
        "",
      );
      expect(hint?.message).toMatch(/paypal-emulator-mock client id/);
      expect(JSON.stringify(hint)).not.toContain(marker);

      for (const spy of [log, warn, error, info]) {
        expect(JSON.stringify(spy.mock.calls)).not.toContain(marker);
        spy.mockRestore();
      }
    });
  });

  it("records the caller's User-Agent and assertion claims, and forwards neither (#1243)", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 201 }));
    // PayPal's documented example assertion: unsigned, payer_id named.
    const assertion =
      "ew0KICAiYWxnIjogIm5vbmUiDQp9.ew0KICAiaXNzIjogImNsaWVudF9pZCIsDQogICJwYXllcl9pZCI6ICJtZXJjaGFudF9wYXllcl9pZCINCn0=.";

    await post(
      proxyRequest("v2/checkout/orders", {
        headers: {
          "content-type": "application/json",
          "user-agent": "PayPal-Node-SDK/1.0",
          "paypal-auth-assertion": assertion,
        },
        body: "{}",
      }),
    );

    const forwarded = fetchMock.mock.calls[0]?.[1] as {
      headers: Record<string, string>;
    };
    expect(Object.keys(forwarded.headers)).not.toContain("user-agent");
    expect(Object.keys(forwarded.headers)).not.toContain(
      "paypal-auth-assertion",
    );
    const insert = loggedInsert();
    expect(insert.args[USER_AGENT_ARG]).toBe("PayPal-Node-SDK/1.0");
    expect(JSON.parse(String(insert.args[AUTH_ASSERTION_ARG]))).toEqual({
      alg: "none",
      signed: false,
      iss: "client_id",
      payer_id: "merchant_payer_id",
    });
    // The token itself is in no column of the row.
    expect(JSON.stringify(insert.args)).not.toContain(assertion);
  });

  it("stores neither caller field for a call that sent neither header (#1243)", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 200 }));
    await post(proxyRequest("v1/catalogs/products", { method: "GET" }));
    expect(loggedInsert().args[USER_AGENT_ARG]).toBeNull();
    expect(loggedInsert().args[AUTH_ASSERTION_ARG]).toBeNull();
  });

  it("stores neither caller field for a call PayPal Emulator sent itself, whatever it carried (#1243)", async () => {
    // The Explorer's fetch says `user-agent: node`, which names no client of
    // the developer's; the drawer must not print it as one.
    fetchMock.mockResolvedValue(new Response("{}", { status: 200 }));
    await post(
      proxyRequest("v1/catalogs/products", {
        method: "GET",
        headers: {
          "x-paypal-emulator-origin": "explorer",
          "user-agent": "node",
          "paypal-auth-assertion": "a.b.",
        },
      }),
    );
    expect(loggedInsert().args[ORIGIN_ARG]).toBe("explorer");
    expect(loggedInsert().args[USER_AGENT_ARG]).toBeNull();
    expect(loggedInsert().args[AUTH_ASSERTION_ARG]).toBeNull();
  });
});

describe("the answer's headers on the recorded row (#1220)", () => {
  it("stores PayPal's debug id and rate-limit wait, and nothing off the list", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ name: "RATE_LIMIT_REACHED" }), {
        status: 429,
        headers: {
          "content-type": "application/json",
          "Paypal-Debug-Id": "f00dbeef1220",
          "Retry-After": "7",
          "set-cookie": "tsrce=checkoutnodeweb; Path=/",
          "x-unlisted": "nope",
        },
      }),
    );

    const res = await post(
      proxyRequest("v2/checkout/orders", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intent: "CAPTURE" }),
      }),
    );

    expect(res.status).toBe(429);
    // Lowercased, filtered, and without the log id the answer also carries.
    expect(loggedResponseHeaders()).toEqual({
      "content-type": "application/json",
      "paypal-debug-id": "f00dbeef1220",
      "retry-after": "7",
    });
  });

  it("stores the poll-mode verification marker, and why it failed, on the answer PayPal Emulator gives itself", async () => {
    const res = await post(
      proxyRequest("v1/notifications/verify-webhook-signature", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          transmission_id: "PAYPAL-EMULATOR-POLL-1220",
          transmission_time: new Date().toISOString(),
          transmission_sig: "forged",
          webhook_event: { id: "WH-1220" },
        }),
      }),
    );

    expect(res.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    // No delivery carries WH-1220, which is the first reason that applies
    // (#1268); the body stays PayPal's own.
    expect(await res.json()).toEqual({ verification_status: "FAILURE" });
    expect(loggedResponseHeaders()).toEqual({
      "content-type": "application/json",
      "x-paypal-emulator-verified-by": "paypal-emulator-poll-signature",
      "x-paypal-emulator-verification-reason": "unknown-event",
    });
  });
});

describe("the recorded row, named on the answer", () => {
  it("puts the api_logs id it wrote in x-paypal-emulator-log-id, forwarded or refused", async () => {
    // A workflow step links to exactly the row its call produced (#361),
    // which a GET carrying no PayPal-Request-Id could not do any other way.
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ id: "ORD-1" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    const forwarded = await post(
      proxyRequest("v2/checkout/orders", {
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(forwarded.headers.get("x-paypal-emulator-log-id")).toBe(
      loggedInsert().args[0],
    );

    hoisted.executed.length = 0;
    const refused = await post(
      proxyRequest("v2/checkout/orders", {
        headers: { "content-type": "application/json" },
        body: "x".repeat(1_100_000),
      }),
    );
    expect(refused.status).toBe(413);
    expect(refused.headers.get("x-paypal-emulator-log-id")).toBe(
      loggedInsert().args[0],
    );
    expect(refused.headers.get("x-paypal-emulator-log-id")).not.toBe(
      forwarded.headers.get("x-paypal-emulator-log-id"),
    );
  });
});

describe("limits", () => {
  it("answers 413 for a request body over the cap", async () => {
    const res = await post(
      proxyRequest("v2/checkout/orders", {
        headers: { "content-type": "application/json" },
        body: "x".repeat(1_100_000),
      }),
    );

    expect(res.status).toBe(413);
    expect(((await res.json()) as { name: string }).name).toBe(
      "PAYPAL_EMULATOR_PAYLOAD_TOO_LARGE",
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(storedLog().requestBody).toContain("over the proxy limit");
    expect(loggedResponseHeaders()).toEqual({
      "content-type": "application/json",
    });
  });

  it("puts a deadline on the target and surfaces it as a 502", async () => {
    fetchMock.mockRejectedValue(
      new DOMException(
        "The operation was aborted due to timeout",
        "TimeoutError",
      ),
    );

    const res = await post(
      proxyRequest("v2/checkout/orders", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intent: "CAPTURE" }),
      }),
    );

    expect(res.status).toBe(502);
    const body = (await res.json()) as { name: string; message: string };
    expect(body.name).toBe("PAYPAL_EMULATOR_PROXY_ERROR");
    expect(body.message).toBe("Target did not answer within 30s");

    const signal = (fetchMock.mock.calls[0]?.[1] as { signal: AbortSignal })
      .signal;
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("marks an upstream timeout as a failed transfer", async () => {
    fetchMock.mockRejectedValue(
      new DOMException(
        "The operation was aborted due to timeout",
        "TimeoutError",
      ),
    );

    await post(
      proxyRequest("v2/checkout/orders", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intent: "CAPTURE" }),
      }),
    );

    expect(transferHoisted.emitTransfer).toHaveBeenLastCalledWith({
      kind: "api-request",
      direction: "outbound",
      outcome: "failed",
    });
  });
});

describe("a target that misbehaves", () => {
  it("refuses a redirect off the target and says so", async () => {
    // targetUrl is built from getApiBase(), and a loopback
    // PAYPAL_EMULATOR_PAYPAL_API_BASE stand-in answering 307 would otherwise move the
    // developer's request to a host PayPal Emulator was never pointed at — while the
    // Requests-page row went on naming the configured target (#274 security
    // review residual). Undici reports the refusal exactly as it reports a
    // DNS failure, `TypeError: fetch failed` with the reason on `cause`, so
    // that is what the route has to recognise.
    fetchMock.mockRejectedValue(
      new TypeError("fetch failed", {
        cause: new Error("unexpected redirect"),
      }),
    );

    const res = await post(
      proxyRequest("v2/checkout/orders", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intent: "CAPTURE" }),
      }),
    );

    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "error" });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { name: string; message: string };
    // Named, not an opaque gateway error: "fetch failed" would send the
    // developer looking for a network fault that is not there.
    expect(body.name).toBe("PAYPAL_EMULATOR_PROXY_REDIRECT_REFUSED");
    expect(body.message).toContain("with a redirect");
    expect(body.message).toContain(`${SANDBOX_BASE}/v2/checkout/orders`);
    expect(storedLog().responseBody).toContain("redirect");
  });
});
