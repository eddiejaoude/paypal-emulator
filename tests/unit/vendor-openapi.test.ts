/**
 * Tests for `requestBodyOf` and `sliceOf` in `scripts/vendor-openapi.mjs` —
 * the two functions that decide what the emulator's pre-dispatch gate has to
 * validate against, and whether a slice is allowed to publish a body the
 * gate cannot read.
 *
 * One value carried two meanings here, and that was the defect (#257): `null`
 * meant "this operation publishes no body" AND "this script could not read
 * the body it publishes". PayPal writes a request body two ways — inline on
 * the operation, and as a `$ref` into `#/components/requestBodies` — and only
 * the first was read, so `PATCH /v1/billing/plans/{id}` and
 * `PATCH /v1/billing/subscriptions/{id}` vendored with no schema and reached
 * their handlers with the gate holding nothing, on routes the census reports
 * as gated.
 *
 * So the three-way distinction is what these cases hold: no body vendors
 * `null`, a resolvable body vendors its schema however the document spells
 * it, and a body this script cannot turn into a schema throws. Every case
 * asserts the DECISION — the vendored shape, or that it threw — never the
 * message, because the message is prose for a maintainer and the decision is
 * what the gate runs on.
 *
 * `sliceOf` holds the other half of the same rule: the gate speaks JSON, so
 * a GATED slice may not vendor a body published in another media type, and
 * an ungated one may. Both directions are asserted here because `gate` is
 * absent on every gated slice and `false` on the two ungated ones, so
 * nothing else in the suite would notice the guard being narrowed to
 * `gate === true`.
 *
 * The documents are built here rather than downloaded: these are the shapes
 * PayPal's ten documents put in front of this function plus the ones that
 * break naive resolution code, and a test that needed the network would run
 * nowhere.
 */
import { describe, expect, it } from "vitest";
import { requestBodyOf, sliceOf } from "../../scripts/vendor-openapi.mjs";

/** The `patch`/`patch_request` pair every PayPal document publishes. */
const SCHEMAS = {
  patch_request: {
    type: "array",
    items: { $ref: "#/components/schemas/patch" },
  },
  patch: {
    type: "object",
    required: ["op"],
    properties: { op: { type: "string", enum: ["add", "replace"] } },
  },
};

/** A document holding `requestBodies` and the schemas they point at. */
function doc(requestBodies: Record<string, unknown> = {}): unknown {
  return { components: { schemas: SCHEMAS, requestBodies } };
}

/** The inline spelling of a JSON body. */
function inline(extra: Record<string, unknown> = {}): unknown {
  return {
    ...extra,
    content: {
      "application/json": {
        schema: { $ref: "#/components/schemas/patch_request" },
      },
    },
  };
}

/** `requestBodyOf` plus the schema names it asked the closure for. */
function vendor(
  document: unknown,
  operation: unknown,
): { body: unknown; needed: string[] } {
  const needed = new Set<string>();
  const body = requestBodyOf(document, operation, needed, "test: PATCH /thing");
  return { body, needed: [...needed].sort() };
}

describe("requestBodyOf", () => {
  it("vendors an inline application/json body as its pruned schema", () => {
    const { body, needed } = vendor(doc(), {
      requestBody: inline({ required: true }),
    });

    expect(body).toEqual({
      required: true,
      schema: { $ref: "#/components/schemas/patch_request" },
    });
    // Without this the closure omits `patch_request` and the slice ships a
    // pointer to a schema that is not in it.
    expect(needed).toEqual(["patch_request"]);
  });

  it("vendors null for an operation that publishes no body", () => {
    expect(vendor(doc(), { responses: {} }).body).toBeNull();
  });

  it("vendors a $ref'd body as the same shape as the equivalent inline one", () => {
    const referenced = vendor(
      doc({ patch_request: inline({ required: true }) }),
      { requestBody: { $ref: "#/components/requestBodies/patch_request" } },
    );

    expect(referenced).toEqual(
      vendor(doc(), { requestBody: inline({ required: true }) }),
    );
  });

  it("follows a chain of request-body references", () => {
    const { body } = vendor(
      doc({
        patch_request: { $ref: "#/components/requestBodies/json_patch" },
        json_patch: inline(),
      }),
      { requestBody: { $ref: "#/components/requestBodies/patch_request" } },
    );

    expect(body).toEqual({
      schema: { $ref: "#/components/schemas/patch_request" },
    });
  });

  it("reads `required` from the resolved component, not from the $ref site", () => {
    // OpenAPI 3 replaces the whole object a `$ref` sits on, so a sibling
    // keyword is not part of the body. Reading it would report a body as
    // required that the document does not.
    const { body } = vendor(doc({ patch_request: inline() }), {
      requestBody: {
        $ref: "#/components/requestBodies/patch_request",
        required: true,
      },
    });

    expect(body).toEqual({
      schema: { $ref: "#/components/schemas/patch_request" },
    });
  });

  it("throws on a $ref that resolves to nothing", () => {
    expect(() =>
      vendor(doc({ other: inline() }), {
        requestBody: { $ref: "#/components/requestBodies/patch_request" },
      }),
    ).toThrow();
  });

  it("throws on a $ref outside #/components/requestBodies", () => {
    // It resolves — `patch_request` is a real schema — and it is not a
    // request body. Vendoring whatever it addressed would put a shape nobody
    // read into the gate.
    expect(() =>
      vendor(doc(), {
        requestBody: { $ref: "#/components/schemas/patch_request" },
      }),
    ).toThrow();
  });

  it("throws on a chain of $refs that closes on itself", () => {
    expect(() =>
      vendor(
        doc({
          patch_request: { $ref: "#/components/requestBodies/json_patch" },
          json_patch: { $ref: "#/components/requestBodies/patch_request" },
        }),
        { requestBody: { $ref: "#/components/requestBodies/patch_request" } },
      ),
    ).toThrow();
  });

  it("throws on a body that declares no content", () => {
    expect(() => vendor(doc(), { requestBody: { required: true } })).toThrow();
    expect(() => vendor(doc(), { requestBody: { content: {} } })).toThrow();
  });

  it("throws on an application/json body that carries no schema", () => {
    // The media-type branch would answer `{ mediaTypes: ["application/json"] }`
    // for this, which reads as "there is a body and it is not JSON" about a
    // body the document publishes AS JSON: on an ungated slice nothing says
    // anything, and on a gated one the guard fires with a self-contradicting
    // reason. It is the same conflation as the `null` this function stopped
    // answering, so it throws.
    expect(() =>
      vendor(doc(), { requestBody: { content: { "application/json": {} } } }),
    ).toThrow();

    // And it decides before the media types are read, so a document that
    // carries an unreadable JSON body beside a real multipart one still
    // fails instead of vendoring the multipart answer for both.
    expect(() =>
      vendor(doc(), {
        requestBody: {
          content: { "application/json": {}, "multipart/form-data": {} },
        },
      }),
    ).toThrow();
  });

  it("vendors a body published in other media types as those media types", () => {
    // Disputes v1's accept-claim takes `multipart/form-data` and nothing
    // else. That is a body, so it cannot vendor as null; the gate validates
    // JSON, so it cannot vendor as a schema either. The slice says which it
    // is, and scripts/vendor-openapi.mjs refuses this answer on a gated
    // slice.
    const { body } = vendor(doc(), {
      requestBody: {
        content: { "multipart/related": {}, "multipart/form-data": {} },
      },
    });

    expect(body).toEqual({
      mediaTypes: ["multipart/form-data", "multipart/related"],
    });
  });
});

/**
 * One operation, one body, published in one media type that is not JSON:
 * Disputes v1's accept-claim, reduced to the shape that decides the guard.
 *
 * It pins a 400 envelope like every gated family does, so the gated case
 * below fails for the body rather than for a document with no envelope to
 * vendor.
 */
function multipartDoc(): unknown {
  return {
    info: { title: "Test Disputes v1", version: "1.11" },
    paths: {
      "/v1/things/{id}/accept-claim": {
        post: { requestBody: { content: { "multipart/form-data": {} } } },
      },
    },
    components: {
      schemas: {
        error_400: {
          properties: {
            name: { enum: ["INVALID_REQUEST"] },
            message: { enum: ["Request is not well-formed."] },
          },
        },
      },
      requestBodies: {},
    },
  };
}

const MULTIPART_SLICE = {
  file: "test_disputes_v1.json",
  out: "test_disputes_v1",
  operations: [["post", "/v1/things/{id}/accept-claim"]],
};

describe("sliceOf", () => {
  it("refuses a body published in another media type on a gated slice", () => {
    // `gate` absent is what every gated slice looks like. The route would
    // report as gated with nothing checking its body, which is the hole #257
    // closed for a null body, one media type along.
    expect(() => sliceOf(multipartDoc(), MULTIPART_SLICE)).toThrow();
  });

  it("boundary, vendors the media types on an ungated slice", () => {
    // `gate: false` is Disputes v1 and Payouts v1: no pre-dispatch gate, so
    // there is nothing for a non-JSON body to slip past, and the slice
    // records what PayPal publishes.
    const slice = sliceOf(multipartDoc(), {
      ...MULTIPART_SLICE,
      gate: false,
    });

    expect(slice.paths).toEqual({
      "/v1/things/{id}/accept-claim": {
        post: {
          parameters: [],
          requestBody: { mediaTypes: ["multipart/form-data"] },
        },
      },
    });
  });
});
