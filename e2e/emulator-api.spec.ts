import { test, expect } from "./support/coverage-fixture";
import {
  MOCK,
  approveOrder,
  authed,
  capture,
  createOrder,
  createSubscription,
  mintToken,
} from "./support/api";
import { SAMPLE_PLANS } from "@/lib/sample-ids";
import { at } from "@/tests/support/at";

/**
 * The PayPal API emulator's contract — the create → approve → capture →
 * refund lifecycle, the OAuth gate in front of all of it, and the real-API
 * error shapes it deliberately reproduces (401 AUTHENTICATION_FAILURE, 400
 * INVALID_REQUEST, 422 ORDER_NOT_APPROVED and friends).
 *
 * @route /api/mock/[...path]
 */

const BASIC = Buffer.from("any-client:any-secret").toString("base64");

interface ErrorBody {
  name: string;
  message: string;
  debug_id: string;
  details?: Array<{
    field?: string;
    value?: string;
    location?: string;
    issue: string;
    description?: string;
  }>;
  links?: Array<{ href: string; rel: string; method?: string }>;
}

/** Every 400 the emulator emits carries the same envelope. */
async function expectInvalidRequest(
  res: { status(): number; json(): Promise<unknown> },
  fields: Array<[field: string, issue: string]>,
): Promise<ErrorBody> {
  expect(res.status()).toBe(400);
  const body = (await res.json()) as ErrorBody;
  expect(body.name).toBe("INVALID_REQUEST");
  expect(body.message).toBe(
    "Request is not well-formed, syntactically incorrect, or violates schema.",
  );
  expect(body.debug_id).toBeTruthy();
  expect(at(body.links ?? [], 0).rel).toBe("information_link");
  for (const [field, issue] of fields) {
    expect(
      body.details?.find((d) => d.field === field),
      `${field} → ${issue}`,
    ).toMatchObject({ field, location: "body", issue });
  }
  return body;
}

test.describe("PayPal API emulator — OAuth", () => {
  test("token endpoint issues a bearer token", async ({ request }) => {
    const res = await request.post(`${MOCK}/v1/oauth2/token`, {
      headers: { Authorization: `Basic ${BASIC}` },
      form: { grant_type: "client_credentials" },
    });
    expect(res.status()).toBe(200);
    const body = (await res.json()) as {
      access_token: string;
      token_type: string;
      expires_in: number;
    };
    expect(body.access_token).toBeTruthy();
    expect(body.token_type).toBe("Bearer");
    expect(body.expires_in).toBe(32400);
  });

  test("token endpoint refuses a missing Basic header and a wrong grant type", async ({
    request,
  }) => {
    const noBasic = await request.post(`${MOCK}/v1/oauth2/token`, {
      form: { grant_type: "client_credentials" },
    });
    expect(noBasic.status()).toBe(401);
    expect((await noBasic.json()) as { error: string }).toMatchObject({
      error: "invalid_client",
    });

    const wrongGrant = await request.post(`${MOCK}/v1/oauth2/token`, {
      headers: { Authorization: `Basic ${BASIC}` },
      // authorization_code is Log in with PayPal's now (#983); the refresh
      // grant is the one the emulator does not serve.
      form: { grant_type: "refresh_token" },
    });
    expect(wrongGrant.status()).toBe(400);
    expect((await wrongGrant.json()) as { error: string }).toMatchObject({
      error: "unsupported_grant_type",
    });

    const noGrant = await request.post(`${MOCK}/v1/oauth2/token`, {
      headers: { Authorization: `Basic ${BASIC}` },
      form: {},
    });
    expect(noGrant.status()).toBe(400);
    expect((await noGrant.json()) as { error: string }).toMatchObject({
      error: "invalid_request",
    });
  });

  test("every other endpoint 401s without a token PayPal issued", async ({
    request,
  }) => {
    // No Authorization header at all: PayPal's REST envelope, and it carries
    // no debug id — the gateway answers before the REST layer (issue #218).
    const expectMissingHeader = async (res: {
      status(): number;
      json(): Promise<unknown>;
    }) => {
      expect(res.status()).toBe(401);
      const body = (await res.json()) as ErrorBody;
      expect(body.name).toBe("AUTHENTICATION_FAILURE");
      expect(body.message).toBe(
        "Authentication failed due to invalid authentication credentials or a missing Authorization header.",
      );
      expect(body.debug_id).toBeUndefined();
      expect(at(body.links ?? [], 0).rel).toBe("information_link");
    };

    // A bearer token PayPal never minted is refused in OAuth 2.0's format
    // instead — a client that only reads `name` finds nothing, which is the
    // shape sandbox really answers.
    const expectInvalidToken = async (res: {
      status(): number;
      json(): Promise<unknown>;
    }) => {
      expect(res.status()).toBe(401);
      expect(await res.json()).toEqual({
        error: "invalid_token",
        error_description: "The token passed in was not found in the system",
      });
    };

    // No header at all
    await expectMissingHeader(
      await request.post(`${MOCK}/v2/checkout/orders`, {
        data: {
          intent: "CAPTURE",
          purchase_units: [{ amount: { currency_code: "USD", value: "5.00" } }],
        },
      }),
    );
    // A token this emulator never minted
    await expectInvalidToken(
      await request.get(`${MOCK}/v1/billing/plans`, {
        headers: { Authorization: "Bearer A21AA-MADE-UP-TOKEN" },
      }),
    );
    // A token that has expired — indistinguishable from an unknown one, which
    // is exactly how PayPal treats it.
    const expired = await mintToken(request, { expiresIn: 0 });
    await expectInvalidToken(
      await request.get(`${MOCK}/v1/billing/plans`, {
        headers: { Authorization: `Bearer ${expired}` },
      }),
    );
    // Client credentials sent to a REST path instead of the token endpoint.
    expect(
      await (
        await request.get(`${MOCK}/v1/billing/plans`, {
          headers: { Authorization: "Basic Y2xpZW50OnNlY3JldA==" },
        })
      ).json(),
    ).toEqual({
      error: "invalid_client",
      error_description: "Client Authentication failed",
    });
    // Reads are authenticated too, and so are the routes that 404
    await expectMissingHeader(
      await request.get(`${MOCK}/v1/catalogs/products`),
    );
    await expectMissingHeader(
      await request.post(`${MOCK}/v9/not/a/real/thing`),
    );
  });

  test("the buyer approval link needs no token — the buyer has no credentials", async ({
    request,
  }) => {
    const order = await createOrder(request, { amount: "12.00" });
    await approveOrder(request, order.id);
  });
});

test.describe("PayPal API emulator", () => {
  test("create returns CREATED with self/approve/capture links", async ({
    request,
  }) => {
    const order = await createOrder(request);
    expect(order.status).toBe("CREATED");
    expect(order.id).toMatch(/^ORD-/);
    const rels = (order.links ?? []).map((l) => l.rel);
    expect(rels).toEqual(
      expect.arrayContaining(["self", "approve", "capture"]),
    );
  });

  test("capturing an unapproved order fails with 422 ORDER_NOT_APPROVED", async ({
    request,
  }) => {
    const order = await createOrder(request);
    const res = await capture(request, order.id);
    expect(res.status()).toBe(422);
    const body = (await res.json()) as ErrorBody;
    expect(body.name).toBe("UNPROCESSABLE_ENTITY");
    expect(at(body.details ?? [], 0).issue).toBe("ORDER_NOT_APPROVED");
    expect(at(body.links ?? [], 0).rel).toBe("information_link");
  });

  test("approve → capture completes and issues a deterministic capture id", async ({
    request,
  }) => {
    const order = await createOrder(request, { amount: "42.00" });
    await approveOrder(request, order.id);

    const res = await capture(request, order.id);
    expect(res.status()).toBe(201);
    const body = (await res.json()) as {
      status: string;
      purchase_units: Array<{
        payments: { captures: Array<{ id: string; status: string }> };
      }>;
    };
    expect(body.status).toBe("COMPLETED");
    const captured = at(at(body.purchase_units, 0).payments.captures, 0);
    expect(captured.status).toBe("COMPLETED");
    // ORD-X → CAP-X so the refund endpoint can resolve it
    expect(captured.id).toBe(order.id.replace(/^ORD-/, "CAP-"));
  });

  test("capturing twice fails with 422 ORDER_ALREADY_CAPTURED", async ({
    request,
  }) => {
    const order = await createOrder(request);
    await approveOrder(request, order.id);
    await capture(request, order.id);

    const res = await capture(request, order.id);
    expect(res.status()).toBe(422);
    const body = (await res.json()) as ErrorBody;
    expect(at(body.details ?? [], 0).issue).toBe("ORDER_ALREADY_CAPTURED");
  });

  test("captured order can be refunded by capture id, once", async ({
    request,
  }) => {
    const order = await createOrder(request);
    await approveOrder(request, order.id);
    await capture(request, order.id);
    const captureId = order.id.replace(/^ORD-/, "CAP-");

    const refund = await request.post(
      `${MOCK}/v2/payments/captures/${captureId}/refund`,
      { headers: await authed(request) },
    );
    expect(refund.status()).toBe(201);
    const refundBody = (await refund.json()) as { status: string };
    expect(refundBody.status).toBe("COMPLETED");

    // Refunding the same capture again fails business validation
    const again = await request.post(
      `${MOCK}/v2/payments/captures/${captureId}/refund`,
      { headers: await authed(request) },
    );
    expect(again.status()).toBe(422);
    const againBody = (await again.json()) as ErrorBody;
    expect(at(againBody.details ?? [], 0).issue).toBe("CAPTURE_FULLY_REFUNDED");
  });

  test("refunding a never-captured order 404s — no capture exists", async ({
    request,
  }) => {
    const order = await createOrder(request);
    const captureId = order.id.replace(/^ORD-/, "CAP-");
    const res = await request.post(
      `${MOCK}/v2/payments/captures/${captureId}/refund`,
      { headers: await authed(request) },
    );
    expect(res.status()).toBe(404);
  });

  test("unknown order id 404s with a PayPal-shaped error", async ({
    request,
  }) => {
    const res = await request.get(`${MOCK}/v2/checkout/orders/ORD-NOPE`, {
      headers: await authed(request),
    });
    expect(res.status()).toBe(404);
    const body = (await res.json()) as ErrorBody;
    expect(body.name).toBe("RESOURCE_NOT_FOUND");
    expect(at(body.details ?? [], 0).issue).toBe("INVALID_RESOURCE_ID");
    expect(at(body.details ?? [], 0).description).toBeTruthy();
    expect(body.links?.[0]).toMatchObject({
      rel: "information_link",
      method: "GET",
    });
  });

  test("gzips an answer only for a client that offers gzip, as PayPal's sandbox does", async ({
    request,
  }) => {
    // PayPal's sandbox, measured on 2026-11-26 (#1364): 2xx reads like this
    // one, the token call and a 396-byte 404 come back with Content-Encoding
    // gzip when gzip is on offer, plain JSON for `identity` and for a lone
    // `br`, and Vary: Accept-Encoding on every answer. Next.js compresses
    // route handler answers itself from 16.4.6 (vercel/next.js#101280), so a
    // Next.js upgrade or a `compress: false` that moves the emulator away
    // from PayPal fails here first.
    //
    // Two differences are deliberate and not pinned, because an assertion
    // would fail the day Next.js moves toward PayPal: the emulator gzips its
    // 401s for a client that offers gzip, where PayPal answers them plain
    // (77 to 244 bytes, measured the same day), and a client that offers only
    // deflate gets deflate, where PayPal answers plain. A client that offers
    // gzip has to accept a plain answer as well, so neither breaks one.
    const order = await createOrder(request);
    const bodies: unknown[] = [];
    for (const [acceptEncoding, encoding] of [
      // What Node's fetch sends. PayPal's server SDKs offer gzip as well.
      ["gzip, deflate", "gzip"],
      ["identity", undefined],
      // Neither PayPal nor the emulator answers in br.
      ["br", undefined],
    ] as const) {
      const res = await request.get(`${MOCK}/v2/checkout/orders/${order.id}`, {
        headers: {
          ...(await authed(request)),
          "Accept-Encoding": acceptEncoding,
        },
      });
      expect(res.status(), acceptEncoding).toBe(200);
      expect(res.headers()["content-encoding"], acceptEncoding).toBe(encoding);
      expect(res.headers()["vary"], acceptEncoding).toContain(
        "Accept-Encoding",
      );
      bodies.push(await res.json());
    }
    // The same order, whichever way it traveled.
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]).toEqual(bodies[0]);
  });

  test("capture route ignores paths with trailing segments", async ({
    request,
  }) => {
    const order = await createOrder(request);
    await approveOrder(request, order.id);
    const res = await request.post(
      `${MOCK}/v2/checkout/orders/${order.id}/capture/extra`,
      { headers: await authed(request) },
    );
    expect(res.status()).toBe(404);
  });

  test("creating a subscription returns APPROVAL_PENDING; approval activates it", async ({
    request,
  }) => {
    const created = await createSubscription(request, {
      planId: SAMPLE_PLANS.proMonthly,
      email: "e2e-subscriber@test.example.com",
    });
    expect(created.id).toMatch(/^I-/);
    expect(created.status).toBe("APPROVAL_PENDING");

    await approveOrder(request, created.id);

    const get = await request.get(
      `${MOCK}/v1/billing/subscriptions/${created.id}`,
      { headers: await authed(request) },
    );
    expect(get.status()).toBe(200);
    const fetched = (await get.json()) as {
      id: string;
      status: string;
      subscriber: { email_address: string };
    };
    expect(fetched.id).toBe(created.id);
    expect(fetched.status).toBe("ACTIVE");
    expect(fetched.subscriber.email_address).toBe(
      "e2e-subscriber@test.example.com",
    );
  });

  test("unknown subscription id 404s instead of faking ACTIVE", async ({
    request,
  }) => {
    const res = await request.get(
      `${MOCK}/v1/billing/subscriptions/I-DOESNOTEXIST`,
      { headers: await authed(request) },
    );
    expect(res.status()).toBe(404);
  });

  test("verify-webhook-signature reports FAILURE for an unsigned delivery", async ({
    request,
  }) => {
    // Verification is real — see webhook-verify.spec.ts for the full signed
    // round-trip. A complete request whose signature is wrong must FAIL.
    const res = await request.post(
      `${MOCK}/v1/notifications/verify-webhook-signature`,
      {
        headers: await authed(request),
        data: {
          auth_algo: "SHA256withRSA",
          cert_url: "https://api.sandbox.paypal.com/cert.pem",
          transmission_id: "not-a-real-delivery",
          transmission_sig: "nonsense",
          transmission_time: new Date().toISOString(),
          webhook_id: "any",
          webhook_event: {},
        },
      },
    );
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { verification_status: string };
    expect(body.verification_status).toBe("FAILURE");
  });

  test("unhandled routes return a descriptive 404", async ({ request }) => {
    const res = await request.post(`${MOCK}/v9/not/a/real/endpoint`, {
      headers: await authed(request),
    });
    expect(res.status()).toBe(404);
    const body = (await res.json()) as ErrorBody;
    expect(body.message).toContain("No mock handler");
  });

  test("a mutation carrying a non-JSON body is refused with 415", async ({
    request,
  }) => {
    // Form-encoded, multipart and text/plain are the only content types a
    // browser can post cross-origin WITHOUT asking permission first.
    // Refusing them forces a preflight, which the emulator's CORS-header-free
    // OPTIONS answer fails — so the request is never sent at all.
    const headers = await authed(request);
    for (const options of [
      { headers, form: { intent: "CAPTURE" } },
      {
        headers: { ...headers, "content-type": "text/plain" },
        data: JSON.stringify({ intent: "CAPTURE" }),
      },
    ]) {
      const res = await request.post(`${MOCK}/v2/checkout/orders`, options);
      expect(res.status()).toBe(415);
      const body = (await res.json()) as ErrorBody;
      expect(body.name).toBe("UNSUPPORTED_MEDIA_TYPE");
    }
  });

  test("a bodyless mutation still works, as it does at real PayPal", async ({
    request,
  }) => {
    // The JSON requirement applies to requests that CARRY a body. A capture
    // and a full refund take none — PayPal Emulator's own API client sends no
    // Content-Type for either — so demanding the header would break every
    // legitimate caller.
    const order = await createOrder(request, { amount: "31.00" });
    await approveOrder(request, order.id);

    const captured = await capture(request, order.id);
    expect(captured.status()).toBe(201);

    const refund = await request.post(
      `${MOCK}/v2/payments/captures/${order.id.replace(/^ORD-/, "CAP-")}/refund`,
      { headers: await authed(request) },
    );
    expect(refund.status()).toBe(201);
  });
});

test.describe("PayPal API emulator — request validation", () => {
  test("an empty order create is refused instead of inventing $10.00", async ({
    request,
  }) => {
    const res = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: {},
    });
    await expectInvalidRequest(res, [
      ["/intent", "MISSING_REQUIRED_PARAMETER"],
      ["/purchase_units", "MISSING_REQUIRED_PARAMETER"],
    ]);
  });

  test("the order's contract is PayPal's own document, not a hand-ported copy", async ({
    request,
  }) => {
    // Every claim here comes from openapi/checkout_orders_v2.json at the
    // commit lib/emulator/openapi/specs/README.md pins.
    const emptyUnits = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: { intent: "CAPTURE", purchase_units: [] },
    });
    const arrayBound = await expectInvalidRequest(emptyUnits, [
      ["/purchase_units", "INVALID_ARRAY_MIN_ITEMS"],
    ]);
    expect(at(arrayBound.details ?? [], 0).value).toBe("[]");

    const badCurrency = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USDX", value: "1.00" } }],
      },
    });
    // `USDX` breaks the document's `maxLength: 3`, and Orders v2 names the
    // rule that caught it — measured, not assumed: the contract suite's
    // two-letter-code step compares this exact pair against sandbox and
    // passed 31/31 on PR #219's runs. Subscriptions v1 answers
    // INVALID_PARAMETER_VALUE for the same mistake (#228); two validators,
    // two vocabularies.
    await expectInvalidRequest(badCurrency, [
      [
        "/purchase_units/@reference_id=='default'/amount/currency_code",
        "INVALID_STRING_LENGTH",
      ],
    ]);

    // A field the document refuses outright — PayPal's NOT_SUPPORTED.
    const unsupported = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "1.00" } }],
        payer: { address: { country_code: "US", admin_area_3: "Anywhere" } },
      },
    });
    await expectInvalidRequest(unsupported, [
      ["/payer/address/admin_area_3", "NOT_SUPPORTED"],
    ]);

    // A field the document does not mention is accepted and then dropped,
    // which is what sandbox does with one (measured in #378): no PayPal
    // request schema sets additionalProperties:false, so refusing it would be
    // an invention, and keeping it would teach a body sandbox never answers.
    const unknownField = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: {
        ...(await authed(request)),
        Prefer: "return=representation",
      },
      data: {
        intent: "CAPTURE",
        purchase_units: [
          {
            amount: { currency_code: "USD", value: "1.00" },
            paypal_emulator_was_here: true,
          },
        ],
        paypal_emulator_was_here: true,
      },
    });
    expect(unknownField.status()).toBe(201);
    const created = (await unknownField.json()) as { id: string };
    const read = await request.get(`${MOCK}/v2/checkout/orders/${created.id}`, {
      headers: await authed(request),
    });
    expect(read.status()).toBe(200);
    for (const answer of [created, await read.json()]) {
      expect(JSON.stringify(answer)).not.toContain("paypal_emulator_was_here");
    }
  });

  test("a query parameter is held to the document's own bounds", async ({
    request,
  }) => {
    const tooSmall = await request.get(
      `${MOCK}/v1/catalogs/products?page_size=0`,
      { headers: await authed(request) },
    );
    expect(tooSmall.status()).toBe(400);
    const body = (await tooSmall.json()) as ErrorBody;
    expect(body.name).toBe("INVALID_REQUEST");
    expect(body.details?.[0]).toMatchObject({
      field: "page_size",
      value: "0",
      location: "query",
      issue: "INVALID_PARAMETER_VALUE",
    });

    const fine = await request.get(
      `${MOCK}/v1/catalogs/products?page_size=20&page=1&total_required=true`,
      { headers: await authed(request) },
    );
    expect(fine.status()).toBe(200);
  });

  test("a product create needs the type the emulator used to invent", async ({
    request,
  }) => {
    const res = await request.post(`${MOCK}/v1/catalogs/products`, {
      headers: await authed(request),
      data: { name: "Typeless" },
    });
    await expectInvalidRequest(res, [["/type", "MISSING_REQUIRED_PARAMETER"]]);
  });

  test("order create checks the intent enum and the amount's shape", async ({
    request,
  }) => {
    const badIntent = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: {
        intent: "SETTLE",
        purchase_units: [{ amount: { currency_code: "USD", value: "1.00" } }],
      },
    });
    const body = await expectInvalidRequest(badIntent, [
      ["/intent", "INVALID_PARAMETER_VALUE"],
    ]);
    expect(at(body.details ?? [], 0).value).toBe("SETTLE");

    // The schema's money pattern catches the value. PayPal's own document is
    // LOOSER about the currency code than PayPal is (length 3, catch-all
    // pattern), so three blanks are caught by the emulator's own rule
    // instead — and the schema gate answers first, so each request shows one
    // of them. Both answer INVALID_PARAMETER_SYNTAX on this family: Orders v2
    // names the shape, and the hand rule checks a format (#228 moved only
    // Subscriptions v1, which was measured answering otherwise).
    const badAmount = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: {
        intent: "CAPTURE",
        purchase_units: [
          { amount: { currency_code: "USD", value: "ten dollars" } },
        ],
      },
    });
    await expectInvalidRequest(badAmount, [
      [
        "/purchase_units/@reference_id=='default'/amount/value",
        "INVALID_PARAMETER_SYNTAX",
      ],
    ]);

    // Case is not part of that format here: sandbox creates `usd` and reads
    // it back `USD` (#741, credentialed), so the emulator does too.
    const lowerCase = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "usd", value: "1.00" } }],
      },
    });
    expect(lowerCase.status()).toBe(201);
    const created = (await lowerCase.json()) as { id: string };
    const readBack = await request.get(
      `${MOCK}/v2/checkout/orders/${created.id}`,
      { headers: await authed(request) },
    );
    expect(readBack.status()).toBe(200);
    const readBody = (await readBack.json()) as {
      purchase_units: Array<{ amount: { currency_code: string } }>;
    };
    expect(at(readBody.purchase_units, 0).amount.currency_code).toBe("USD");

    const blankCurrency = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "   ", value: "1.00" } }],
      },
    });
    await expectInvalidRequest(blankCurrency, [
      [
        "/purchase_units/@reference_id=='default'/amount/currency_code",
        "INVALID_PARAMETER_SYNTAX",
      ],
    ]);

    // Three characters PayPal does not know as a code pass the 400 and are
    // 422 INVALID_CURRENCY_CODE, echoed as sent, as at sandbox (#763).
    for (const code of ["us1", "XYZ"]) {
      const unknown = await request.post(`${MOCK}/v2/checkout/orders`, {
        headers: await authed(request),
        data: {
          intent: "CAPTURE",
          purchase_units: [{ amount: { currency_code: code, value: "1.00" } }],
        },
      });
      expect(unknown.status(), code).toBe(422);
      const refused = (await unknown.json()) as ErrorBody;
      expect(refused.details, code).toMatchObject([
        {
          field:
            "/purchase_units/@reference_id=='default'/amount/currency_code",
          value: code,
          issue: "INVALID_CURRENCY_CODE",
        },
      ]);
    }

    const noAmount = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: { intent: "CAPTURE", purchase_units: [{}] },
    });
    await expectInvalidRequest(noAmount, [
      [
        "/purchase_units/@reference_id=='default'/amount",
        "MISSING_REQUIRED_PARAMETER",
      ],
    ]);
  });

  test("plan create requires product_id, name, billing cycles and payment preferences", async ({
    request,
  }) => {
    const res = await request.post(`${MOCK}/v1/billing/plans`, {
      headers: await authed(request),
      data: {},
    });
    await expectInvalidRequest(res, [
      ["/product_id", "MISSING_REQUIRED_PARAMETER"],
      ["/name", "MISSING_REQUIRED_PARAMETER"],
      ["/billing_cycles", "MISSING_REQUIRED_PARAMETER"],
      ["/payment_preferences", "MISSING_REQUIRED_PARAMETER"],
    ]);

    // A cycle without its sequence is refused too, addressed by position.
    const noSequence = await request.post(`${MOCK}/v1/billing/plans`, {
      headers: await authed(request),
      data: {
        product_id: "ACME_PRO",
        name: "Sequenceless",
        billing_cycles: [
          {
            tenure_type: "REGULAR",
            frequency: { interval_unit: "MONTH", interval_count: 1 },
            pricing_scheme: {
              fixed_price: { value: "9.00", currency_code: "USD" },
            },
          },
        ],
        payment_preferences: { auto_bill_outstanding: true },
      },
    });
    await expectInvalidRequest(noSequence, [
      ["/billing_cycles/@sequence==1/sequence", "MISSING_REQUIRED_PARAMETER"],
    ]);
  });

  test("suspend and cancel require a reason; activate does not", async ({
    request,
  }) => {
    const created = await createSubscription(request, {
      planId: SAMPLE_PLANS.proMonthly,
      email: "reason-required@test.example.com",
    });
    await approveOrder(request, created.id);

    const noReason = await request.post(
      `${MOCK}/v1/billing/subscriptions/${created.id}/suspend`,
      { headers: await authed(request) },
    );
    await expectInvalidRequest(noReason, [
      ["/reason", "MISSING_REQUIRED_PARAMETER"],
    ]);

    const suspended = await request.post(
      `${MOCK}/v1/billing/subscriptions/${created.id}/suspend`,
      { headers: await authed(request), data: { reason: "e2e" } },
    );
    expect(suspended.status()).toBe(204);

    // Activate takes an optional reason — a bodyless call still works.
    const activated = await request.post(
      `${MOCK}/v1/billing/subscriptions/${created.id}/activate`,
      { headers: await authed(request) },
    );
    expect(activated.status()).toBe(204);

    const cancelled = await request.post(
      `${MOCK}/v1/billing/subscriptions/${created.id}/cancel`,
      { headers: await authed(request) },
    );
    await expectInvalidRequest(cancelled, [
      ["/reason", "MISSING_REQUIRED_PARAMETER"],
    ]);
  });

  test("verify-webhook-signature requires all seven fields", async ({
    request,
  }) => {
    const res = await request.post(
      `${MOCK}/v1/notifications/verify-webhook-signature`,
      {
        headers: await authed(request),
        data: { webhook_id: "any", webhook_event: {} },
      },
    );
    await expectInvalidRequest(res, [
      ["/auth_algo", "MISSING_REQUIRED_PARAMETER"],
      ["/cert_url", "MISSING_REQUIRED_PARAMETER"],
      ["/transmission_id", "MISSING_REQUIRED_PARAMETER"],
      ["/transmission_sig", "MISSING_REQUIRED_PARAMETER"],
      ["/transmission_time", "MISSING_REQUIRED_PARAMETER"],
    ]);
  });

  test("webhook create requires a url and at least one event type", async ({
    request,
  }) => {
    const res = await request.post(`${MOCK}/v1/notifications/webhooks`, {
      headers: await authed(request),
      data: {},
    });
    await expectInvalidRequest(res, [
      ["/url", "MISSING_REQUIRED_PARAMETER"],
      ["/event_types", "MISSING_REQUIRED_PARAMETER"],
    ]);

    const badUrl = await request.post(`${MOCK}/v1/notifications/webhooks`, {
      headers: await authed(request),
      data: {
        url: "javascript:alert(1)",
        event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }],
      },
    });
    await expectInvalidRequest(badUrl, [["/url", "INVALID_PARAMETER_SYNTAX"]]);
  });

  test("capturing an AUTHORIZE order reports ACTION_DOES_NOT_MATCH_INTENT", async ({
    request,
  }) => {
    const order = await createOrder(request, {
      amount: "19.00",
      intent: "AUTHORIZE",
    });
    await approveOrder(request, order.id);

    const res = await capture(request, order.id);
    expect(res.status()).toBe(422);
    const body = (await res.json()) as ErrorBody;
    expect(body.details?.[0]).toMatchObject({
      issue: "ACTION_DOES_NOT_MATCH_INTENT",
      location: "body",
    });
    expect(at(body.links ?? [], 0).rel).toBe("information_link");
  });
});

/**
 * `amount.breakdown` / `items[]` validation and `PATCH` — the two halves of
 * issue #43, driven over real HTTP because the patch body is a JSON array and
 * the answer is a bodyless 204, neither of which the in-process handler tests
 * exercise through the route.
 * https://developer.paypal.com/api/orders/v2/error-messages
 */
test.describe("PayPal API emulator — Orders v2 amounts and PATCH", () => {
  /** The unit's address in every patch path, as PayPal writes it. */
  const AT = "/purchase_units/@reference_id=='default'";

  const usd = (value: string) => ({ currency_code: "USD", value });

  test("a breakdown that does not sum is 422 AMOUNT_MISMATCH", async ({
    request,
  }) => {
    const res = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: {
        intent: "CAPTURE",
        purchase_units: [
          {
            amount: {
              ...usd("100.00"),
              breakdown: {
                item_total: usd("80.00"),
                shipping: usd("5.00"),
              },
            },
          },
        ],
      },
    });
    expect(res.status()).toBe(422);
    const body = (await res.json()) as ErrorBody;
    expect(body.name).toBe("UNPROCESSABLE_ENTITY");
    expect(body.details?.[0]).toMatchObject({
      field: `${AT}/amount/value`,
      location: "body",
      issue: "AMOUNT_MISMATCH",
      description:
        "Should equal item_total + tax_total + shipping + handling + " +
        "insurance - shipping_discount - discount.",
    });
    expect(at(body.links ?? [], 0).rel).toBe("information_link");
  });

  test("items whose lines do not add up are 422 ITEM_TOTAL_MISMATCH", async ({
    request,
  }) => {
    const res = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: {
        intent: "CAPTURE",
        purchase_units: [
          {
            amount: {
              ...usd("30.00"),
              breakdown: { item_total: usd("30.00") },
            },
            // 2 × 10.00 = 20.00, not 30.00.
            items: [{ name: "Mug", unit_amount: usd("10.00"), quantity: "2" }],
          },
        ],
      },
    });
    expect(res.status()).toBe(422);
    const body = (await res.json()) as ErrorBody;
    expect(body.details?.map((d) => d.issue)).toEqual(["ITEM_TOTAL_MISMATCH"]);
  });

  test("create offers the update link, and PATCH answers 204 with no body", async ({
    request,
  }) => {
    const order = await createOrder(request, { amount: "25.00" });
    // `update` is the rel sandbox answers with (issue #218 C).
    const update = (order.links ?? []).find((l) => l.rel === "update");
    expect(update?.href).toContain(`/v2/checkout/orders/${order.id}`);

    const res = await request.patch(`${MOCK}/v2/checkout/orders/${order.id}`, {
      headers: await authed(request),
      data: [{ op: "replace", path: `${AT}/amount`, value: usd("30.00") }],
    });
    expect(res.status()).toBe(204);
    expect(await res.text()).toBe("");
  });

  test("a PATCHed amount is what a read reports and what a capture moves", async ({
    request,
  }) => {
    const order = await createOrder(request, { amount: "25.00" });
    const patched = await request.patch(
      `${MOCK}/v2/checkout/orders/${order.id}`,
      {
        headers: await authed(request),
        data: [
          {
            op: "replace",
            path: `${AT}/amount`,
            value: {
              ...usd("205.00"),
              breakdown: {
                item_total: usd("180.00"),
                tax_total: usd("20.00"),
                shipping: usd("5.00"),
              },
            },
          },
          { op: "add", path: `${AT}/invoice_id`, value: "INV-E2E-43" },
        ],
      },
    );
    expect(patched.status()).toBe(204);

    const read = await request.get(`${MOCK}/v2/checkout/orders/${order.id}`, {
      headers: await authed(request),
    });
    expect(read.status()).toBe(200);
    const readBody = (await read.json()) as {
      purchase_units: Array<{
        amount: { value: string; breakdown?: Record<string, unknown> };
        invoice_id?: string;
      }>;
    };
    expect(at(readBody.purchase_units, 0).amount.value).toBe("205.00");
    expect(at(readBody.purchase_units, 0).amount.breakdown).toMatchObject({
      item_total: usd("180.00"),
    });
    expect(at(readBody.purchase_units, 0).invoice_id).toBe("INV-E2E-43");

    await approveOrder(request, order.id);
    const captured = await capture(request, order.id);
    expect(captured.status()).toBe(201);
    const capturedBody = (await captured.json()) as {
      purchase_units: Array<{
        payments: { captures: Array<{ amount: { value: string } }> };
      }>;
    };
    expect(
      at(at(capturedBody.purchase_units, 0).payments.captures, 0).amount.value,
    ).toBe("205.00");
  });

  test("patching a captured order is 422 ORDER_ALREADY_COMPLETED", async ({
    request,
  }) => {
    const order = await createOrder(request, { amount: "26.00" });
    await approveOrder(request, order.id);
    expect((await capture(request, order.id)).status()).toBe(201);

    const res = await request.patch(`${MOCK}/v2/checkout/orders/${order.id}`, {
      headers: await authed(request),
      data: [{ op: "replace", path: `${AT}/amount`, value: usd("27.00") }],
    });
    expect(res.status()).toBe(422);
    const body = (await res.json()) as ErrorBody;
    expect(at(body.details ?? [], 0).issue).toBe("ORDER_ALREADY_COMPLETED");
  });

  test("a body that is not JSON at all is 400 MALFORMED_REQUEST_JSON", async ({
    request,
  }) => {
    const res = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: {
        ...(await authed(request)),
        "content-type": "application/json",
      },
      // A Buffer, not a string: Playwright JSON-serializes a string `data`
      // that does not parse when the content type is application/json, so a
      // string would arrive as the valid JSON document `"{ not json"`, a
      // scalar body, which is refused at `/` instead (#707). Sandbox answers
      // these exact bytes on this route with no `field` (measured for #707).
      data: Buffer.from("{ not json"),
    });
    expect(res.status()).toBe(400);
    const body = (await res.json()) as ErrorBody;
    expect(body.name).toBe("INVALID_REQUEST");
    expect(body.details?.[0]).toMatchObject({
      issue: "MALFORMED_REQUEST_JSON",
      location: "body",
    });
    expect(at(body.details ?? [], 0).field).toBeUndefined();
  });
});
