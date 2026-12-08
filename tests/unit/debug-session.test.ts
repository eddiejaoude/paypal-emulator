/**
 * The debugging session export (lib/debug-session.ts, #360), built from
 * journey evidence with no database.
 *
 * The claims worth pinning are the issue's acceptance criteria:
 *
 *   - the credentials each source can carry are absent from every file
 *     (request headers and bodies, the token exchange, webhook headers and
 *     payloads, forwarding attempts, the developer's own notes);
 *   - every record left out, cut short or never recorded is named in the
 *     manifest, and the per-file and whole-archive limits hold;
 *   - a create, capture and webhook trace opens from a cold copy of the zip,
 *     read here by a reader that shares no code with PayPal Emulator.
 */
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32 } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";

import {
  buildDebugSession,
  EVIDENCE_SOURCE_LABEL,
  MAX_ARCHIVE_BYTES,
  MAX_ENTRY_BYTES,
  MAX_NOTES_CHARACTERS,
  type DebugSession,
  type DebugSessionSources,
  type EvidenceSource,
} from "@/lib/debug-session";
import type {
  JourneyCall,
  JourneyDelivery,
  JourneyEvidence,
} from "@/lib/journey-model";
import { MASK } from "@/lib/redact";
import { isSensitiveKey, REDACTED, scrubPathAware } from "@/lib/scrub";
import { zipStore } from "@/lib/zip";

const ORDER_ID = "9VD31337PP2718281";
const CAPTURE_ID = "3C679366HH908993F";

/* Synthetic secrets, each distinctive enough that its absence means it was
   removed rather than never produced. */
const ACCESS_TOKEN = "A21AAFakeAccessTokenForTheDebugSessionExportTest0042";
const CLIENT_SECRET = "EFakeClientSecretValue77";
const CARD_NUMBER = "4111111111111111";
const PASSWORD = "hunter2-configured";
const BUYER_EMAIL = "ada.buyer@personal.example.com";
const COOKIE = "paypal_emulator_session=c0ffee";

const SECRETS = [
  ACCESS_TOKEN,
  CLIENT_SECRET,
  CARD_NUMBER,
  PASSWORD,
  BUYER_EMAIL,
  COOKIE,
];

function call(overrides: Partial<JourneyCall> & { id: string }): JourneyCall {
  return {
    method: "POST",
    path: "/v2/checkout/orders",
    status: 201,
    durationMs: 120,
    target: "emulator",
    createdAt: "2026-09-16T09:00:01.000Z",
    requestHeaders: {},
    requestBody: "",
    responseBody: "",
    refs: [],
    ...overrides,
  };
}

function delivery(
  overrides: Partial<JourneyDelivery> & { id: string },
): JourneyDelivery {
  return {
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: "2026-09-16T09:00:05.000Z",
    resourceId: CAPTURE_ID,
    verification: "paypal-emulator-signed",
    origin: "local",
    forwarded: true,
    attempts: [],
    rawBody: JSON.stringify({
      id: "WH-1",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: { id: CAPTURE_ID, status: "COMPLETED" },
    }),
    headers: {},
    ...overrides,
  };
}

/** A token exchange, a create, a capture and the capture's webhook. */
function checkoutEvidence(): JourneyEvidence {
  return {
    session: {
      id: ORDER_ID,
      recordingId: "",
      source: "unknown",
      mode: "offline",
      status: "inspected",
      startedAt: "2026-09-16T09:00:00.000Z",
      focusOrderId: ORDER_ID,
    },
    proxyBase: "http://localhost:2999/api/paypal",
    targetLabel: "Local emulator",
    forwardUrl: `https://paypal-emulator:${PASSWORD}@hooks.example.test/paypal`,
    calls: [
      call({
        id: "log-token",
        path: "/v1/oauth2/token",
        status: 200,
        createdAt: "2026-09-16T09:00:00.500Z",
        requestHeaders: {
          authorization: `Basic ${ACCESS_TOKEN}`,
          "content-type": "application/x-www-form-urlencoded",
          cookie: COOKIE,
        },
        requestBody: `grant_type=client_credentials&client_secret=${CLIENT_SECRET}`,
        responseBody: JSON.stringify({
          access_token: ACCESS_TOKEN,
          token_type: "Bearer",
          expires_in: 32400,
        }),
      }),
      call({
        id: "log-create",
        path: "/v2/checkout/orders",
        createdAt: "2026-09-16T09:00:01.000Z",
        requestHeaders: {
          authorization: `Bearer ${ACCESS_TOKEN}`,
          "content-type": "application/json",
          "paypal-request-id": "req-0001",
        },
        requestBody: JSON.stringify({
          intent: "CAPTURE",
          purchase_units: [
            { amount: { currency_code: "USD", value: "84.00" } },
          ],
          payment_source: {
            card: {
              number: CARD_NUMBER,
              security_code: "7391",
              name: "Ada Lovelace",
            },
          },
          payer: {
            email_address: BUYER_EMAIL,
            name: { given_name: "Ada", surname: "Lovelace" },
            password: PASSWORD,
          },
        }),
        responseBody: JSON.stringify({
          id: ORDER_ID,
          status: "CREATED",
          links: [
            {
              rel: "self",
              href: `https://api.sandbox.paypal.com/v2/checkout/orders/${ORDER_ID}`,
            },
          ],
        }),
        refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
      }),
      call({
        id: "log-capture",
        path: `/v2/checkout/orders/${ORDER_ID}/capture`,
        createdAt: "2026-09-16T09:00:03.000Z",
        requestHeaders: { authorization: `Bearer ${ACCESS_TOKEN}` },
        responseBody: JSON.stringify({
          id: ORDER_ID,
          status: "COMPLETED",
          purchase_units: [
            {
              payments: {
                captures: [{ id: CAPTURE_ID, status: "COMPLETED" }],
              },
            },
          ],
        }),
        refs: [
          { id: ORDER_ID, kind: "order", source: "path" },
          { id: CAPTURE_ID, kind: "capture", source: "response" },
        ],
      }),
    ],
    deliveries: [
      delivery({
        id: "8f6c2a10-0d2e-11f0-9cd2-0242ac120002",
        headers: {
          "Content-Type": "application/json",
          "paypal-transmission-id": "8f6c2a10-0d2e-11f0-9cd2-0242ac120002",
          "paypal-auth-algo": "SHA256withRSA",
          cookie: COOKIE,
          authorization: `Bearer ${ACCESS_TOKEN}`,
        },
        rawBody: JSON.stringify({
          id: "WH-1",
          event_type: "PAYMENT.CAPTURE.COMPLETED",
          resource: {
            id: CAPTURE_ID,
            status: "COMPLETED",
            supplementary_data: { related_ids: { order_id: ORDER_ID } },
            payee: { email_address: BUYER_EMAIL },
          },
        }),
        attempts: [
          {
            timestamp: "2026-09-16T09:00:06.000Z",
            targetUrl: `https://paypal-emulator:${PASSWORD}@hooks.example.test/paypal`,
            status: 401,
            latencyMs: 40,
            error: `Handler rejected Authorization: Bearer ${ACCESS_TOKEN}`,
            trigger: "delivery",
          },
        ],
      }),
    ],
    resolvedRoots: [],
    order: {
      id: ORDER_ID,
      status: "COMPLETED",
      amount: 84,
      currency: "USD",
      intent: "CAPTURE",
    },
  };
}

function sources(
  overrides: Partial<DebugSessionSources> = {},
): DebugSessionSources {
  return {
    generatedAt: "2026-09-16T10:00:00.000Z",
    version: "0.1.0",
    mode: "offline",
    profileLabel: "Test sandbox",
    evidence: checkoutEvidence(),
    notes: "",
    exclude: [],
    ...overrides,
  };
}

function file(session: DebugSession, name: string): string {
  const found = session.files.find((candidate) => candidate.name === name);
  if (!found)
    throw new Error(
      `no ${name} in ${session.files.map((f) => f.name).join(", ")}`,
    );
  return found.text;
}

function fileMatching(session: DebugSession, pattern: RegExp): string {
  const found = session.files.find((candidate) => pattern.test(candidate.name));
  if (!found) throw new Error(`no file matches ${pattern}`);
  return found.text;
}

describe("redaction across every export source", () => {
  const session = buildDebugSession(
    sources({
      notes: `Reproduced with access_token=${ACCESS_TOKEN} and password: ${PASSWORD}`,
    }),
  );
  const everything = session.files.map((f) => f.text).join("\n");
  const zip = zipStore(
    session.files.map((f) => ({
      name: `${session.folder}/${f.name}`,
      text: f.text,
    })),
  ).toString("latin1");

  it("exports a file for each source, so the absences below are not vacuous", () => {
    const names = session.files.map((f) => f.name);
    expect(names).toContain("notes.md");
    expect(names.filter((n) => n.startsWith("requests/"))).toHaveLength(3);
    expect(names.filter((n) => n.startsWith("webhooks/"))).toHaveLength(1);
    expect(names).toContain(`resources/order-${ORDER_ID.toLowerCase()}.json`);
  });

  it.each(SECRETS)("never carries %s in any file or in the zip", (secret) => {
    expect(everything).not.toContain(secret);
    expect(zip).not.toContain(secret);
  });

  it("keeps the authorization scheme and masks the card by key", () => {
    const create = JSON.parse(fileMatching(session, /requests\/002-/)) as {
      requestHeaders: Record<string, string>;
      requestBody: {
        payment_source: { card: { security_code: string; number: string } };
        payer: { name: { given_name: string } };
      };
    };
    expect(create.requestHeaders.authorization).toBe(`Bearer ${MASK}`);
    expect(create.requestBody.payment_source.card.security_code).toBe(MASK);
    expect(create.requestBody.payment_source.card.number).toBe(MASK);
    expect(create.requestBody.payer.name.given_name).toBe(REDACTED);
  });

  it("drops request headers the proxy does not forward", () => {
    const token = JSON.parse(fileMatching(session, /requests\/001-/)) as {
      requestHeaders: Record<string, string>;
    };
    expect(Object.keys(token.requestHeaders).sort()).toEqual([
      "authorization",
      "content-type",
    ]);
  });

  it("keeps only PayPal's signature headers on a delivery", () => {
    const webhook = JSON.parse(fileMatching(session, /^webhooks\//)) as {
      headers: Record<string, string>;
      source: string;
    };
    expect(Object.keys(webhook.headers).sort()).toEqual([
      "content-type",
      "paypal-auth-algo",
      "paypal-transmission-id",
    ]);
    expect(webhook.source).toBe("emulator");
  });

  it("keeps a REST path and a link whole while scrubbing them", () => {
    const capture = JSON.parse(fileMatching(session, /requests\/003-/)) as {
      path: string;
    };
    expect(capture.path).toBe(`/v2/checkout/orders/${ORDER_ID}/capture`);
    expect(fileMatching(session, /requests\/002-/)).toContain(
      `https://api.sandbox.paypal.com/v2/checkout/orders/${ORDER_ID}`,
    );
  });

  it("labels every record with its source", () => {
    expect(session.manifest.records.every((r) => r.source === "emulator")).toBe(
      true,
    );
    expect(session.manifest.paypalEmulator).toMatchObject({
      mode: "offline",
      modeLabel: "Local emulator",
      profile: "Test sandbox",
    });
  });
});

describe("the sensitive-key and path-aware rules", () => {
  it.each([
    ["address_line_1", true],
    ["given_name", true],
    ["client_secret", true],
    ["token", true],
    ["token_type", false],
    ["email_address", false],
    ["id", false],
  ])("isSensitiveKey(%s) is %s", (key, sensitive) => {
    expect(isSensitiveKey(key)).toBe(sensitive);
  });

  it("removes a long opaque segment but not a path whose segments add up past it", () => {
    const token = "x".repeat(48);
    expect(scrubPathAware(`/v1/things/${token}/do`)).toBe(
      `/v1/things/${REDACTED}/do`,
    );
    expect(scrubPathAware(`/v2/checkout/orders/${ORDER_ID}/capture`)).toBe(
      `/v2/checkout/orders/${ORDER_ID}/capture`,
    );
  });
});

describe("what the manifest says is missing", () => {
  it("names a record the developer left out, and leaves its file out", () => {
    const session = buildDebugSession(
      sources({ exclude: ["request:log-token"] }),
    );
    const record = session.manifest.records.find(
      (r) => r.key === "request:log-token",
    );
    expect(record?.file).toBeNull();
    expect(session.files.some((f) => f.name.startsWith("requests/001-"))).toBe(
      false,
    );
    expect(session.manifest.omissions).toContainEqual({
      kind: "omitted",
      record: "request:log-token",
      detail: "Left out of this export by the developer.",
    });
  });

  it("names a body the proxy cut short at recording", () => {
    const evidence = checkoutEvidence();
    const session = buildDebugSession(
      sources({
        evidence: {
          ...evidence,
          calls: [
            call({
              id: "log-search",
              method: "GET",
              path: "/v1/reporting/transactions",
              status: 200,
              responseBody: `{"transaction_details": [… [truncated]`,
            }),
          ],
        },
      }),
    );
    expect(session.manifest.omissions).toContainEqual(
      expect.objectContaining({
        kind: "truncated",
        record: "request:log-search",
      }),
    );
  });

  it("names handler attempts that never happened, and why", () => {
    const evidence = checkoutEvidence();
    const session = buildDebugSession(
      sources({
        evidence: {
          ...evidence,
          forwardUrl: null,
          deliveries: [delivery({ id: "WH-QUIET", forwarded: false })],
        },
      }),
    );
    expect(session.manifest.omissions).toContainEqual({
      kind: "unavailable",
      record: "webhook:WH-QUIET",
      detail:
        "No handler attempt: no forwarding target is configured, so PayPal Emulator had nowhere to send it.",
    });
  });

  it("names a resource PayPal Emulator holds no snapshot of", () => {
    const session = buildDebugSession(sources());
    expect(session.manifest.omissions).toContainEqual(
      expect.objectContaining({
        kind: "unavailable",
        record: `resource:capture:${CAPTURE_ID}`,
      }),
    );
  });

  it("cuts a payload over the per-file limit and says how much went", () => {
    const evidence = checkoutEvidence();
    const huge = JSON.stringify({
      id: "WH-HUGE",
      resource: {
        id: CAPTURE_ID,
        note: "lorem ipsum ".repeat(MAX_ENTRY_BYTES / 4),
      },
    });
    const session = buildDebugSession(
      sources({
        evidence: {
          ...evidence,
          deliveries: [delivery({ id: "WH-HUGE", rawBody: huge })],
        },
      }),
    );
    const webhook = session.files.find((f) => f.name.startsWith("webhooks/"));
    expect(webhook?.bytes).toBeLessThanOrEqual(MAX_ENTRY_BYTES);
    expect(webhook?.text).toContain("[truncated by export]");
    expect(session.manifest.omissions).toContainEqual(
      expect.objectContaining({ kind: "truncated", record: "webhook:WH-HUGE" }),
    );
  });

  it("stays inside the archive limit by leaving the newest records out, by name", () => {
    const evidence = checkoutEvidence();
    const deliveries = Array.from({ length: 40 }, (_, index) =>
      delivery({
        id: `WH-${String(index).padStart(2, "0")}`,
        receivedAt: `2026-09-16T09:01:${String(index).padStart(2, "0")}.000Z`,
        rawBody: JSON.stringify({
          id: `WH-${index}`,
          resource: { id: CAPTURE_ID, note: "lorem ipsum ".repeat(5_000) },
        }),
      }),
    );
    const session = buildDebugSession(
      sources({ evidence: { ...evidence, deliveries } }),
    );
    expect(session.totalBytes).toBeLessThanOrEqual(MAX_ARCHIVE_BYTES);
    const limited = session.manifest.omissions.filter(
      (o) => o.kind === "omitted" && o.detail.includes("MiB limit"),
    );
    expect(limited.length).toBeGreaterThan(0);
    // The newest go first: the oldest delivery and the create stay.
    expect(limited.map((o) => o.record)).toContain("webhook:WH-39");
    expect(limited.map((o) => o.record)).not.toContain("webhook:WH-00");
    expect(limited.map((o) => o.record)).not.toContain("request:log-create");
  });

  it("cuts notes over the limit and says so", () => {
    const session = buildDebugSession(
      sources({ notes: "a".repeat(MAX_NOTES_CHARACTERS + 10) }),
    );
    expect(session.manifest.omissions).toContainEqual(
      expect.objectContaining({ kind: "truncated", record: null }),
    );
    expect(file(session, "notes.md").length).toBeLessThan(
      MAX_NOTES_CHARACTERS + 100,
    );
  });

  it("lists every file it holds, with its exact size", () => {
    const session = buildDebugSession(sources());
    const sizes = Object.fromEntries(
      session.files
        .filter((f) => f.name !== "manifest.json")
        .map((f) => [f.name, f.bytes]),
    );
    expect(
      Object.fromEntries(session.manifest.files.map((f) => [f.name, f.bytes])),
    ).toEqual(sizes);
    for (const f of session.files) {
      expect(f.bytes).toBe(Buffer.byteLength(f.text, "utf8"));
    }
  });
});

describe("the error explanations a request file carries", () => {
  /** The emulator's unserved-route body: a 404 that blames an id. */
  const UNSERVED = JSON.stringify({
    name: "RESOURCE_NOT_FOUND",
    message: "No mock handler for POST /v1/payments/payment",
    details: [{ issue: "INVALID_RESOURCE_ID" }],
  });

  function explanationCodes(path: string): string[] {
    const session = buildDebugSession(
      sources({
        evidence: {
          ...checkoutEvidence(),
          calls: [
            call({ id: "log-404", path, status: 404, responseBody: UNSERVED }),
          ],
          deliveries: [],
        },
      }),
    );
    const request = JSON.parse(fileMatching(session, /^requests\/001-/)) as {
      errorExplanations: Array<{ code: string }>;
    };
    return request.errorExplanations.map((e) => e.code);
  }

  it("explains a 404 on a Payments v1 path as that API, not as a bad id (#1032)", () => {
    expect(explanationCodes("/v1/payments/payment")).toEqual(["Payments v1"]);
  });

  it("boundary: the same body on an Orders v2 path keeps the id's explanation", () => {
    expect(explanationCodes(`/v2/checkout/orders/${ORDER_ID}`)).toEqual([
      "INVALID_RESOURCE_ID",
      "RESOURCE_NOT_FOUND",
    ]);
  });
});

describe("the order records are listed and kept in", () => {
  it("follows the trace, so a webhook minted during its capture reads after it", () => {
    /* The emulator mints the delivery while it answers the capture, and the
       proxy logs the call after the answer: the webhook's timestamp is the
       earlier one. */
    const evidence = checkoutEvidence();
    const [first] = evidence.deliveries;
    if (!first) throw new Error("no delivery in the fixture");
    const session = buildDebugSession(
      sources({
        evidence: {
          ...evidence,
          deliveries: [{ ...first, receivedAt: "2026-09-16T09:00:02.900Z" }],
        },
      }),
    );
    const keys = session.manifest.records
      .filter((record) => record.kind !== "resource")
      .map((record) => record.key);
    expect(keys.indexOf("request:log-capture")).toBeLessThan(
      keys.indexOf(`webhook:${first.id}`),
    );
    expect(keys.indexOf("request:log-create")).toBeLessThan(
      keys.indexOf("request:log-capture"),
    );
  });
});

// ─── A cold copy ─────────────────────────────────────────────────────────────

/**
 * Extract a stored (method 0) zip to `dir` from its central directory, and
 * check each entry's CRC with node:zlib. Nothing here comes from PayPal Emulator.
 */
function extract(zip: Buffer, dir: string): string[] {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const names: string[] = [];
  for (let index = 0; index < count; index += 1) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const crc = zip.readUInt32LE(at + 16);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    const localNameLength = zip.readUInt16LE(local + 26);
    const extraLength = zip.readUInt16LE(local + 28);
    const start = local + 30 + localNameLength + extraLength;
    const content = zip.subarray(start, start + size);
    expect(crc32(content), name).toBe(crc);
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
    names.push(name);
    at += 46 + nameLength;
  }
  return names;
}

describe("a cold copy of the archive", () => {
  const dir = mkdtempSync(join(tmpdir(), "paypal-emulator-debug-session-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("opens a create, capture and webhook trace from files alone", () => {
    const session = buildDebugSession(
      sources({ notes: "Order page still says pending." }),
    );
    const zip = zipStore(
      session.files.map((f) => ({
        name: `${session.folder}/${f.name}`,
        text: f.text,
      })),
    );
    writeFileSync(join(dir, "session.zip"), zip);

    // From here on only the bytes on disk are read.
    const names = extract(readFileSync(join(dir, "session.zip")), dir);
    const root = join(dir, session.folder);
    expect(names.every((n) => n.startsWith(`${session.folder}/`))).toBe(true);

    const manifest = JSON.parse(
      readFileSync(join(root, "manifest.json"), "utf8"),
    ) as {
      format: string;
      files: { name: string; bytes: number }[];
      records: { source: EvidenceSource }[];
    };
    expect(manifest.format).toBe("paypal-emulator-debug-session");
    for (const listed of manifest.files) {
      expect(readFileSync(join(root, listed.name)).length, listed.name).toBe(
        listed.bytes,
      );
    }

    const trace = JSON.parse(
      readFileSync(join(root, "trace.json"), "utf8"),
    ) as {
      events: { title: string; file: string | null }[];
    };
    const kinds = trace.events
      .filter((event) => event.file)
      .map((event) => {
        const record = JSON.parse(
          readFileSync(join(root, event.file ?? ""), "utf8"),
        ) as { kind: string; path?: string; eventType?: string };
        return record.kind === "request"
          ? `request ${record.path}`
          : `${record.kind} ${record.eventType}`;
      });
    expect(kinds).toEqual(
      expect.arrayContaining([
        "request /v2/checkout/orders",
        `request /v2/checkout/orders/${ORDER_ID}/capture`,
        "webhook PAYMENT.CAPTURE.COMPLETED",
      ]),
    );

    // The README a cold reader opens first names every file in the folder
    // and the source of every record.
    const readme = readFileSync(join(root, "README.md"), "utf8");
    for (const name of [
      "manifest.json",
      ...manifest.files.map((listed) => listed.name),
    ]) {
      expect(readme, name).toContain(`\`${name}\``);
    }
    for (const record of manifest.records) {
      expect(readme).toContain(EVIDENCE_SOURCE_LABEL[record.source]);
    }
    expect(readFileSync(join(root, "notes.md"), "utf8")).toContain(
      "Order page still says pending.",
    );
  });
});

describe("the README trace table", () => {
  it("keeps a backslash before a pipe inside its cell (#1487)", () => {
    const evidence = checkoutEvidence();
    const session = buildDebugSession(
      sources({
        evidence: {
          ...evidence,
          calls: evidence.calls.map((logged) =>
            logged.id === "log-create"
              ? { ...logged, path: "/v2/checkout/orders?note=a\\|b" }
              : logged,
          ),
        },
      }),
    );
    const row = file(session, "README.md")
      .split("\n")
      .find((line) => line.startsWith("|") && line.includes("note="));
    if (!row) throw new Error("no trace row for the create call");
    /* Markdown splits a row on every pipe no backslash escapes; the escapes
       pair up from the left, so `\\` is a literal backslash. */
    const cells = row
      .slice(1, -1)
      .split(/(?<!\\)((?:\\\\)*)\|/)
      .filter((_, index) => index % 2 === 0);
    expect(cells).toHaveLength(6);
    const request = cells[3]?.trim().replace(/\\(.)/g, "$1");
    expect(request).toBe("POST /v2/checkout/orders?note=a\\|b");
  });
  it("folds a lone carriage return into a space (#1487)", () => {
    const evidence = checkoutEvidence();
    const session = buildDebugSession(
      sources({
        evidence: {
          ...evidence,
          calls: evidence.calls.map((logged) =>
            logged.id === "log-create"
              ? { ...logged, path: "/v2/checkout/orders?note=a\rb" }
              : logged,
          ),
        },
      }),
    );
    const row = file(session, "README.md")
      .split("\n")
      .find((line) => line.startsWith("|") && line.includes("note="));
    if (!row) throw new Error("no trace row for the create call");
    expect(row).not.toContain("\r");
    expect(row).toContain("note=a b");
  });
});
