import "server-only";

/**
 * Reading the generated API Explorer catalog.
 *
 * Server-only on purpose. The ten family files are 824 kB of PayPal's own
 * documentation; the browser gets the 31 kB index (enough to search and pick)
 * and then exactly one operation at a time, assembled here with only the
 * `$ref` closure that operation actually reaches. The worst case is
 * `POST /v2/checkout/orders` at 126 referenced schemas — the median is two.
 *
 * Regenerate with `npm run paypal:vendor`; nothing under
 * `lib/explorer/catalog/` is hand-written.
 */

import indexFile from "@/lib/explorer/catalog/index.json";
import ordersV2 from "@/lib/explorer/catalog/checkout_orders_v2.json";
import paymentsV2 from "@/lib/explorer/catalog/payments_payment_v2.json";
import subscriptionsV1 from "@/lib/explorer/catalog/billing_subscriptions_v1.json";
import productsV1 from "@/lib/explorer/catalog/catalogs_products_v1.json";
import disputesV1 from "@/lib/explorer/catalog/customer_disputes_v1.json";
import webhooksV1 from "@/lib/explorer/catalog/notifications_webhooks_v1.json";
import vaultV3 from "@/lib/explorer/catalog/vault_payment_tokens_v3.json";
import reportingV1 from "@/lib/explorer/catalog/reporting_transactions_v1.json";
import invoicingV2 from "@/lib/explorer/catalog/invoicing_v2.json";
import payoutsV1 from "@/lib/explorer/catalog/payments_payouts_batch_v1.json";

import type {
  CatalogIndex,
  CatalogOperation,
  CatalogOperationDetail,
  CatalogSchema,
  CatalogSchemas,
} from "@/lib/explorer/types";

/** One generated family file. */
interface CatalogFile {
  key: string;
  title: string;
  version: string;
  source: string;
  docs: string;
  operations: CatalogOperation[];
  schemas: CatalogSchemas;
}

const FAMILY_FILES = [
  ordersV2,
  paymentsV2,
  subscriptionsV1,
  productsV1,
  disputesV1,
  webhooksV1,
  vaultV3,
  reportingV1,
  invoicingV2,
  payoutsV1,
] as unknown as CatalogFile[];

/** Every operation the Explorer offers, small enough to hand to the browser. */
export const CATALOG_INDEX = indexFile as unknown as CatalogIndex;

const BY_FAMILY: Record<string, CatalogFile> = {};
for (const family of FAMILY_FILES) BY_FAMILY[family.key] = family;

const BY_ID: Record<
  string,
  { family: CatalogFile; operation: CatalogOperation }
> = {};
for (const family of FAMILY_FILES) {
  for (const operation of family.operations) {
    BY_ID[operation.id] = { family, operation };
  }
}

/** The operation `id` names, or null when nothing published it. */
export function catalogOperation(id: string): CatalogOperation | null {
  return BY_ID[id]?.operation ?? null;
}

/**
 * The published operation a concrete request addresses, or null when PayPal
 * publishes none for it. A braced template segment matches any one segment,
 * and where two templates both match (`/orders/{id}` and a literal sibling)
 * the one with more literal segments wins, because it is the more specific
 * route.
 */
export function catalogOperationForPath(
  method: string,
  path: string,
): CatalogOperation | null {
  const wanted = method.toUpperCase();
  const segments = (path.split("?")[0] ?? "").split("/").filter(Boolean);
  let best: { operation: CatalogOperation; literals: number } | null = null;
  for (const { operation } of Object.values(BY_ID)) {
    if (operation.method !== wanted) continue;
    const template = operation.path.split("/").filter(Boolean);
    if (template.length !== segments.length) continue;
    let literals = 0;
    const matches = template.every((part, i) => {
      if (part.startsWith("{")) return true;
      literals += 1;
      return part === segments[i];
    });
    if (matches && (!best || literals > best.literals)) {
      best = { operation, literals };
    }
  }
  return best?.operation ?? null;
}

/**
 * Whether PayPal documents `PayPal-Request-Id` for the operation a request
 * addresses: the published operation declares it as a header parameter.
 * That declaration is PayPal's own statement of which calls are idempotent
 * (https://developer.paypal.com/reference/guidelines/idempotency/ defers to
 * each API's reference for exactly this), so it is what decides whether a
 * workflow step earns a generated key.
 */
export function documentsRequestId(method: string, path: string): boolean {
  return (
    catalogOperationForPath(method, path)?.parameters.some(
      (parameter) =>
        parameter.in === "header" &&
        parameter.name.toLowerCase() === "paypal-request-id",
    ) ?? false
  );
}

export function catalogFamilyTitle(key: string): string | null {
  return BY_FAMILY[key]?.title ?? null;
}

/**
 * A published parameter schema with the rules PayPal Emulator cannot enforce removed.
 *
 * The catalog copies PayPal's parameter schemas verbatim, prose and all, so a
 * developer reading the form sees exactly what the document says. The GATE
 * cannot use them verbatim, for the reason `PARAM_KEEP` exists in
 * `scripts/vendor-openapi.mjs` and the slices' README states at length:
 * Orders v2 declares `id: ^[A-Z0-9]+$` and Disputes declares
 * `disputed_transaction_id: ^[0-9A-Z_]+$`, while the ids the emulator mints
 * are `ORD-4KJ2M9` and `CAP-8F3K2P` — readable, with a dash, on purpose
 * (`lib/sample-ids.ts`). Validating a path parameter against the published
 * pattern would refuse every id PayPal Emulator itself just handed the developer, so
 * "show me this order" would be unreachable offline.
 *
 * What survives is what catches a real integration bug in a parameter:
 * `type`, `enum` and the numeric bounds, which is `page_size=abc`,
 * `page_size=0` and `anchor_type=BOGUS`. Request BODIES keep every keyword;
 * this relaxation is parameters only, exactly as it is for the emulator.
 *
 * `$ref` is followed first, because a rule on a referenced type is still a
 * rule: no path or query parameter in today's ten documents is a `$ref`, and
 * a relaxation that silently stopped working the day one is would be worse
 * than no relaxation at all.
 */
export function enforceableParameterSchema(
  schema: CatalogSchema,
  schemas: CatalogSchemas,
): CatalogSchema {
  let resolved = schema;
  for (let hop = 0; resolved.$ref !== undefined && hop < 16; hop += 1) {
    const next = schemas[resolved.$ref.slice("#/components/schemas/".length)];
    if (!next) break;
    resolved = next;
  }

  const relaxed: CatalogSchema = { ...resolved };
  delete relaxed.pattern;
  delete relaxed.minLength;
  delete relaxed.maxLength;
  return relaxed;
}

/** Every `#/components/schemas/…` name reachable from `node`. */
function collectRefs(node: unknown, into: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, into);
    return;
  }
  if (node === null || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "$ref" && typeof value === "string") {
      into.add(value.slice("#/components/schemas/".length));
      continue;
    }
    collectRefs(value, into);
  }
}

/**
 * One operation with the `$ref` table it reaches and nothing else.
 *
 * Sending the whole family would put 288 kB of Orders v2 on the wire to render
 * a two-field form, so the closure is walked per operation. Names that cannot
 * be resolved are left out rather than faked: the renderer shows an unresolved
 * `$ref` as an unsupported field, which is visible, where a silently empty
 * schema would look like a field with no rules.
 */
export function catalogOperationDetail(
  id: string,
): CatalogOperationDetail | null {
  const found = BY_ID[id];
  if (!found) return null;

  const wanted = new Set<string>();
  collectRefs(found.operation.parameters, wanted);
  collectRefs(found.operation.requestBody, wanted);

  const schemas: CatalogSchemas = {};
  const queue = [...wanted];
  while (queue.length > 0) {
    const name = queue.shift();
    if (name === undefined || schemas[name]) continue;
    const schema: CatalogSchema | undefined = found.family.schemas[name];
    if (!schema) continue;
    schemas[name] = schema;
    const nested = new Set<string>();
    collectRefs(schema, nested);
    for (const next of nested) if (!schemas[next]) queue.push(next);
  }

  return { operation: found.operation, schemas };
}
