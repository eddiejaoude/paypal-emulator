/**
 * Tests for `requestBodyOf`, `sliceOf` and `catalogRequestBodyOf` in
 * `scripts/vendor-openapi.mjs` — the functions that decide what the
 * emulator's pre-dispatch gate has to validate against, whether a slice is
 * allowed to publish a body the gate cannot read, and what body the API
 * Explorer offers a developer to author.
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
 * `catalogRequestBodyOf` is the same defect on the other artifact (#419), so
 * the same three-way distinction is asserted on it: it was reading
 * `operation.requestBody.content` directly after the gate half was fixed, so
 * the Explorer recorded `requestBody: null` for both those PATCH operations
 * and offered no body to author on two routes whose whole purpose is the
 * body. Its own boundary is the one the catalog has and the slice does not: a
 * `$ref`'d body published as multipart is `kind: "unsupported"` with its
 * media types named, never `kind: "json"` with an empty schema, which would
 * draw a form with no fields.
 *
 * The documents are built here rather than downloaded: these are the shapes
 * PayPal's ten documents put in front of this function plus the ones that
 * break naive resolution code, and a test that needed the network would run
 * nowhere.
 *
 * `readmeOf`, `catalogReadmeOf` and `catalogRowOf` are the last three
 * describes: the generated slices and catalog READMEs checked against the
 * templates they are generated from, offline, and the catalog table's row
 * format at its boundaries (#1004, #1083).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isRecord } from "@/lib/type-guards";
import {
  catalogReadmeOf,
  catalogRequestBodyOf,
  catalogRowOf,
  readmeOf,
  requestBodyOf,
  sliceOf,
} from "../../scripts/vendor-openapi.mjs";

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

    // And it decides before the vendored answer is a media-type list, so a
    // document that carries an unreadable JSON body beside a real multipart
    // one still fails instead of vendoring the multipart answer for both.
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

  it("gates every operation but the ones a gated slice names ungated", () => {
    // `ungatedOperations` is find-eligible-methods (#619): served, so it is
    // vendored, and refused by its own handler, so it carries `gate: false`.
    // Its sibling stays gated, and the media-type guard skips only the
    // operation the gate will never read.
    const base = multipartDoc() as { paths: Record<string, unknown> };
    const slice = sliceOf(
      { ...base, paths: { ...base.paths, "/v1/things/{id}": { get: {} } } },
      {
        ...MULTIPART_SLICE,
        operations: [...MULTIPART_SLICE.operations, ["get", "/v1/things/{id}"]],
        ungatedOperations: [["post", "/v1/things/{id}/accept-claim"]],
      },
    );

    expect(slice.paths).toEqual({
      "/v1/things/{id}/accept-claim": {
        post: {
          parameters: [],
          requestBody: { mediaTypes: ["multipart/form-data"] },
          gate: false,
        },
      },
      "/v1/things/{id}": { get: { parameters: [], requestBody: null } },
    });
  });

  it("refuses an ungated operation the slice does not vendor", () => {
    // A typo here would otherwise leave the real operation gated and say
    // nothing.
    expect(() =>
      sliceOf(multipartDoc(), {
        ...MULTIPART_SLICE,
        ungatedOperations: [["post", "/v1/things/{id}/escalate"]],
      }),
    ).toThrow(/is not one of the slice's operations/);
  });

  /** A one-operation slice of a document whose body is `patch_request`. */
  function patchSlice(extra: Record<string, unknown>): {
    components: { schemas: Record<string, Record<string, unknown>> };
  } {
    return sliceOf(
      {
        info: { title: "Test Webhooks v1", version: "1.11" },
        paths: { "/v1/things/{id}": { patch: { requestBody: inline() } } },
        components: { schemas: SCHEMAS, requestBodies: {} },
      },
      {
        file: "test_webhooks_v1.json",
        out: "test_webhooks_v1",
        gate: false,
        operations: [["patch", "/v1/things/{id}"]],
        ...extra,
      },
    );
  }

  it("hands a required property's presence to the handler, and drops the emptied list", () => {
    // The Webhooks v1 entry (#760): sandbox answers a patch member with no
    // `op` in an envelope the gate cannot send.
    const slice = patchSlice({ handlerOwnedPresence: [["patch", "op"]] });

    expect(slice.components.schemas.patch).toEqual({
      type: "object",
      properties: { op: { type: "string", enum: ["add", "replace"] } },
    });
    // The document the slice was cut from is untouched.
    expect(SCHEMAS.patch.required).toEqual(["op"]);
  });

  it("boundary, keeps `required` under handlerOwned alone, and refuses a property that is not required", () => {
    // `handlerOwned` empties the property and nothing else: invoicing's
    // `item.quantity` relies on the gate still requiring it.
    const owned = patchSlice({ handlerOwned: [["patch", "op"]] });
    expect(owned.components.schemas.patch).toEqual({
      type: "object",
      required: ["op"],
      properties: { op: {} },
    });

    expect(() =>
      patchSlice({ handlerOwnedPresence: [["patch", "path"]] }),
    ).toThrow(/does not require path/);
    expect(() =>
      patchSlice({ handlerOwnedPresence: [["nope", "op"]] }),
    ).toThrow(/does not require op/);
  });
});

/**
 * The catalog's spelling of a JSON body: the same schema pointer the gate
 * reads, plus the prose and the published example the gate throws away and
 * the Explorer's form is built out of.
 */
function documented(extra: Record<string, unknown> = {}): unknown {
  return {
    ...extra,
    description: "An array of JSON patch objects.",
    content: {
      "application/json": {
        schema: { $ref: "#/components/schemas/patch_request" },
        examples: {
          patch_request: {
            summary: "Replace a description",
            value: [{ op: "replace", path: "/description", value: "Premium" }],
          },
        },
      },
    },
  };
}

/** `catalogRequestBodyOf` plus the schema names it asked the closure for. */
function catalogVendor(
  document: unknown,
  operation: unknown,
): { body: unknown; needed: string[] } {
  const needed = new Set<string>();
  const body = catalogRequestBodyOf(
    document,
    operation,
    needed,
    "test: PATCH /thing",
  );
  return { body, needed: [...needed].sort() };
}

describe("catalogRequestBodyOf", () => {
  it("records a $ref'd JSON body as the same shape as the equivalent inline one", () => {
    const referenced = catalogVendor(
      doc({ patch_request: documented({ required: true }) }),
      { requestBody: { $ref: "#/components/requestBodies/patch_request" } },
    );

    // Same body, two spellings, one answer: this is the whole of #419. The
    // shape is spelled out rather than only compared, because "both are
    // null" would satisfy an equality on its own.
    expect(referenced.body).toEqual({
      kind: "json",
      required: true,
      description: "An array of JSON patch objects.",
      schema: { $ref: "#/components/schemas/patch_request" },
      examples: [
        {
          name: "patch_request",
          summary: "Replace a description",
          value: [{ op: "replace", path: "/description", value: "Premium" }],
        },
      ],
    });
    expect(referenced).toEqual(
      catalogVendor(doc(), { requestBody: documented({ required: true }) }),
    );
    // Without this the family's closure omits `patch_request` and the form
    // renders a pointer to a schema the catalog does not ship, which draws
    // as an unsupported field.
    expect(referenced.needed).toEqual(["patch_request"]);
  });

  it("reads `required` and `description` off the resolved component, not the $ref site", () => {
    // OpenAPI 3 replaces the whole object a `$ref` sits on, so a sibling
    // keyword is not part of the body. Reading one would mark a body required
    // that the document does not, and the form would refuse a valid draft.
    const { body } = catalogVendor(doc({ patch_request: inline() }), {
      requestBody: {
        $ref: "#/components/requestBodies/patch_request",
        required: true,
        description: "not part of the body",
      },
    });

    expect(body).toEqual({
      kind: "json",
      required: false,
      schema: { $ref: "#/components/schemas/patch_request" },
      examples: [],
    });
  });

  it("records null only for an operation that publishes no body", () => {
    expect(catalogVendor(doc(), { responses: {} }).body).toBeNull();
  });

  it("boundary, records a $ref'd multipart body as unsupported rather than as JSON", () => {
    // Disputes v1 publishes `provide-evidence` and `appeal` as a `$ref` at
    // the multipart-only `evidences` component. Resolving the pointer and
    // then reading `content["application/json"]` would hand the form an
    // empty schema, so the operation would draw a body with no fields and a
    // Send button that cannot work. The refusal is what keeps it honest.
    const { body, needed } = catalogVendor(
      doc({
        evidences: {
          required: true,
          content: { "multipart/related": {}, "multipart/form-data": {} },
        },
      }),
      { requestBody: { $ref: "#/components/requestBodies/evidences" } },
    );

    expect(body).toEqual({
      kind: "unsupported",
      required: true,
      mediaTypes: ["multipart/form-data", "multipart/related"],
    });
    expect(needed).toEqual([]);
  });

  it("boundary, throws on a body that declares no content", () => {
    expect(() =>
      catalogVendor(doc({ patch_request: { required: true } }), {
        requestBody: { $ref: "#/components/requestBodies/patch_request" },
      }),
    ).toThrow();
    expect(() =>
      catalogVendor(doc(), { requestBody: { content: {} } }),
    ).toThrow();
  });

  it("boundary, throws on an application/json body that carries no schema", () => {
    // `prune({})` would answer an empty schema here, which is the same
    // silence as the `null` this function stopped recording: a form with no
    // fields for a body the document publishes AS JSON.
    expect(() =>
      catalogVendor(
        doc({ patch_request: { content: { "application/json": {} } } }),
        { requestBody: { $ref: "#/components/requestBodies/patch_request" } },
      ),
    ).toThrow();

    // And it decides before the recorded answer is a media-type list, so an
    // unreadable JSON body beside a real multipart one still fails rather
    // than recording the multipart refusal for both.
    expect(() =>
      catalogVendor(doc(), {
        requestBody: {
          content: { "application/json": {}, "multipart/form-data": {} },
        },
      }),
    ).toThrow();
  });

  it("boundary, throws on a pointer that does not resolve or leaves #/components/requestBodies", () => {
    // Both artifacts read their body through `resolvedRequestBody`, which
    // owns the pointer resolution and both content refusals, so these are
    // inherited rather than reimplemented. A second copy of any of them here
    // is what the issue asked not to add, and these cases are what would go
    // quiet if one appeared: seeding a refusal reddens a case under this
    // describe AND one under `requestBodyOf`, which is the property the
    // review round made structural (#419 review, `4019063693`).
    expect(() =>
      catalogVendor(doc({ other: documented() }), {
        requestBody: { $ref: "#/components/requestBodies/patch_request" },
      }),
    ).toThrow();
    expect(() =>
      catalogVendor(doc(), {
        requestBody: { $ref: "#/components/schemas/patch_request" },
      }),
    ).toThrow();
  });
});

describe("readmeOf", () => {
  // The README is generated, but `npm run paypal:check` is the only thing
  // that compared it with its template and it needs the network, so #973
  // hand-edited the Headers bullet, the template kept the old sentence, and
  // the next `npm run paypal:vendor` reverted it (#1004). The table rows are
  // the one part built from the downloaded documents (byte counts, SHA-256),
  // so they are taken from the committed file; every other byte is template,
  // and that is what these cases hold.
  const SPEC_DIR = "lib/emulator/openapi/specs";
  const committed = readFileSync(join(SPEC_DIR, "README.md"), "utf8");
  const rows = committed
    .split("\n")
    .filter((line) => /^\| `[a-z0-9_]+` +\| `openapi\//.test(line));
  const record: unknown = JSON.parse(
    readFileSync(join(SPEC_DIR, "upstream.json"), "utf8"),
  );
  const documents =
    isRecord(record) && isRecord(record.documents)
      ? Object.keys(record.documents)
      : [];

  it("renders the committed README byte for byte from its template", async () => {
    expect(await readmeOf(rows)).toBe(committed);
  });

  it("boundary, takes exactly one table row per vendored document, so the comparison covers the whole template", () => {
    // Zero rows would still render a README, just one whose table is empty,
    // and a row matcher that also caught prose would feed template text back
    // into the template. One row per document upstream.json records is what
    // makes the case above a comparison of the template and nothing else.
    expect(
      rows.map((row) => /`openapi\/([^`]+)`/.exec(row)?.[1]).sort(),
    ).toEqual(documents.sort());
  });
});

describe("catalogReadmeOf", () => {
  // The catalog README has the same exposure the slices README had (#1083):
  // generated from `CATALOG_README`, compared with it only by the networked
  // `npm run paypal:check`. Unlike the slices README, none of it needs the
  // network: every table cell and the totals line come from the committed
  // `catalog/index.json` and the sizes of the committed catalog files. So
  // the rows are rendered from those through `catalogRowOf`, never read back
  // out of the README under test, and a hand edit to any byte of it fails.
  const CATALOG_DIR = "lib/explorer/catalog";
  const committed = readFileSync(join(CATALOG_DIR, "README.md"), "utf8");
  const index: unknown = JSON.parse(
    readFileSync(join(CATALOG_DIR, "index.json"), "utf8"),
  );
  const operations =
    isRecord(index) && Array.isArray(index.operations)
      ? index.operations.filter(isRecord).map((one) => ({
          family: one.family,
          emulated: one.emulated === true,
        }))
      : [];
  const families =
    isRecord(index) && Array.isArray(index.families)
      ? index.families
          .filter(isRecord)
          .flatMap(({ key, title, version }) =>
            typeof key === "string" &&
            typeof title === "string" &&
            typeof version === "string"
              ? [{ key, title, version }]
              : [],
          )
      : [];
  const rows = families.map((family) => {
    const own = operations.filter((one) => one.family === family.key);
    return catalogRowOf(family, {
      operations: own.length,
      emulated: own.filter((one) => one.emulated).length,
      bytes: statSync(join(CATALOG_DIR, `${family.key}.json`)).size,
    });
  });

  it("renders the committed catalog README byte for byte from its template", async () => {
    expect(await catalogReadmeOf(rows, operations)).toBe(committed);
  });

  it("boundary, renders one row per committed catalog file and places every operation in one of them", () => {
    // A family missing from index.json, or one whose fields failed to parse,
    // would drop its row from both sides of the comparison above and still
    // pass. The catalog files on disk are the independent list. Not empty,
    // or an unreadable index would agree with an empty directory listing.
    const files = readdirSync(CATALOG_DIR)
      .filter((name) => name.endsWith(".json") && name !== "index.json")
      .map((name) => name.slice(0, -".json".length));
    const keys = families.map((family) => family.key);
    expect(keys).not.toHaveLength(0);
    expect([...keys].sort()).toEqual(files.sort());
    expect(new Set(operations.map((one) => one.family))).toEqual(new Set(keys));
  });
});

describe("catalogRowOf", () => {
  const family = { key: "orders_v2", title: "Orders", version: "2.32" };

  it.each([
    {
      label: "zero counts as 0",
      counts: { operations: 0, emulated: 0, bytes: 0 },
      cells: "0 | 0 | 0",
    },
    {
      label: "999 bytes without a separator",
      counts: { operations: 2, emulated: 1, bytes: 999 },
      cells: "2 | 1 | 999",
    },
    {
      label: "1,000 bytes with a thousands separator",
      counts: { operations: 1, emulated: 1, bytes: 1000 },
      cells: "1 | 1 | 1,000",
    },
  ])("boundary, renders $label", ({ counts, cells }) => {
    expect(catalogRowOf(family, counts)).toBe(
      `| \`orders_v2\` | Orders | 2.32 | ${cells} |`,
    );
  });
});
