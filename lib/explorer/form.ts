/**
 * One PayPal request-body schema, turned into something a form can draw.
 *
 * Pure functions over `CatalogSchema` and the `$ref` table that came with it:
 * no React, no DOM, no catalog loading. The renderer that consumes them is
 * `components/dashboard/explorer/schema-form.tsx`, and the split is the point
 * — every rule about WHICH fields exist is decided here and is testable
 * without a DOM, while the component decides only how a field is painted.
 *
 * The vendored documents are the specification for this module, not the JSON
 * Schema standard: where the two disagree, the shape PayPal actually publishes
 * wins, and the comment says which document showed it.
 */

import type {
  CatalogSchema,
  CatalogSchemas,
  ExplorerViolation,
} from "@/lib/explorer/types";

const REF_PREFIX = "#/components/schemas/";

/**
 * The same cap `deref` uses in lib/emulator/openapi/schema.ts. Two modules
 * following the same `$ref` table to different depths would mean the form can
 * draw a field the validator cannot see, so the number is copied deliberately
 * rather than picked again.
 */
const MAX_REF_HOPS = 16;

/**
 * How deep `optionalFieldOptions` and `seedRequired` walk before they stop.
 *
 * Not a cycle guard: the `$ref` graph of all eleven documents in
 * lib/explorer/catalog/ was walked and none of them contains a cycle, so an
 * unbounded walk terminates on today's catalog. It is a SIZE bound, and the
 * numbers behind it are `POST /v2/checkout/orders`, measured through this
 * function: an empty draft offers 221 fields at depth 4 and 300 at both 6 and
 * 8, and a draft holding a purchase unit, a line item and a card offers 242,
 * 356 and 361. Four is too shallow — it loses every field under
 * `purchase_units.0.amount.breakdown`, which is where taxes and shipping live.
 * Six reaches the deepest path anyone hand-authors and leaves only the five
 * fields under `supplementary_data.card.level_3.shipping_address`, which have
 * a whole nested object of their own to be added through first.
 *
 * It is also the only thing standing between a re-vendored document that DID
 * introduce a cycle and a render that never returns.
 */
const MAX_DEPTH = 6;

/** The kinds the form can draw. Anything else is an explicit unsupported state. */
export type FieldKind =
  | "object"
  | "array"
  | "string"
  | "number"
  | "integer"
  | "boolean"
  /** `type` published as a LIST, which is "any JSON value". See `fieldKind`. */
  | "json";

/**
 * The one record guard the Explorer form pair shares.
 *
 * A draft body is arbitrary developer-authored JSON, so there is no parsed
 * type to consume here: every node the renderer walks is `unknown` until this
 * proves it can be indexed. Exported rather than repeated in the renderer,
 * because two copies of a narrowing guard is how the two files start
 * disagreeing about what an object is.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What a node IS, once its `$ref` and `allOf` are gone.
 *
 * Three cases, all earned from the vendored documents:
 *
 * A LIST of types is `json`. Catalog Products v1 and Webhooks Management v1
 * both type a JSON-Patch `value` as the seven names spelled out, which is
 * "any JSON value" and is the payload field of every PATCH operation. Drawing
 * it as whichever type sorted first would be a lie; refusing to draw it at all
 * would leave a patch authorable except for the change it carries.
 *
 * A single name is itself.
 *
 * `properties`/`required` with no `type` is an object: three vendored schemas
 * describe one and never say so (`subscriber_request`'s allOf branches,
 * `google_pay_decrypted_token_data.card`). The emulator's walker makes the
 * same inference at lib/emulator/openapi/schema.ts, and a form that did not
 * would silently drop their fields.
 */
export function fieldKind(schema: CatalogSchema): FieldKind | null {
  if (Array.isArray(schema.type)) return "json";
  if (typeof schema.type === "string") return schema.type;
  if (schema.properties !== undefined || schema.required !== undefined) {
    return "object";
  }
  if (schema.items !== undefined) return "array";
  if (schema.enum !== undefined) return "string";
  return null;
}

/** `#/components/schemas/order_request` as `order_request`. */
export function refName(ref: string): string {
  return ref.startsWith(REF_PREFIX) ? ref.slice(REF_PREFIX.length) : ref;
}

/**
 * Follow `$ref` to the node it names.
 *
 * A `$ref` that cannot be resolved — a name missing from the detail's schema
 * table, or a chain longer than the hop cap — comes back AS ITSELF, still
 * carrying its `$ref`. That is the signal the renderer reads: an empty object
 * would draw as a field with no type, no rules and no explanation, which looks
 * like a field PayPal documented loosely rather than one Studio failed to
 * load. `resolveSchema` never returns a live `$ref` for anything it resolved,
 * so `resolved.$ref !== undefined` means exactly "undrawable, and here is the
 * name to say so with".
 */
function followRef(
  schema: CatalogSchema,
  schemas: CatalogSchemas,
): CatalogSchema {
  let current = schema;
  for (let hop = 0; current.$ref !== undefined && hop < MAX_REF_HOPS; hop++) {
    const target = schemas[refName(current.$ref)];
    if (target === undefined) return current;
    current = target;
  }
  return current;
}

/** Copy `from` onto `into`, merging the keywords that compose rather than replace. */
function absorb(
  into: CatalogSchema,
  from: CatalogSchema,
  forbidden: CatalogSchema[],
): void {
  const rest: CatalogSchema = { ...from };
  delete rest.allOf;
  delete rest.properties;
  delete rest.required;
  delete rest.not;
  // A `$ref` survives this copy on purpose. It is only still here when the
  // branch could not be resolved, and a composed node missing one of its
  // branches is a node the form must not half-draw: the renderer sees the
  // `$ref` and says which definition is missing.
  Object.assign(into, rest);

  if (from.properties) {
    into.properties = { ...into.properties, ...from.properties };
  }
  if (from.required) {
    into.required = [...new Set([...(into.required ?? []), ...from.required])];
  }
  // Several branches can each forbid fields: `card_request` is an allOf whose
  // first branch is itself an allOf carrying a `not`. Collected here and
  // re-emitted as one `not` below, in the shape `forbiddenFields` reads.
  if (from.not) forbidden.push(from.not);
}

function flatten(
  schema: CatalogSchema,
  schemas: CatalogSchemas,
  depth: number,
): CatalogSchema {
  const node = followRef(schema, schemas);
  if (node.$ref !== undefined) return node;
  if (!node.allOf || node.allOf.length === 0 || depth >= MAX_REF_HOPS) {
    return node;
  }

  const merged: CatalogSchema = {};
  const forbidden: CatalogSchema[] = [];
  for (const branch of node.allOf) {
    absorb(merged, flatten(branch, schemas, depth + 1), forbidden);
  }
  // The node's OWN keywords land last, so they win over the branches they
  // compose: `order_request.payer` is `allOf: [$ref payer, { description,
  // deprecated }]`, where the contextual branch is the one that means
  // something on this field. Same rule one level up for a node that carries
  // both `allOf` and its own `title`.
  absorb(merged, node, forbidden);

  const first = forbidden[0];
  if (forbidden.length === 1 && first !== undefined) {
    merged.not = first;
  } else if (forbidden.length > 1) {
    merged.not = {
      anyOf: forbidden.flatMap((not) =>
        not.anyOf
          ? not.anyOf
          : not.required
            ? [{ required: not.required }]
            : [],
      ),
    };
  }
  return merged;
}

/**
 * One node with `$ref` followed and `allOf` flattened into it.
 *
 * Flattening is not an optimisation: Orders v2 alone has 206 `allOf`s, and
 * `order_request.purchase_units.items` is an allOf of a `$ref` and a title, so
 * a renderer that read `properties` off the unflattened node would draw an
 * empty purchase unit.
 */
export function resolveSchema(
  schema: CatalogSchema,
  schemas: CatalogSchemas,
): CatalogSchema {
  return flatten(schema, schemas, 0);
}

/**
 * The names a `not` forbids in this position.
 *
 * PayPal writes "this field may not appear here" as `not: { required: [x] }`,
 * or a `not` over an `anyOf` of those when several are forbidden: a card's
 * `billing_address` is the full `address_portable` minus `address_line_3`,
 * `admin_area_3`, `admin_area_4` and `address_details`. The emulator refuses
 * those fields (lib/emulator/openapi/schema.ts, `forbiddenFields`), so
 * offering them in the form would be offering a guaranteed refusal. Any other
 * shape of `not` is left alone rather than guessed at, which matches the
 * walker.
 */
function forbiddenFieldNames(schema: CatalogSchema): string[] {
  const not = schema.not;
  if (!not) return [];
  if (not.required) return not.required;
  if (not.anyOf) return not.anyOf.flatMap((branch) => branch.required ?? []);
  return [];
}

/**
 * The smallest draft that satisfies `schema`'s `required` list, recursively.
 *
 * A required scalar seeds as an EMPTY STRING, never as `0`, `false` or a
 * plausible-looking sample. The form is a draft, not a guess: a fabricated
 * number is a value the developer never chose and would not notice before it
 * reached PayPal, where an amount of `0` is a real request with a real answer.
 * An empty input is the honest state, and `blankRequiredFields` below is what
 * makes that honest rather than lossy: the Explorer's pre-dispatch gate names
 * the field in a MISSING_REQUIRED_PARAMETER before anything leaves the
 * machine, because the published document's own rules do not. The walker in
 * lib/emulator/openapi/schema.ts counts `""` as PRESENT, so a required string
 * with no `minLength`, `pattern` or `enum` would otherwise reach the target
 * blank.
 *
 * A declared `default` is different: it is PayPal's own answer for the field,
 * published in the document, so it seeds as itself.
 */
export function seedRequired(
  schema: CatalogSchema,
  schemas: CatalogSchemas,
): unknown {
  return seed(schema, schemas, 0);
}

function seed(
  schema: CatalogSchema,
  schemas: CatalogSchemas,
  depth: number,
): unknown {
  const node = resolveSchema(schema, schemas);
  if (node.$ref !== undefined) return "";
  if (node.default !== undefined) return node.default;

  const kind = fieldKind(node);
  if (kind === "object") {
    const out: Record<string, unknown> = {};
    if (depth >= MAX_DEPTH) return out;
    const forbidden = forbiddenFieldNames(node);
    for (const name of node.required ?? []) {
      const property = node.properties?.[name];
      if (property === undefined || forbidden.includes(name)) continue;
      // Response-only fields are never seeded for the same reason they are
      // never offered: PayPal answers 400 for a read-only field in a request.
      if (resolveSchema(property, schemas).readOnly === true) continue;
      out[name] = seed(property, schemas, depth + 1);
    }
    return out;
  }

  if (kind === "array") {
    const items = node.items;
    if (items === undefined || depth >= MAX_DEPTH) return [];
    // `minItems` is a refusal the emulator already enforces
    // (INVALID_ARRAY_MIN_ITEMS), so seeding one row for an array that needs
    // three would hand the developer a draft that cannot be sent.
    const wanted = Math.max(1, node.minItems ?? 1);
    const rows =
      node.maxItems === undefined ? wanted : Math.min(wanted, node.maxItems);
    return Array.from({ length: rows }, () => seed(items, schemas, depth + 1));
  }

  return "";
}

/** One required field a draft is holding blank. */
export interface BlankRequiredField {
  /** JSON pointer into the draft, array members addressed by row. */
  pointer: string;
  /**
   * The field's own resolved schema, so the caller can ask whether some other
   * published rule already refuses the blank and one field reports once.
   */
  schema: CatalogSchema;
}

/**
 * Every required STRING field `value` holds as a blank, as a pointer into it.
 *
 * This is the presence rule the published documents do not carry. `walk` in
 * lib/emulator/openapi/schema.ts treats only `undefined` and `null` as
 * missing, so `""` satisfies a `required` list, and the shipped catalog has
 * required strings with no other rule to catch it: `url` on
 * `POST /v1/notifications/webhooks`, `cert_url` and `transmission_time` on
 * `POST /v1/notifications/verify-webhook-signature`,
 * `items[].amount.value` and `items[].amount.currency` on
 * `POST /v1/payments/payouts`. `seedRequired` above hands the developer
 * exactly those blanks, and the rule applied to them is the second half of
 * `isBlank` in lib/emulator/validate.ts: a string with nothing but
 * whitespace in it. The first half, absent or null, is already the walker's
 * MISSING_REQUIRED_PARAMETER and is not repeated here.
 *
 * Strings only. A required number seeded `""` is already
 * INVALID_PARAMETER_SYNTAX to the walker, and a field typed as the list of
 * every JSON type accepts an empty string as a real value: a JSON-Patch
 * `value` of `""` is a developer clearing a field, not a mistake.
 *
 * Read-only and `not`-forbidden fields are skipped for the reason `seed` does
 * not seed them: the form never draws them, so a refusal pointing at one
 * would have nothing on screen to land on.
 *
 * No depth bound, unlike the two walks above: this one is driven by the DRAFT
 * rather than by the schema graph, and a draft is finite JSON the action has
 * already capped at 100 000 characters.
 */
export function blankRequiredFields(
  schema: CatalogSchema,
  schemas: CatalogSchemas,
  value: unknown,
): BlankRequiredField[] {
  const out: BlankRequiredField[] = [];
  collectBlank(schema, schemas, value, "", out);
  return out;
}

function collectBlank(
  schema: CatalogSchema,
  schemas: CatalogSchemas,
  value: unknown,
  pointer: string,
  out: BlankRequiredField[],
): void {
  const node = resolveSchema(schema, schemas);
  const kind = fieldKind(node);

  if (kind === "array") {
    const items = node.items;
    if (items === undefined || !Array.isArray(value)) return;
    value.forEach((member, index) => {
      collectBlank(items, schemas, member, `${pointer}/${index}`, out);
    });
    return;
  }

  if (kind !== "object" || !isRecord(value)) return;

  const required = node.required ?? [];
  const forbidden = forbiddenFieldNames(node);

  for (const [name, property] of Object.entries(node.properties ?? {})) {
    if (forbidden.includes(name)) continue;
    const held = value[name];
    if (held === undefined) continue;
    const child = resolveSchema(property, schemas);
    if (child.readOnly === true) continue;

    const childPointer = `${pointer}/${name}`;
    if (
      required.includes(name) &&
      fieldKind(child) === "string" &&
      typeof held === "string" &&
      held.trim() === ""
    ) {
      out.push({ pointer: childPointer, schema: child });
      continue;
    }
    collectBlank(property, schemas, held, childPointer, out);
  }
}

/**
 * Immutably set `next` at a JSON-pointer path, creating the objects and arrays
 * on the way. `next === undefined` removes the key, and removes an array
 * member by splicing it out rather than leaving a hole that serialises as
 * `null`.
 *
 * Segments are used verbatim: `~0`/`~1` escaping is not decoded because every
 * pointer this takes is built by this module from property names in the
 * vendored documents, and none of the 11 documents has a property name
 * containing `/` or `~`. Decoding would only add a way to corrupt a name. For
 * the same reason an all-digits segment is an array index: not one property
 * name in the 11 documents is a number, so the two cannot be confused.
 */
export function setAtPointer(
  value: unknown,
  pointer: string,
  next: unknown,
): unknown {
  const segments = pointer.split("/").filter((segment) => segment.length > 0);
  return setAt(value, segments, 0, next);
}

function setAt(
  value: unknown,
  segments: string[],
  index: number,
  next: unknown,
): unknown {
  const segment = segments[index];
  if (segment === undefined) return next;

  const last = index === segments.length - 1;

  if (/^\d+$/.test(segment)) {
    const position = Number(segment);
    const rows = Array.isArray(value) ? [...value] : [];
    if (last && next === undefined) {
      if (position < rows.length) rows.splice(position, 1);
      return rows;
    }
    // A gap can only appear when a caller names a row past the end; filling it
    // with empty objects keeps the array dense, because a hole survives
    // JSON.stringify as `null` and PayPal reads that as a member.
    while (rows.length < position) rows.push({});
    rows[position] = setAt(rows[position], segments, index + 1, next);
    return rows;
  }

  const fields: Record<string, unknown> = isRecord(value) ? { ...value } : {};
  const child = setAt(fields[segment], segments, index + 1, next);
  if (child === undefined) delete fields[segment];
  else fields[segment] = child;
  return fields;
}

/** One row of the "Add field" list. */
export interface FieldOption {
  /**
   * A JSON pointer relative to the node the options were built for, ready for
   * `setAtPointer` unchanged. Pointers, not dots, because they are also what
   * a violation names and what the field ids are built from: one addressing
   * scheme through the whole form.
   */
  path: string;
  /** The same path for a human: `purchase_units.0.amount.value`. */
  label: string;
  /** PayPal's own prose, still carrying its HTML. The renderer strips it. */
  description?: string;
  /** `string`, `integer`, `object`, `string[]`, `one of 3`. */
  typeLabel: string;
}

/**
 * Every optional field in the tree that `present` does not already hold, with
 * the dotted path that names it.
 *
 * This is the whole reason the Explorer is not Swagger UI: an empty Orders v2
 * `POST /v2/checkout/orders` draft has 300 optional fields to choose from, and
 * finding `payment_source.paypal.experience_context.shipping_preference` in a
 * nested accordion is a two-minute job. As a filtered list it is one word.
 *
 * Absent objects are walked THROUGH: `payment_source` need not exist for
 * `payment_source.card.name` to be offered, because `setAtPointer` builds the
 * chain when it is picked. Arrays are the exception — only rows that already
 * exist are walked into, since a pointer into row 3 of a two-row array would
 * quietly create a row the developer never asked for.
 */
export function optionalFieldOptions(
  schema: CatalogSchema,
  schemas: CatalogSchemas,
  present: unknown,
): FieldOption[] {
  const out: FieldOption[] = [];
  collect(schema, schemas, present, "", "", 1, out);
  return out;
}

function collect(
  schema: CatalogSchema,
  schemas: CatalogSchemas,
  present: unknown,
  pointer: string,
  label: string,
  depth: number,
  out: FieldOption[],
): void {
  const node = resolveSchema(schema, schemas);
  if (node.$ref !== undefined) return;

  const kind = fieldKind(node);

  if (kind === "array") {
    const items = node.items;
    if (items === undefined || !Array.isArray(present) || depth >= MAX_DEPTH) {
      return;
    }
    present.forEach((member, index) => {
      collect(
        items,
        schemas,
        member,
        `${pointer}/${index}`,
        `${label}.${index}`,
        depth + 1,
        out,
      );
    });
    return;
  }

  if (kind !== "object") return;

  const fields = isRecord(present) ? present : undefined;
  // Arrays, not Sets: a vendored `required` list is two to five names and a
  // `not` forbids at most four, so building two hash sets per object node
  // costs more than the scans it saves.
  const required = node.required ?? [];
  const forbidden = forbiddenFieldNames(node);

  for (const [name, property] of Object.entries(node.properties ?? {})) {
    if (forbidden.includes(name)) continue;
    const child = resolveSchema(property, schemas);
    if (child.readOnly === true) continue;

    const childPointer = `${pointer}/${name}`;
    const childLabel = label === "" ? name : `${label}.${name}`;
    const childValue = fields?.[name];

    if (!required.includes(name) && childValue === undefined) {
      const description = child.description;
      out.push({
        path: childPointer,
        label: childLabel,
        typeLabel: typeLabel(child, schemas),
        ...(description === undefined ? {} : { description }),
      });
    }

    if (depth < MAX_DEPTH) {
      collect(
        property,
        schemas,
        childValue,
        childPointer,
        childLabel,
        depth + 1,
        out,
      );
    }
  }
}

/** The short type a field wears in the list: `string`, `object[]`, `one of 3`. */
function typeLabel(node: CatalogSchema, schemas: CatalogSchemas): string {
  if (node.enum) return `one of ${node.enum.length}`;

  const kind = fieldKind(node);
  if (kind === "json") return "any JSON";
  if (kind === "array") {
    const items = node.items;
    if (items === undefined) return "list";
    return `${typeLabel(resolveSchema(items, schemas), schemas)}[]`;
  }
  // "value" rather than "unknown": the field exists and PayPal takes it, the
  // form just cannot name its shape.
  return kind ?? "value";
}

/**
 * PayPal's `description` prose as readable text.
 *
 * The eleven catalog documents carry 381 `<code>` tags, 162 `<td>`, 154 `<li>`
 * and 75 `<a>` in their descriptions, and the same field also holds Markdown
 * links: `amount.currency_code` is written as "The [three-character ISO-4217
 * currency code](/api/rest/reference/currency-codes/) that identifies the
 * currency". Both are flattened to their text.
 *
 * Never through `dangerouslySetInnerHTML`: the catalog is generated from a
 * vendored upstream document, so trusting its markup means trusting whatever a
 * future re-vendor pulls in, on a page that holds the developer's sandbox
 * credentials.
 *
 * Closing block tags leave punctuation behind and every other tag leaves a
 * space, because `might be:<ul><li>An integer` renders as "might be:An
 * integer" when tags are simply deleted.
 *
 * It lives here, beside the schema helpers, because every pane that shows a
 * catalog description needs the same answer: two spellings of this drifted
 * once already, and the operation summary and the field help then read the
 * same PayPal sentence differently.
 */
export function plainText(html: string): string {
  const text = html
    .replace(/<\/(li|p|tr|blockquote|h[1-6])>/gi, ". ")
    .replace(/<br\s*\/?>/gi, ". ")
    .replace(/<\/(td|th)>/gi, ", ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,])/g, "$1")
    .replace(/([.,])(?:\s*[.,])+/g, "$1")
    .trim();

  // The punctuation this function ADDS is the only thing an empty element
  // leaves behind: `<p></p>` came out as a lone ".", which renders as a help
  // line made of one full stop. Nothing to say is said by saying nothing.
  return /[^.,\s]/.test(text) ? text : "";
}

// ─── Rendering decisions the renderer does not make ─────────────────────────

/**
 * The pure half of the form: what a field is CALLED, what its rules line says,
 * and which drawn field a server refusal belongs to.
 *
 * None of it touches React, and all of it is what a spec bump changes. It sits
 * beside `resolveSchema` and `optionalFieldOptions` rather than inside
 * `components/dashboard/explorer/schema-form.tsx` for that reason: the
 * renderer renders, and these three answers are testable as functions.
 */

/**
 * The three `format` values in the catalog that really are JSON Schema
 * formats. Every other one PayPal publishes is the name of a PayPal type
 * (`ppaas_common_currency_code_v2`, `merchant_common_email_address_v2`), and
 * labelling those "format" tells a developer nothing: they are the type, and
 * they are searchable in PayPal's own reference under that name.
 */
const JSON_SCHEMA_FORMATS: Record<string, true> = {
  "date-time": true,
  int32: true,
  uri: true,
};

// ─── Text ────────────────────────────────────────────────────────────────────

/**
 * `purchase_units` as `purchase unit`, so a button can say what it adds
 * instead of "Add item". `ss` endings are left alone, or `address` would add
 * an "addres".
 */
export function singularOf(name: string): string {
  const words = name.replace(/_/g, " ");
  if (words.endsWith("ies")) return `${words.slice(0, -3)}y`;
  if (words.endsWith("s") && !words.endsWith("ss")) return words.slice(0, -1);
  return words;
}

export interface MatchedViolations {
  byPointer: Map<string, ExplorerViolation[]>;
  unclaimed: ExplorerViolation[];
}

/**
 * A violation's `field` as a pointer to a field this form is actually drawing.
 *
 * PayPal addresses an array member by its identity rather than its position:
 * `/purchase_units/@reference_id=='default'/amount` is what sandbox writes and
 * what the emulator reproduces (`memberKey`, lib/emulator/openapi/schema.ts).
 * The form addresses it by row, so the selector is resolved against the draft
 * itself: find the member whose `reference_id` is `default`, and use its row
 * number. A wildcard match would have been three lines shorter and would paint
 * the same error onto all three purchase units.
 *
 * The schema is walked alongside the draft because a pointer resolving is not
 * the same as a field existing: `/gateway_only` resolves against any object,
 * and pinning an error to a field that is not on screen loses it as surely as
 * dropping it. A segment counts as drawn when the schema declares it, it is
 * not read-only, and it is either required (the form draws required fields
 * empty) or already on the draft.
 *
 * Null means nothing on screen owns this pointer, which is the caller's cue to
 * show it at the top of the form rather than drop it.
 */
function normalizePointer(
  field: string,
  root: unknown,
  rootSchema: CatalogSchema,
  schemas: CatalogSchemas,
): string | null {
  if (field === "/" || !field.startsWith("/")) return null;

  const out: string[] = [];
  let current: unknown = root;
  let schema = resolveSchema(rootSchema, schemas);

  for (const segment of field.slice(1).split("/")) {
    const selector = /^@([A-Za-z0-9_]+)==(.*)$/.exec(segment);
    const key = selector?.[1];
    const rawWanted = selector?.[2];
    const items = schema.items;

    if (key !== undefined && rawWanted !== undefined) {
      if (!Array.isArray(current) || items === undefined) return null;
      const wanted = rawWanted.replace(/^'(.*)'$/, "$1");
      let row = current.findIndex(
        (member) => isRecord(member) && String(member[key] ?? "") === wanted,
      );
      // `@reference_id=='default'` is also how PayPal names the purchase unit
      // that carries no reference_id at all, and there is only ever one of
      // those in an order.
      if (row < 0 && wanted === "default" && current.length > 0) row = 0;
      if (row < 0) return null;
      out.push(String(row));
      current = current[row];
      schema = resolveSchema(items, schemas);
      continue;
    }

    if (fieldKind(schema) === "array") {
      if (!Array.isArray(current) || items === undefined) return null;
      if (!/^\d+$/.test(segment)) return null;
      const position = Number(segment);
      if (position >= current.length) return null;
      out.push(segment);
      current = current[position];
      schema = resolveSchema(items, schemas);
      continue;
    }

    const property = schema.properties?.[segment];
    if (property === undefined) return null;
    const child = resolveSchema(property, schemas);
    if (child.readOnly === true) return null;

    const held = isRecord(current) ? current[segment] : undefined;
    const isRequired = (schema.required ?? []).includes(segment);
    // Not on the draft and not required means the form is not drawing it: a
    // MISSING_REQUIRED_PARAMETER lands on a field that IS drawn, empty.
    if (held === undefined && !isRequired) return null;

    out.push(segment);
    current = held;
    schema = child;
  }

  return `/${out.join("/")}`;
}

export function matchViolations(
  violations: ExplorerViolation[],
  root: unknown,
  rootSchema: CatalogSchema,
  schemas: CatalogSchemas,
): MatchedViolations {
  const byPointer = new Map<string, ExplorerViolation[]>();
  const unclaimed: ExplorerViolation[] = [];

  for (const violation of violations) {
    // Query and path violations belong to the parameter fields the page draws.
    // Reporting them here as well would say the same thing twice, in the wrong
    // place.
    if (violation.location !== "body") continue;

    const pointer = normalizePointer(
      violation.field,
      root,
      rootSchema,
      schemas,
    );
    if (pointer === null) {
      unclaimed.push(violation);
      continue;
    }
    const already = byPointer.get(pointer);
    if (already) already.push(violation);
    else byPointer.set(pointer, [violation]);
  }

  return { byPointer, unclaimed };
}

/** The type, format and limits a field carries, as one line of hint text. */
export function hintText(
  schema: CatalogSchema,
  kind: FieldKind | null,
): string {
  const parts: string[] = [];

  if (schema.enum) parts.push(`one of ${schema.enum.length}`);
  else if (kind === "json") parts.push("any JSON");
  else parts.push(kind ?? "value");

  if (schema.format !== undefined) {
    parts.push(
      JSON_SCHEMA_FORMATS[schema.format] === true
        ? `format ${schema.format}`
        : `PayPal type ${schema.format}`,
    );
  }

  const { minLength, maxLength, minimum, maximum, minItems, maxItems } = schema;
  if (minLength !== undefined && maxLength !== undefined) {
    parts.push(`${minLength} to ${maxLength} characters`);
  } else if (maxLength !== undefined) {
    parts.push(`up to ${maxLength} characters`);
  } else if (minLength !== undefined) {
    parts.push(`at least ${minLength} characters`);
  }
  if (minimum !== undefined && maximum !== undefined) {
    parts.push(`${minimum} to ${maximum}`);
  } else if (maximum !== undefined) {
    parts.push(`at most ${maximum}`);
  } else if (minimum !== undefined) {
    parts.push(`at least ${minimum}`);
  }
  if (minItems !== undefined && maxItems !== undefined) {
    parts.push(`${minItems} to ${maxItems} entries`);
  } else if (maxItems !== undefined) {
    parts.push(`up to ${maxItems} entries`);
  } else if (minItems !== undefined) {
    parts.push(`at least ${minItems} entries`);
  }
  if (schema.pattern !== undefined) parts.push(`pattern ${schema.pattern}`);

  return parts.join(" · ");
}
