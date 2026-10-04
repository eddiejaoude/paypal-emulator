/**
 * The generated API Explorer catalog, and the loader that reads it.
 *
 * The catalog is 824 kB of PayPal's own documentation produced by
 * `scripts/vendor-openapi.mjs` from the same pinned commit the emulator's
 * validation slices come from. Nothing here re-states what upstream says: the
 * claims are about the properties the Explorer depends on and that a spec bump
 * could quietly break.
 *
 * Four of them are load-bearing:
 *
 *  - one pinned commit across both artifacts, so the form a developer fills in
 *    and the gate that refuses it cannot describe different PayPals;
 *  - operation ids unique across all ten families, because the picker, the
 *    permalink and the Server Action all address an operation by id alone;
 *  - `emulated` agreeing with the slices, because it is what the page tells a
 *    developer about whether their call can run offline, and a wrong answer
 *    there sends them to the sandbox for nothing (or worse, promises a local
 *    run that 404s);
 *  - every `$ref` in an operation's payload resolving inside the closure the
 *    loader assembles, because an unresolved one renders as an unsupported
 *    field and silently removes a form.
 */
import { describe, expect, it } from "vitest";
import {
  CATALOG_INDEX,
  catalogFamilyTitle,
  catalogOperation,
  catalogOperationDetail,
} from "@/lib/explorer/catalog";
import {
  EXPLORER_METHODS,
  EXPLORER_QUICK_OPERATION_IDS,
  isExplorerMethod,
  type CatalogSchema,
} from "@/lib/explorer/types";
import { VENDORED_SPECS } from "@/lib/emulator/openapi";
import { at, key } from "../support/at";

/** The commit both generated artifacts are pinned to. */
const PINNED_COMMIT = "90e8041ffe02d80c452d2b476bedd59a8d219bdc";

/** Every `#/components/schemas/…` name anywhere under `node`. */
function refsIn(node: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(node)) {
    for (const item of node) refsIn(item, into);
    return into;
  }
  if (node === null || typeof node !== "object") return into;
  for (const [name, value] of Object.entries(node)) {
    if (name === "$ref" && typeof value === "string") {
      into.add(value.slice("#/components/schemas/".length));
      continue;
    }
    refsIn(value, into);
  }
  return into;
}

describe("the generated catalog index", () => {
  it("pins the same upstream commit as the emulator's validation slices", () => {
    expect(CATALOG_INDEX.commit).toBe(PINNED_COMMIT);
    for (const spec of VENDORED_SPECS) {
      expect(spec.commit, spec.source).toBe(PINNED_COMMIT);
    }
  });

  it("covers all ten published families and every operation in them", () => {
    expect(CATALOG_INDEX.families).toHaveLength(10);
    expect(CATALOG_INDEX.operations.length).toBeGreaterThan(100);

    const families = new Set(CATALOG_INDEX.families.map((one) => one.key));
    for (const operation of CATALOG_INDEX.operations) {
      expect(families.has(operation.family), operation.id).toBe(true);
    }
  });

  it("addresses every operation by an id no other family claims", () => {
    const ids = CATALOG_INDEX.operations.map((one) => one.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("spells every id as the method and template the picker shows", () => {
    for (const operation of CATALOG_INDEX.operations) {
      expect(operation.id).toBe(`${operation.method} ${operation.path}`);
      expect(isExplorerMethod(operation.method), operation.id).toBe(true);
      expect(operation.path.startsWith("/"), operation.id).toBe(true);
    }
  });

  it("offers only the methods the recording proxy forwards", () => {
    const methods = new Set(CATALOG_INDEX.operations.map((one) => one.method));
    for (const method of methods) {
      expect(EXPLORER_METHODS).toContain(method);
    }
  });

  it("links every family at the PayPal reference page it publishes", () => {
    for (const family of CATALOG_INDEX.families) {
      expect(family.docs, family.key).toMatch(
        /^https:\/\/developer\.paypal\.com\/api\//,
      );
      expect(family.source, family.key).toBe(`openapi/${family.key}.json`);
    }
  });
});

describe("emulator coverage", () => {
  // `emulated` is generated from the same `operations` list in
  // scripts/vendor-openapi.mjs that the vendored slices are written from
  // (every vendored operation, gated or not), so this asserts the two
  // artifacts still agree rather than re-deriving the list by hand — the
  // hand-maintained census is exactly the defect issue #222 was about.
  it("marks an operation emulated when, and only when, a slice vendors it", () => {
    const vendored = new Set<string>();
    for (const spec of VENDORED_SPECS) {
      for (const [template, methods] of Object.entries(spec.paths)) {
        for (const method of Object.keys(methods)) {
          vendored.add(`${method.toUpperCase()} ${template}`);
        }
      }
    }

    for (const operation of CATALOG_INDEX.operations) {
      expect(operation.emulated, operation.id).toBe(vendored.has(operation.id));
    }
  });

  it("carries operations the emulator does not serve, rather than hiding them", () => {
    const unserved = CATALOG_INDEX.operations.filter((one) => !one.emulated);
    expect(unserved.length).toBeGreaterThan(0);
    // The whole point of the second artifact: the slices stop at the routed
    // surface, the catalog does not.
    expect(unserved.some((one) => one.family === "customer_disputes_v1")).toBe(
      true,
    );
  });
});

describe("Explorer quick requests", () => {
  it("stay safe to open and send without required input", () => {
    for (const id of EXPLORER_QUICK_OPERATION_IDS) {
      const operation = catalogOperation(id);
      expect(operation, id).not.toBeNull();
      if (!operation) continue;

      expect(operation.method, id).toBe("GET");
      expect(operation.emulated, id).toBe(true);
      expect(
        operation.parameters.filter((parameter) => parameter.required),
        id,
      ).toEqual([]);
      expect(operation.requestBody?.required ?? false, id).toBe(false);
    }
  });
});

describe("catalogOperation", () => {
  it("answers the full entry for an id the index lists", () => {
    const operation = catalogOperation("POST /v2/checkout/orders");
    expect(operation).not.toBeNull();
    expect(operation?.method).toBe("POST");
    expect(operation?.family).toBe("checkout_orders_v2");
    expect(operation?.operationId).toBe("orders.create");
    expect(operation?.docs).toBe(
      "https://developer.paypal.com/api/orders/v2/orders-create",
    );
    expect(operation?.requestBody?.kind).toBe("json");
  });

  it("answers null for an id nothing published", () => {
    expect(catalogOperation("POST /v2/checkout/not-a-thing")).toBeNull();
    expect(catalogOperation("")).toBeNull();
    expect(catalogOperation("GET /v2/checkout/orders/{id}")).not.toBeNull();
    // Case and spacing are part of the id: the picker hands back what it read.
    expect(catalogOperation("post /v2/checkout/orders")).toBeNull();
  });

  it("names the family a key belongs to, and nothing for one that does not", () => {
    expect(catalogFamilyTitle("checkout_orders_v2")).toBe("Orders");
    expect(catalogFamilyTitle("nope")).toBeNull();
  });
});

describe("catalogOperationDetail", () => {
  it("ships only the schemas the chosen operation reaches", () => {
    const detail = catalogOperationDetail("POST /v1/catalogs/products");
    expect(detail).not.toBeNull();
    if (!detail) return;

    const reachable = refsIn(detail.operation.parameters);
    refsIn(detail.operation.requestBody, reachable);
    for (const name of reachable) {
      expect(Object.keys(detail.schemas), name).toContain(name);
    }
    // Orders v2 needs 126 schemas; a four-operation family must not be
    // carrying anything like that, which is the whole reason the closure is
    // walked per operation instead of per family.
    expect(Object.keys(detail.schemas).length).toBeLessThan(20);
  });

  it("resolves every $ref it ships, transitively", () => {
    for (const summary of CATALOG_INDEX.operations) {
      const detail = catalogOperationDetail(summary.id);
      expect(detail, summary.id).not.toBeNull();
      if (!detail) continue;

      const wanted = refsIn(detail.operation.parameters);
      refsIn(detail.operation.requestBody, wanted);
      for (const schema of Object.values(detail.schemas))
        refsIn(schema, wanted);

      for (const name of wanted) {
        expect(detail.schemas[name], `${summary.id} -> ${name}`).toBeDefined();
      }
    }
  });

  it("keeps the documentation the validation slices drop", () => {
    const detail = catalogOperationDetail("POST /v2/checkout/orders");
    expect(detail).not.toBeNull();
    if (!detail) return;

    expect(detail.operation.summary).not.toBe("");
    const body = detail.operation.requestBody;
    expect(body?.kind).toBe("json");
    if (body?.kind !== "json") return;
    expect(body.examples.length).toBeGreaterThan(0);

    const request: CatalogSchema = key(detail.schemas, "order_request");
    expect(request.description, "order_request").toBeTruthy();
    expect(request.required).toContain("purchase_units");

    // `intent` is a `$ref`, so its prose sits on the referenced type. That
    // hop is the renderer's job; what matters here is that the prose survived
    // the vendoring at all, which is the one thing the slices drop.
    const intent: CatalogSchema = key(
      detail.schemas,
      "checkout_payment_intent",
    );
    expect(intent.description, "checkout_payment_intent").toBeTruthy();
    expect(intent.enum).toEqual(["CAPTURE", "AUTHORIZE"]);
  });

  it("names a multipart-only body as unsupported instead of dropping it", () => {
    const detail = catalogOperationDetail(
      "POST /v1/customer/disputes/{id}/accept-claim",
    );
    expect(detail).not.toBeNull();
    const body = detail?.operation.requestBody;
    expect(body?.kind).toBe("unsupported");
    if (body?.kind !== "unsupported") return;
    expect(body.mediaTypes).toContain("multipart/form-data");
  });

  it("resolves a $ref'd JSON body, so both Subscriptions v1 patch routes can be authored", () => {
    // PayPal publishes these two bodies as a `$ref` into
    // `#/components/requestBodies` where the other patch routes publish
    // theirs inline, and reading `requestBody.content` directly recorded
    // `null` for both: the Explorer offered no body to author on the two
    // routes whose whole purpose is the body (#419).
    for (const id of [
      "PATCH /v1/billing/plans/{id}",
      "PATCH /v1/billing/subscriptions/{id}",
    ]) {
      const detail = catalogOperationDetail(id);
      expect(detail, id).not.toBeNull();
      if (!detail) continue;

      const body = detail.operation.requestBody;
      expect(body?.kind, id).toBe("json");
      if (body?.kind !== "json") continue;
      expect(body.schema, id).toEqual({
        $ref: "#/components/schemas/patch_request",
      });

      // The pointer has to land inside the closure this operation ships or
      // the form renders an unsupported field where the patch editor goes.
      const request: CatalogSchema = key(detail.schemas, "patch_request");
      expect(request.type, id).toBe("array");
      const patch: CatalogSchema = key(detail.schemas, "patch");
      expect(patch.required, id).toContain("op");
    }
  });

  it("boundary, names a $ref'd multipart body unsupported rather than JSON with no schema", () => {
    // `evidences` is the multipart-only component `provide-evidence` and
    // `appeal` both point at. Following the pointer and then reading
    // `content["application/json"]` would answer an empty schema, so the
    // operation would draw a body with no fields and a Send button that
    // cannot work. accept-claim above is the inline spelling of the same
    // refusal, which is what makes this the boundary rather than a repeat.
    //
    // Both operations, because the catalog records a body per operation even
    // where two share one component: one of them dropping back to `null`
    // would otherwise pass on its sibling.
    for (const id of [
      "POST /v1/customer/disputes/{id}/provide-evidence",
      "POST /v1/customer/disputes/{id}/appeal",
    ]) {
      const detail = catalogOperationDetail(id);
      expect(detail, id).not.toBeNull();
      const body = detail?.operation.requestBody;
      expect(body?.kind, id).toBe("unsupported");
      if (body?.kind !== "unsupported") continue;
      expect(body.mediaTypes, id).toEqual(["multipart/form-data"]);
    }
  });

  it("boundary, records null only where a document publishes no body at all", () => {
    expect(
      catalogOperationDetail("GET /v1/customer/disputes")?.operation
        .requestBody,
    ).toBeNull();
  });

  it("boundary, no JSON body anywhere ships an empty schema", () => {
    // The other way the old second meaning of `null` could come back: a body
    // recorded as authorable with nothing to author. `prune({})` answers
    // exactly that, so this is the regression the refusal on an
    // `application/json` entry with no schema exists to prevent, asserted
    // across all ten families rather than on the four operations this branch
    // moved.
    for (const summary of CATALOG_INDEX.operations) {
      const body = catalogOperationDetail(summary.id)?.operation.requestBody;
      if (body?.kind !== "json") continue;
      expect(Object.keys(body.schema).length, summary.id).toBeGreaterThan(0);
    }
  });

  it("answers null for an operation nothing published", () => {
    expect(catalogOperationDetail("PATCH /nope")).toBeNull();
  });
});

describe("header parameters", () => {
  // `parametersOf` in the vendor script drops headers for the slices because
  // the emulator's HTTP layer owns them. The catalog keeps them, because a
  // developer authoring `Prefer: return=representation` has to be able to see
  // it, and `Authorization` has to be visibly accounted for rather than
  // missing.
  it("are kept, where the validation slices drop them", () => {
    const detail = catalogOperationDetail("POST /v2/checkout/orders");
    const headers = (detail?.operation.parameters ?? []).filter(
      (one) => one.in === "header",
    );
    expect(headers.length).toBeGreaterThan(0);
    expect(headers.map((one) => one.name)).toContain("PayPal-Request-Id");

    const slice = at(
      VENDORED_SPECS.filter(
        (one) => one.source === "openapi/checkout_orders_v2.json",
      ),
      0,
    );
    const sliced = key(slice.paths, "/v2/checkout/orders");
    for (const operation of Object.values(sliced)) {
      for (const parameter of operation.parameters) {
        expect(parameter.in).not.toBe("header");
      }
    }
  });
});

describe("the schema shapes the form renderer bets on", () => {
  /** Every schema node in every family file the loader can reach. */
  function everyNode(): CatalogSchema[] {
    const nodes: CatalogSchema[] = [];
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      if (node === null || typeof node !== "object") return;
      nodes.push(node as CatalogSchema);
      for (const value of Object.values(node)) visit(value);
    };
    for (const summary of CATALOG_INDEX.operations) {
      const detail = catalogOperationDetail(summary.id);
      if (!detail) continue;
      visit(detail.operation.parameters);
      visit(detail.operation.requestBody);
      visit(detail.schemas);
    }
    return nodes;
  }

  // The form has no variant picker, and this is why: PayPal publishes no
  // `oneOf` at all, and every `anyOf` it does publish sits inside a `not` —
  // the "these fields may not appear together" idiom `resolveSchema` already
  // folds into forbidden names, not a choice a developer makes. A variant
  // renderer would have been code no test could reach.
  //
  // A spec bump that introduces a real union fails HERE, which is the point:
  // the decision gets made again with the new document in front of whoever
  // makes it, rather than the form quietly showing an unsupported field.
  it("publish no union a developer has to choose between", () => {
    const withOneOf = everyNode().filter((node) => node.oneOf !== undefined);
    expect(withOneOf).toHaveLength(0);

    for (const summary of CATALOG_INDEX.operations) {
      const detail = catalogOperationDetail(summary.id);
      if (!detail) continue;
      const loose: string[] = [];
      const visit = (node: unknown, insideNot: boolean): void => {
        if (Array.isArray(node)) {
          for (const item of node) visit(item, insideNot);
          return;
        }
        if (node === null || typeof node !== "object") return;
        const schema = node as CatalogSchema;
        if (schema.anyOf !== undefined && !insideNot) loose.push(summary.id);
        for (const [name, value] of Object.entries(node)) {
          visit(value, insideNot || name === "not");
        }
      };
      visit(detail.operation.requestBody, false);
      visit(detail.schemas, false);
      expect(loose, summary.id).toEqual([]);
    }
  });

  // Two documents type a JSON-Patch `value` as the list of all seven JSON
  // types, which is "any JSON value" spelled out. `Schema.type` says so, and
  // the form renders those as a raw JSON field: without one, every PATCH
  // operation would be authorable except the field carrying the change.
  it("type a JSON-Patch value as a list rather than one type", () => {
    const lists = everyNode().filter((node) => Array.isArray(node.type));
    expect(lists.length).toBeGreaterThan(0);
    for (const node of lists) {
      expect(node.type).toEqual([
        "number",
        "integer",
        "string",
        "boolean",
        "null",
        "array",
        "object",
      ]);
    }
  });

  // `tests/unit/no-live-host.test.ts` proves the live authority is in no
  // tracked file. This is the other half of that decision: the example that
  // carried it was KEPT, with the sandbox host in its place, rather than
  // dropped. Webhooks Management publishes it for verify-webhook-signature,
  // whose body is the one nobody wants to type by hand.
  it("keep the example that named a live host, pointed at the sandbox", () => {
    const detail = catalogOperationDetail(
      "POST /v1/notifications/verify-webhook-signature",
    );
    const body = detail?.operation.requestBody;
    expect(body?.kind).toBe("json");
    if (body?.kind !== "json") return;

    expect(body.examples.length).toBeGreaterThan(0);
    const serialised = JSON.stringify(body.examples);
    expect(serialised).toContain(
      ["api-m", "sandbox", "paypal", "com"].join("."),
    );
  });
});
