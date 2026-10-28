/**
 * Emulator drift detection, fed synthetic sandbox/emulator pairs.
 *
 * The drift diff is the deliverable of the whole contract suite: whoever runs
 * it against sandbox will not be the person who wrote the emulator handler,
 * so a difference has to arrive as "this surface, this field, these values".
 * These tests assert exactly that, on a hand-built pair per rule — the one
 * part of the suite that CANNOT be exercised by a credentialed run, because a
 * healthy emulator produces no diff to look at.
 */
import { describe, expect, it } from "vitest";
import { assertNoDrift, formatDrift } from "../contract/support/drift";
import {
  driftEntries,
  normaliseExchange,
  normaliseForPrinting,
  staleKnownDrift,
} from "@/lib/emulator/contract-drift";
import type { KnownDrift } from "@/lib/emulator/contract-drift";
import { extractDebugId } from "../contract/support/exchange";
import type { ContractExchange } from "../contract/support/exchange";

function exchange(
  surface: "sandbox" | "emulator",
  status: number,
  body: unknown,
): ContractExchange {
  return {
    surface,
    method: "POST",
    path: "/v1/billing/plans",
    status,
    body,
    debugId: surface === "sandbox" ? "8a4f2c1de9b07" : null,
    requestId: "emulator-contract-abc-1-plan-create",
    requestHeaders: {
      authorization: "Bearer ••••••••",
      "paypal-request-id": "emulator-contract-abc-1-plan-create",
    },
  };
}

const SANDBOX_VALIDATION = {
  name: "VALIDATION_ERROR",
  message: "The requested action could not be performed.",
  debug_id: "8a4f2c1de9b07",
  details: [
    {
      field: "/billing_cycles",
      location: "body",
      issue: "MISSING_REQUIRED_PARAMETER",
      description: "A required field is missing.",
    },
  ],
  links: [{ href: "https://developer.paypal.com/x", rel: "information_link" }],
};

describe("normaliseExchange", () => {
  it("projects the five surfaces an integration branches on", () => {
    expect(
      normaliseExchange(exchange("sandbox", 400, SANDBOX_VALIDATION)),
    ).toEqual({
      status: 400,
      keyPaths: [
        "debug_id",
        "details",
        "details[]",
        "details[].description",
        "details[].field",
        "details[].issue",
        "details[].location",
        "links",
        "links[]",
        "links[].href",
        "links[].rel",
        "message",
        "name",
      ],
      errorName: "VALIDATION_ERROR",
      issues: ["field=/billing_cycles issue=MISSING_REQUIRED_PARAMETER"],
      links: ["information_link GET"],
    });
  });

  it("reaches the nested fields the emulator's drift actually lives in", () => {
    const order = normaliseExchange(
      exchange("sandbox", 201, {
        id: "ORD-1",
        purchase_units: [
          {
            amount: { currency_code: "USD", value: "10.00" },
            payee: { merchant_id: "MERCHANT1" },
          },
        ],
      }),
    );
    // A top-level-only projection saw "id, purchase_units" and reported no
    // drift when the emulator omitted the payee or the breakdown.
    expect(order.keyPaths).toContain("purchase_units[].amount.currency_code");
    expect(order.keyPaths).toContain("purchase_units[].payee.merchant_id");
  });

  it("unions array elements, so list length is not drift", () => {
    const one = normaliseExchange(
      exchange("sandbox", 200, { plans: [{ id: "P-1", status: "ACTIVE" }] }),
    );
    const three = normaliseExchange(
      exchange("emulator", 200, {
        plans: [
          { id: "P-2" },
          { status: "ACTIVE" },
          { id: "P-3", status: "ACTIVE" },
        ],
      }),
    );
    expect(one.keyPaths).toEqual(three.keyPaths);
  });

  it("reads link sets order-insensitively", () => {
    const first = normaliseExchange(
      exchange("sandbox", 201, {
        links: [
          { rel: "approve", method: "GET" },
          { rel: "self", method: "GET" },
        ],
      }),
    );
    const second = normaliseExchange(
      exchange("emulator", 201, {
        links: [
          { rel: "self", method: "GET" },
          { rel: "approve", method: "GET" },
        ],
      }),
    );
    expect(first.links).toEqual(second.links);
  });

  it("does not mistake a resource's own name field for an error", () => {
    // A catalog product carries `name`; it is not an error envelope, and
    // reporting `error.name` drift for one would be noise on every run.
    const product = normaliseExchange(
      exchange("sandbox", 201, {
        id: "PROD-1",
        name: "emulator-contract-x",
      }),
    );
    expect(product.errorName).toBeNull();
  });

  it("survives an empty body and a bare array body", () => {
    expect(normaliseExchange(exchange("sandbox", 204, null)).keyPaths).toEqual(
      [],
    );
    expect(
      normaliseExchange(exchange("sandbox", 200, [{ id: "P-1" }])).keyPaths,
    ).toEqual(["[]", "[].id"]);
  });
});

describe("driftEntries", () => {
  it("finds nothing when the two surfaces agree", () => {
    expect(
      driftEntries(
        exchange("sandbox", 400, SANDBOX_VALIDATION),
        exchange("emulator", 400, {
          ...SANDBOX_VALIDATION,
          // Ids, messages and hrefs differ by construction and are not
          // compared; only the projection is.
          debug_id: "mock-ABC123",
          message: "Request is not well-formed.",
          links: [
            { href: "https://example.invalid/y", rel: "information_link" },
          ],
        }),
      ),
    ).toEqual([]);
  });

  it("names the field, and which surface said what", () => {
    const entries = driftEntries(
      exchange("sandbox", 400, SANDBOX_VALIDATION),
      exchange("emulator", 422, {
        name: "UNPROCESSABLE_ENTITY",
        message: "…",
        details: [{ issue: "INVALID_PARAMETER_VALUE", description: "…" }],
        links: [],
      }),
    );
    const fields = entries.map((entry) => entry.field);
    expect(fields).toEqual([
      "status",
      "error.name",
      "error.details",
      "links",
      "keyPaths",
    ]);

    const status = entries.find((entry) => entry.field === "status");
    expect(status?.sandbox).toBe("400");
    expect(status?.emulator).toBe("422");

    const name = entries.find((entry) => entry.field === "error.name");
    expect(name?.sandbox).toBe("VALIDATION_ERROR");
    expect(name?.emulator).toBe("UNPROCESSABLE_ENTITY");

    const details = entries.find((entry) => entry.field === "error.details");
    expect(details?.sandbox).toContain(
      "field=/billing_cycles issue=MISSING_REQUIRED_PARAMETER",
    );
    expect(details?.emulator).toContain("issue=INVALID_PARAMETER_VALUE");

    expect(entries.every((entry) => !entry.known)).toBe(true);
  });

  it("marks a difference the step declared, and carries its reason", () => {
    const entries = driftEntries(
      exchange("sandbox", 400, SANDBOX_VALIDATION),
      exchange("emulator", 400, {
        ...SANDBOX_VALIDATION,
        name: "INVALID_REQUEST",
      }),
      [
        {
          field: "error.name",
          sandbox: "VALIDATION_ERROR",
          emulator: "INVALID_REQUEST",
          note: "the emulator names every 400 the same",
        },
      ],
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.known).toBe(true);
    expect(entries[0]?.note).toBe("the emulator names every 400 the same");
  });

  // #318: an entry is anchored to the difference it was written about. Before,
  // an entry on a field absorbed whatever that field reported next, so an
  // answer that moved after the entry was recorded read as known.
  describe("a declared field whose difference has moved", () => {
    const LINKS_RECORDED: KnownDrift = {
      field: "links",
      sandbox: "only sandbox: (nothing extra)",
      emulator: "only emulator: information_link GET",
      note: "sandbox omits the link on a deserialisation refusal",
    };
    const sandboxNoLinks = exchange("sandbox", 400, {
      ...SANDBOX_VALIDATION,
      links: [],
    });

    it("is known while both values are the recorded ones", () => {
      const [entry, ...rest] = driftEntries(
        sandboxNoLinks,
        exchange("emulator", 400, SANDBOX_VALIDATION),
        [LINKS_RECORDED],
      ).filter((one) => one.field === "links");
      expect(rest).toEqual([]);
      expect(entry?.known).toBe(true);
      expect(entry?.recorded).toBeUndefined();
    });

    it.each([
      {
        boundary: "the emulator's side changed, sandbox's did not",
        emulatorLinks: [
          { href: "https://example.invalid/y", rel: "information_link" },
          { href: "https://example.invalid/z", rel: "self" },
        ],
      },
      {
        boundary: "sandbox's side changed, the emulator's did not",
        emulatorLinks: [
          { href: "https://example.invalid/y", rel: "information_link" },
        ],
        sandboxLinks: [{ href: "https://example.invalid/z", rel: "up" }],
      },
    ])("is NEW when $boundary", ({ emulatorLinks, sandboxLinks }) => {
      const entries = driftEntries(
        sandboxLinks === undefined
          ? sandboxNoLinks
          : exchange("sandbox", 400, {
              ...SANDBOX_VALIDATION,
              links: sandboxLinks,
            }),
        exchange("emulator", 400, {
          ...SANDBOX_VALIDATION,
          links: emulatorLinks,
        }),
        [LINKS_RECORDED],
      );
      const links = entries.find((one) => one.field === "links");
      expect(links?.known).toBe(false);
      expect(links?.note).toBeUndefined();
      // The entry it was compared against, so the failure can show both.
      expect(links?.recorded).toEqual(LINKS_RECORDED);
    });

    it("fails the step and prints what was recorded beside what arrived", () => {
      const emulatorMoved = exchange("emulator", 400, {
        ...SANDBOX_VALIDATION,
        links: [
          { href: "https://example.invalid/y", rel: "information_link" },
          { href: "https://example.invalid/z", rel: "self" },
        ],
      });
      const fail = () =>
        assertNoDrift(
          "Billing → patch a plan",
          [LINKS_RECORDED],
          sandboxNoLinks,
          emulatorMoved,
        );
      expect(fail).toThrow(/Emulator drift/);
      expect(fail).toThrow(
        /emulator: only emulator: information_link GET, self GET/,
      );
      expect(fail).toThrow(
        /recorded emulator: only emulator: information_link GET\n/,
      );
    });
  });

  it("reports a link the emulator offers and PayPal does not", () => {
    const entries = driftEntries(
      exchange("sandbox", 201, {
        links: [{ rel: "self", method: "GET" }],
      }),
      exchange("emulator", 201, {
        links: [
          { rel: "self", method: "GET" },
          { rel: "capture", method: "POST" },
        ],
      }),
    );
    const links = entries.find((entry) => entry.field === "links");
    expect(links?.emulator).toContain("capture POST");
    expect(links?.sandbox).toContain("nothing extra");
  });

  it("reports a nested field PayPal sends and the emulator omits", () => {
    const entries = driftEntries(
      exchange("sandbox", 201, {
        purchase_units: [{ amount: { currency_code: "USD" }, payee: {} }],
      }),
      exchange("emulator", 201, {
        purchase_units: [{ amount: { currency_code: "USD" } }],
      }),
    );
    const paths = entries.find((entry) => entry.field === "keyPaths");
    expect(paths?.sandbox).toContain("purchase_units[].payee");
    expect(paths?.emulator).toContain("nothing extra");
  });
});

describe("staleKnownDrift", () => {
  const NAME_RECORDED: KnownDrift = {
    field: "error.name",
    sandbox: "VALIDATION_ERROR",
    emulator: "INVALID_REQUEST",
    note: "recorded when they differed",
  };

  it("names a declared difference that no longer happens", () => {
    const agreeing = driftEntries(
      exchange("sandbox", 400, SANDBOX_VALIDATION),
      exchange("emulator", 400, SANDBOX_VALIDATION),
    );
    expect(agreeing).toEqual([]);
    // The emulator was fixed (or PayPal moved): the entry has to come out,
    // or it goes on telling the next reader the surfaces disagree.
    expect(staleKnownDrift(agreeing, [NAME_RECORDED])).toEqual(["error.name"]);
  });

  it("is empty while the difference is still there", () => {
    const entries = driftEntries(
      exchange("sandbox", 400, SANDBOX_VALIDATION),
      exchange("emulator", 400, {
        ...SANDBOX_VALIDATION,
        name: "INVALID_REQUEST",
      }),
      [NAME_RECORDED],
    );
    expect(staleKnownDrift(entries, [NAME_RECORDED])).toEqual([]);
  });

  it("names an entry whose field still differs, but differently", () => {
    const entries = driftEntries(
      exchange("sandbox", 400, SANDBOX_VALIDATION),
      exchange("emulator", 400, {
        ...SANDBOX_VALIDATION,
        name: "UNPROCESSABLE_ENTITY",
      }),
      [NAME_RECORDED],
    );
    expect(staleKnownDrift(entries, [NAME_RECORDED])).toEqual(["error.name"]);
  });
});

describe("formatDrift", () => {
  const message = formatDrift(
    "Catalog → create a plan with no billing_cycles",
    exchange("sandbox", 400, SANDBOX_VALIDATION),
    exchange("emulator", 422, {
      name: "UNPROCESSABLE_ENTITY",
      message: "…",
      details: [{ issue: "INVALID_PARAMETER_VALUE", description: "…" }],
      access_token: "A21AAsecretthatmustnotbeprinted00000000000000000000",
    }),
    driftEntries(
      exchange("sandbox", 400, SANDBOX_VALIDATION),
      exchange("emulator", 422, {
        name: "UNPROCESSABLE_ENTITY",
        message: "…",
        details: [{ issue: "INVALID_PARAMETER_VALUE", description: "…" }],
      }),
    ),
  );

  it("names the step, both surfaces and PayPal's debug id", () => {
    expect(message).toContain("Catalog → create a plan with no billing_cycles");
    expect(message).toContain("sandbox  → 400");
    expect(message).toContain("emulator → 422");
    expect(message).toContain("paypal debug id 8a4f2c1de9b07");
  });

  it("prints the request that produced it, credentials masked", () => {
    // Half of what a PayPal support ticket asks for is what was sent.
    expect(message).toContain("POST /v1/billing/plans");
    expect(message).toContain("authorization=Bearer ••••••••");
    expect(message).toContain(
      "paypal-request-id=emulator-contract-abc-1-plan-create",
    );
  });

  it("names every differing field with both values", () => {
    expect(message).toContain("error.name");
    expect(message).toContain("VALIDATION_ERROR");
    expect(message).toContain("UNPROCESSABLE_ENTITY");
  });

  it("says what to do about it", () => {
    expect(message).toContain("lib/emulator");
    expect(message).toContain("knownDrift");
  });

  it("redacts the bodies it prints", () => {
    expect(message).not.toContain("A21AAsecretthatmustnotbeprinted");
  });
});

describe("normaliseForPrinting", () => {
  it("replaces what differs by construction and keeps every key", () => {
    expect(
      normaliseForPrinting({
        id: "1AB23456CD789012E",
        plan_id: "P-5ML4271244454362WXNWU5NQ",
        create_time: "2026-09-05T10:00:00Z",
        update_time: "2026-09-05T10:00:00.123+02:00",
        debug_id: "8a4f2c1de9b07",
        status: "APPROVAL_PENDING",
        amount: { value: "10.00", currency_code: "USD" },
        links: [{ href: "https://api-m.sandbox.paypal.com/v1/x", rel: "self" }],
      }),
    ).toEqual({
      id: "<id>",
      plan_id: "<id>",
      create_time: "<time>",
      update_time: "<time>",
      debug_id: "<debug-id>",
      // Not normalised: these are the values a reader is comparing.
      status: "APPROVAL_PENDING",
      amount: { value: "10.00", currency_code: "USD" },
      links: [{ href: "<url>", rel: "self" }],
    });
  });
});

describe("extractDebugId", () => {
  it("prefers the header PayPal's support tooling indexes", () => {
    expect(
      extractDebugId(new Headers({ "paypal-debug-id": "from-header" }), {
        debug_id: "from-body",
      }),
    ).toBe("from-header");
  });

  it("falls back to the error envelope, which is where the emulator puts it", () => {
    expect(extractDebugId(new Headers(), { debug_id: "mock-ABC123" })).toBe(
      "mock-ABC123",
    );
  });

  it("is null when neither carries one, rather than a fake id", () => {
    expect(extractDebugId(new Headers(), { status: "CREATED" })).toBeNull();
    expect(extractDebugId({}, null)).toBeNull();
  });
});

/**
 * What a GREEN credentialed run leaves behind.
 *
 * This is the half of the suite that cannot be checked by running it: a
 * credentialed run needs credentials, and the interesting case is the one
 * where nothing fails, so nobody reads its output looking for a bug. The
 * `knownDrift` entry on the capture endpoint's negative-amount step was
 * written to collect one datum, sandbox's own `field` for
 * INVALID_CAPTURE_AMOUNT, which the emulator cannot invent, and a reporter
 * that printed only the field NAMES would have dropped it while looking like
 * it worked (#228 review). Printing the values is how it arrived: the run for
 * #318 measured `/amount/value`, and the emulator emits that pair since #611.
 * The pair stays the fixture here because it is the case this reporter was
 * built for.
 */
describe("assertNoDrift", () => {
  /** The measured capture-endpoint pair: sandbox sends one detail more. */
  const CAPTURE_AMOUNT: KnownDrift[] = [
    {
      field: "error.details",
      sandbox: "only sandbox: field=/amount/value issue=INVALID_CAPTURE_AMOUNT",
      emulator: "only emulator: (nothing extra)",
      note: "Measured (#318); the emulator emits it in #611.",
    },
  ];
  const sandboxAnswer = exchange("sandbox", 400, {
    name: "VALIDATION_ERROR",
    message: "…",
    details: [
      { field: "/amount/value", issue: "INVALID_PARAMETER_VALUE" },
      { field: "/amount/value", issue: "INVALID_CAPTURE_AMOUNT" },
    ],
  });
  const emulatorAnswer = exchange("emulator", 400, {
    name: "VALIDATION_ERROR",
    message: "…",
    details: [{ field: "/amount/value", issue: "INVALID_PARAMETER_VALUE" }],
  });

  function record(
    known: KnownDrift[],
    sandboxSide = sandboxAnswer,
    emulatorSide = emulatorAnswer,
  ): string[] {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      assertNoDrift("Billing → capture", known, sandboxSide, emulatorSide);
    } finally {
      console.warn = original;
    }
    return warnings;
  }

  it("prints the VALUES of a known difference, not just the field name", () => {
    const [warning] = record(CAPTURE_AMOUNT);
    expect(warning).toBeDefined();
    expect(warning).toContain("Billing → capture");
    expect(warning).toContain("error.details");
    // The datum the entry was written to collect, from sandbox's side.
    expect(warning).toContain("INVALID_CAPTURE_AMOUNT");
    expect(warning).toContain(
      "field=/amount/value issue=INVALID_CAPTURE_AMOUNT",
    );
    // And which surface it came from, or it cannot be acted on.
    expect(warning).toContain("sandbox");
    expect(warning).toContain("emulator");
    expect(warning).toContain(
      "Measured (#318); the emulator emits it in #611.",
    );
  });

  it("says nothing when the surfaces agree", () => {
    expect(record([], emulatorAnswer, emulatorAnswer)).toEqual([]);
  });

  it("fails on an undeclared difference, with the full diff", () => {
    expect(() => record([])).toThrow(/Emulator drift/);
    expect(() => record([])).toThrow(/INVALID_CAPTURE_AMOUNT/);
  });

  it("fails on a declared difference that no longer happens", () => {
    expect(() =>
      record(
        [
          {
            field: "links",
            sandbox: "only sandbox: (nothing extra)",
            emulator: "only emulator: information_link GET",
            note: "long since fixed",
          },
        ],
        emulatorAnswer,
        emulatorAnswer,
      ),
    ).toThrow(/now AGREE on links/);
  });
});
