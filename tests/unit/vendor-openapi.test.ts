/**
 * Tests for `requestBodyOf` in `scripts/vendor-openapi.mjs` — the function
 * that decides what the emulator's pre-dispatch gate has to validate against.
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
 * The documents are built here rather than downloaded: these are the shapes
 * PayPal's ten documents put in front of this function plus the ones that
 * break naive resolution code, and a test that needed the network would run
 * nowhere.
 */
import { describe, expect, it } from "vitest";
import { requestBodyOf } from "../../scripts/vendor-openapi.mjs";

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
