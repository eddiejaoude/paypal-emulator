import { describe, expect, it } from "vitest";
import {
  CASSETTE_MISS_NAME,
  CASSETTE_MODES,
  NORMALISED_TIME,
  cassetteFileName,
  cassetteKey,
  cassetteMissBody,
  indexEntries,
  isCassetteFileName,
  isCassetteMode,
  normaliseBody,
  stableStringify,
} from "@/lib/cassette";
import type { CassetteEntry } from "@/lib/cassette";

/**
 * The match key decides whether a replay is a hit, so every rule it applies is
 * a promise about which two requests are "the same call". These are those
 * rules: what is normalised (serialisation order, query order, the clock) and —
 * more important — what is NOT (ids, amounts, any field the caller chose).
 */

describe("stableStringify", () => {
  it("sorts object keys at every depth", () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(
      '{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}',
    );
  });

  it("keeps array order — purchase_units[0] is not purchase_units[1]", () => {
    expect(stableStringify([{ a: 1 }, { a: 2 }])).not.toBe(
      stableStringify([{ a: 2 }, { a: 1 }]),
    );
  });

  it("drops undefined members, as JSON.stringify does", () => {
    expect(stableStringify({ a: 1, b: undefined })).toBe('{"a":1}');
  });
});

describe("normaliseBody", () => {
  it("makes two serialisations of one JSON body identical", () => {
    const a = '{"intent":"CAPTURE","amount":{"value":"10.00"}}';
    const b = '{"amount":{"value":"10.00"},"intent":"CAPTURE"}';
    expect(normaliseBody(a, "application/json")).toBe(
      normaliseBody(b, "application/json"),
    );
  });

  it("normalises the clock fields a client stamps per run", () => {
    expect(
      normaliseBody(
        '{"create_time":"2026-03-17T14:23:45Z","id":"ORD-1"}',
        "application/json",
      ),
    ).toBe(`{"create_time":"${NORMALISED_TIME}","id":"ORD-1"}`);
  });

  it("normalises a clock field at any depth", () => {
    expect(
      normaliseBody(
        '{"webhook_event":{"update_time":"2026-03-17T14:23:45.123Z"}}',
        "application/json",
      ),
    ).toContain(NORMALISED_TIME);
  });

  it("keeps a time the CALLER chose — start_time is not the clock", () => {
    const body = '{"start_time":"2026-04-01T00:00:00Z"}';
    expect(normaliseBody(body, "application/json")).toContain("2026-04-01");
  });

  it("keeps a clock KEY whose value is not a timestamp", () => {
    // `create_time: "soon"` is data, not an instant PayPal Emulator may flatten.
    expect(normaliseBody('{"create_time":"soon"}', "application/json")).toBe(
      '{"create_time":"soon"}',
    );
  });

  it("boundary: keeps an instant under a key every object inherits", () => {
    // CLOCK_KEYS is an object literal, so a bare index found Object's own
    // members and flattened these as clock fields (#719).
    const body =
      '{"__proto__":"2026-03-17T14:23:45Z",' +
      '"constructor":"2026-03-17T14:23:45Z",' +
      '"hasOwnProperty":"2026-03-17T14:23:45Z",' +
      '"toString":"2026-03-17T14:23:45Z"}';
    expect(normaliseBody(body, "application/json")).toBe(body);
  });

  it("boundary: keeps a __proto__ field as data, so it stays in the key", () => {
    // The copy assigned `out[k] = …`, which hit Object.prototype's setter:
    // the field vanished and these two bodies shared one key (#777).
    const a = normaliseBody('{"__proto__":"a","id":"1"}', "application/json");
    const b = normaliseBody('{"__proto__":"b","id":"1"}', "application/json");
    expect(a).toBe('{"__proto__":"a","id":"1"}');
    expect(b).toBe('{"__proto__":"b","id":"1"}');
    expect(cassetteKey({ method: "POST", path: "/v1/x", bodyKey: a })).not.toBe(
      cassetteKey({ method: "POST", path: "/v1/x", bodyKey: b }),
    );
  });

  it("boundary: keeps an object-valued __proto__ as data, never as a prototype", () => {
    const body =
      '{"__proto__":{"polluted":"yes","create_time":"2026-03-17T14:23:45Z"},' +
      '"id":"1"}';
    expect(normaliseBody(body, "application/json")).toBe(
      `{"__proto__":{"create_time":"${NORMALISED_TIME}","polluted":"yes"},"id":"1"}`,
    );
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
  });

  it("keeps ids — a capture of order A is not a capture of order B", () => {
    expect(normaliseBody('{"id":"ORD-1"}', "application/json")).not.toBe(
      normaliseBody('{"id":"ORD-2"}', "application/json"),
    );
  });

  it("sorts form pairs and keeps their values", () => {
    expect(
      normaliseBody(
        "scope=x&grant_type=client_credentials",
        "application/x-www-form-urlencoded",
      ),
    ).toBe("grant_type=client_credentials&scope=x");
  });

  it("treats a +json suffix type as JSON", () => {
    expect(normaliseBody('{"b":1,"a":2}', "application/merge-patch+json")).toBe(
      '{"a":2,"b":1}',
    );
  });

  it("falls back to trimmed text when JSON will not parse", () => {
    expect(normaliseBody(' {"broken": ', "application/json")).toBe(
      '{"broken":',
    );
  });

  it("passes other text through, trimmed", () => {
    expect(normaliseBody("  hello  ", "text/plain")).toBe("hello");
    expect(normaliseBody("", "application/json")).toBe("");
  });
});

describe("cassetteKey", () => {
  it("reads as method, path and body", () => {
    expect(
      cassetteKey({
        method: "post",
        path: "v2/checkout/orders",
        bodyKey: '{"a":1}',
      }),
    ).toBe('POST /v2/checkout/orders {"a":1}');
  });

  it("sorts query parameters but keeps their values", () => {
    expect(cassetteKey({ method: "GET", path: "/v1/x?b=2&a=1" })).toBe(
      "GET /v1/x?a=1&b=2",
    );
    expect(cassetteKey({ method: "GET", path: "/v1/x?a=1" })).not.toBe(
      cassetteKey({ method: "GET", path: "/v1/x?a=2" }),
    );
  });

  it("distinguishes methods on one path", () => {
    expect(cassetteKey({ method: "GET", path: "/v1/x" })).not.toBe(
      cassetteKey({ method: "DELETE", path: "/v1/x" }),
    );
  });

  it("leaves a bodiless request with no trailing space", () => {
    expect(cassetteKey({ method: "GET", path: "/v1/x" })).toBe("GET /v1/x");
  });
});

describe("the file format", () => {
  it("names a cassette after the instant it started, filesystem-safe", () => {
    const name = cassetteFileName(new Date("2026-03-17T14:23:45.123Z"));
    expect(name).toBe("2026-03-17T14-23-45-123Z.json");
    expect(isCassetteFileName(name)).toBe(true);
  });

  it("refuses a name that is not one it writes", () => {
    expect(isCassetteFileName("../../state.json")).toBe(false);
    expect(isCassetteFileName("session.json.bak")).toBe(false);
    expect(isCassetteFileName("notes.txt")).toBe(false);
  });

  // #283 item 3 replaced the "one entry per key, last take wins" contract this
  // test used to pin ("lets a later recording supersede an earlier take of the
  // same call", which asserted index.get(key).body === "new"). A key now
  // carries its recorded sequence, so what is pinned instead is the order
  // replay will walk: takes within one file accumulate, and a later FILE
  // replaces an earlier file's sequence rather than queueing behind it, which
  // is how "later file wins for the first entry" survives the change.
  const entry = (body: string): CassetteEntry => ({
    key: "POST /v2/checkout/orders",
    method: "POST",
    path: "/v2/checkout/orders",
    status: 201,
    headers: {},
    body,
    encoding: "utf8",
    recordedAt: "2026-03-17T14:23:45.000Z",
  });

  const file = (...bodies: string[]) => ({
    version: 1,
    createdAt: "",
    environment: "sandbox" as const,
    entries: bodies.map(entry),
  });

  it.each([
    {
      name: "keeps the takes of one call in the order the session recorded them",
      files: [file("pending", "pending", "completed")],
      takes: ["pending", "pending", "completed"],
    },
    {
      name: "lets a later cassette replace an earlier take of the same call",
      files: [file("old", "older still"), file("new")],
      takes: ["new"],
    },
    {
      name: "boundary: a cassette with no entries adds no key to replay from",
      files: [file()],
      takes: undefined,
    },
  ])("$name", ({ files, takes }) => {
    const index = indexEntries(files);
    expect(index.get("POST /v2/checkout/orders")?.map((e) => e.body)).toEqual(
      takes,
    );
  });
});

describe("the mode vocabulary and the miss error", () => {
  it("accepts exactly off, record and replay", () => {
    expect([...CASSETTE_MODES]).toEqual(["off", "record", "replay"]);
    expect(isCassetteMode("replay")).toBe(true);
    expect(isCassetteMode("Replay")).toBe(false);
    expect(isCassetteMode("")).toBe(false);
  });

  it("reports the unmatched key in the documented shape", () => {
    const body = cassetteMissBody({
      method: "POST",
      path: "/v2/checkout/orders",
      key: "POST /v2/checkout/orders {}",
    });
    expect(body.name).toBe(CASSETTE_MISS_NAME);
    expect(body.message).toContain("POST /v2/checkout/orders");
    expect(body.details).toEqual([
      {
        issue: "CASSETTE_MISS",
        field: "key",
        value: "POST /v2/checkout/orders {}",
      },
    ]);
  });
});
