/**
 * The API Explorer's schema-to-form helpers.
 *
 * These four functions decide what a developer is shown and what they can
 * type, so their failures are silent by nature: a field that is never offered
 * looks like a field PayPal does not have, and a seed that invents a value
 * sends a number nobody chose.
 *
 * The cases run against PayPal's real documents wherever the rule came from
 * one, because the rules did: `allOf` composition, `not`-forbidden fields, the
 * JSON-Patch `value` typed as a list of seven, and the depth the walk stops at
 * are all properties of the vendored catalog rather than of a fixture.
 */
import { describe, expect, it } from "vitest";
import {
  fieldKind,
  isRecord,
  optionalFieldOptions,
  plainText,
  refName,
  resolveSchema,
  seedRequired,
  setAtPointer,
} from "@/lib/explorer/form";
import { catalogOperationDetail } from "@/lib/explorer/catalog";
import type { CatalogSchema, CatalogSchemas } from "@/lib/explorer/types";
import { key } from "../support/at";

/** The request body schema and `$ref` table of a real catalog operation. */
function bodyOf(id: string): {
  schema: CatalogSchema;
  schemas: CatalogSchemas;
} {
  const detail = catalogOperationDetail(id);
  if (!detail) throw new Error(`no catalog entry for ${id}`);
  const body = detail.operation.requestBody;
  if (body?.kind !== "json") throw new Error(`${id} has no JSON body`);
  return { schema: body.schema, schemas: detail.schemas };
}

describe("fieldKind", () => {
  it("reads a single declared type as itself", () => {
    expect(fieldKind({ type: "string" })).toBe("string");
    expect(fieldKind({ type: "integer" })).toBe("integer");
    expect(fieldKind({ type: "object" })).toBe("object");
  });

  // Two documents type a JSON-Patch `value` as all seven JSON types, which is
  // the payload field of every PATCH operation. Drawing it as whichever name
  // sorted first would be a lie; not drawing it leaves a patch authorable
  // except for the change it carries.
  it("reads a list of types as any JSON value", () => {
    const { schemas } = bodyOf("PATCH /v1/catalogs/products/{product_id}");
    const patch = key(schemas, "patch");
    expect(fieldKind(key(patch.properties ?? {}, "value"))).toBe("json");
  });

  it("infers an object from properties a document never types", () => {
    expect(fieldKind({ properties: { a: { type: "string" } } })).toBe("object");
    expect(fieldKind({ required: ["a"] })).toBe("object");
  });

  it("answers null for a node it cannot draw", () => {
    expect(fieldKind({})).toBeNull();
    expect(fieldKind({ description: "prose and nothing else" })).toBeNull();
  });
});

describe("resolveSchema", () => {
  it("follows a $ref to the node it names", () => {
    const { schema, schemas } = bodyOf("POST /v2/checkout/orders");
    expect(schema.$ref).toBe("#/components/schemas/order_request");
    const resolved = resolveSchema(schema, schemas);
    expect(resolved.$ref).toBeUndefined();
    expect(resolved.required).toContain("purchase_units");
  });

  // An unresolvable `$ref` comes back carrying its `$ref`, which is the signal
  // the renderer turns into an explicit unsupported state. An empty object
  // would draw as a field with no rules, which reads as PayPal being loose
  // rather than Studio failing to load.
  it("hands back a $ref it cannot resolve, rather than an empty node", () => {
    const resolved = resolveSchema(
      { $ref: "#/components/schemas/nothing_here" },
      {},
    );
    expect(resolved.$ref).toBe("#/components/schemas/nothing_here");
    expect(refName(resolved.$ref ?? "")).toBe("nothing_here");
  });

  it("refuses to loop on a $ref that points at itself", () => {
    const schemas: CatalogSchemas = {
      a: { $ref: "#/components/schemas/b" },
      b: { $ref: "#/components/schemas/a" },
    };
    expect(
      resolveSchema({ $ref: "#/components/schemas/a" }, schemas).$ref,
    ).toBe("#/components/schemas/a");
  });

  it("flattens allOf into one node", () => {
    const schemas: CatalogSchemas = {
      base: { type: "object", properties: { a: { type: "string" } } },
    };
    const resolved = resolveSchema(
      {
        allOf: [
          { $ref: "#/components/schemas/base" },
          {
            type: "object",
            required: ["b"],
            properties: { b: { type: "string" } },
          },
        ],
      },
      schemas,
    );
    expect(Object.keys(resolved.properties ?? {}).sort()).toEqual(["a", "b"]);
    expect(resolved.required).toContain("b");
  });
});

describe("seedRequired", () => {
  it("seeds the smallest draft that satisfies the document", () => {
    const { schema, schemas } = bodyOf("POST /v2/checkout/orders");
    expect(seedRequired(schema, schemas)).toEqual({
      intent: "",
      purchase_units: [{ amount: { currency_code: "", value: "" } }],
    });
  });

  // A required scalar arrives EMPTY on purpose. A seeded `0` or `false` is a
  // value the developer did not choose, and the form's whole job is to send
  // what they did choose.
  it("leaves a required scalar empty rather than inventing one", () => {
    const seeded = seedRequired(
      {
        type: "object",
        required: ["count", "flag", "name"],
        properties: {
          count: { type: "integer" },
          flag: { type: "boolean" },
          name: { type: "string" },
        },
      },
      {},
    );
    expect(seeded).toEqual({ count: "", flag: "", name: "" });
  });

  it("prefers a default the document declares", () => {
    expect(
      seedRequired(
        {
          type: "object",
          required: ["intent"],
          properties: { intent: { type: "string", default: "CAPTURE" } },
        },
        {},
      ),
    ).toEqual({ intent: "CAPTURE" });
  });

  it("seeds nothing for a schema that requires nothing", () => {
    expect(
      seedRequired(
        { type: "object", properties: { a: { type: "string" } } },
        {},
      ),
    ).toEqual({});
  });
});

describe("setAtPointer", () => {
  it("writes without mutating what it was given", () => {
    const before = { a: { b: 1 } };
    const after = setAtPointer(before, "/a/b", 2);
    expect(after).toEqual({ a: { b: 2 } });
    expect(before).toEqual({ a: { b: 1 } });
  });

  it("creates the objects and arrays a pointer names", () => {
    expect(
      setAtPointer(undefined, "/purchase_units/0/amount/value", "1.00"),
    ).toEqual({
      purchase_units: [{ amount: { value: "1.00" } }],
    });
  });

  it("deletes a key when the next value is undefined", () => {
    expect(setAtPointer({ a: 1, b: 2 }, "/b", undefined)).toEqual({ a: 1 });
    expect(setAtPointer({ list: [1, 2, 3] }, "/list/1", undefined)).toEqual({
      list: [1, 3],
    });
  });

  it("replaces the whole value at the root pointer", () => {
    expect(setAtPointer({ a: 1 }, "", { b: 2 })).toEqual({ b: 2 });
  });
});

describe("optionalFieldOptions", () => {
  it("offers the optional fields a document declares, and none it requires", () => {
    const { schema, schemas } = bodyOf("POST /v2/checkout/orders");
    const options = optionalFieldOptions(schema, schemas, {});
    const paths = options.map((one) => one.path);

    expect(paths).toContain("/payment_source");
    expect(paths).not.toContain("/purchase_units");
    expect(paths).not.toContain("/intent");
    // Every option can be written back with the pointer it carries.
    for (const option of options.slice(0, 20)) {
      expect(option.path.startsWith("/"), option.path).toBe(true);
      expect(option.typeLabel).not.toBe("");
    }
  });

  it("stops offering a field once the draft already has it", () => {
    const { schema, schemas } = bodyOf("POST /v2/checkout/orders");
    const before = optionalFieldOptions(schema, schemas, {});
    const after = optionalFieldOptions(schema, schemas, { payment_source: {} });
    expect(before.map((one) => one.path)).toContain("/payment_source");
    expect(after.map((one) => one.path)).not.toContain("/payment_source");
  });

  it("never offers a read-only field, which only a response carries", () => {
    const options = optionalFieldOptions(
      {
        type: "object",
        properties: {
          id: { type: "string", readOnly: true },
          note: { type: "string" },
        },
      },
      {},
      {},
    );
    expect(options.map((one) => one.path)).toEqual(["/note"]);
  });

  // PayPal writes "these fields may not appear here" as `not: { anyOf: [...] }`
  // and the emulator answers NOT_SUPPORTED for one. Offering such a field is
  // offering a refusal Studio's own gate would produce.
  it("never offers a field the document forbids in this context", () => {
    const options = optionalFieldOptions(
      {
        type: "object",
        properties: { id: { type: "string" }, note: { type: "string" } },
        not: { anyOf: [{ required: ["id"] }] },
      },
      {},
      {},
    );
    expect(options.map((one) => one.path)).toEqual(["/note"]);
  });

  it("terminates on a schema that refers to itself", () => {
    const schemas: CatalogSchemas = {
      node: {
        type: "object",
        properties: {
          name: { type: "string" },
          child: { $ref: "#/components/schemas/node" },
        },
      },
    };
    const options = optionalFieldOptions(
      { $ref: "#/components/schemas/node" },
      schemas,
      {},
    );
    expect(options.length).toBeGreaterThan(0);
    expect(options.length).toBeLessThan(100);
  });
});

describe("plainText", () => {
  it("reads PayPal's HTML prose as text, never as markup", () => {
    expect(
      plainText("Value is:<ul><li><code>return=minimal</code></li></ul>"),
    ).toBe("Value is: return=minimal.");
  });

  it("flattens a Markdown link to the words it linked", () => {
    expect(
      plainText(
        "The [three-character ISO-4217 currency code](/api/rest/reference/currency-codes/) that identifies the currency.",
      ),
    ).toBe(
      "The three-character ISO-4217 currency code that identifies the currency.",
    );
  });

  it("decodes the entities the documents actually carry", () => {
    expect(plainText("a &amp; b &lt;c&gt; &quot;d&quot;")).toBe(
      'a & b <c> "d"',
    );
  });

  it("answers an empty string for empty prose", () => {
    expect(plainText("")).toBe("");
    expect(plainText("<p></p>")).toBe("");
  });
});

describe("isRecord", () => {
  it("separates an object a form can index from everything else", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord("x")).toBe(false);
    expect(isRecord(undefined)).toBe(false);
  });
});
