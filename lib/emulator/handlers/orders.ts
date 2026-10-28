/**
 * Orders v2 — create, read, patch, capture and authorize.
 * https://developer.paypal.com/docs/api/orders/v2/
 *
 * The order is PayPal Emulator's stored payment row: created PENDING, patched while it
 * is still CREATED or APPROVED, flipped APPROVED by the buyer-approval leg,
 * and moved by a capture (or an authorize, for AUTHORIZE intent) — with the
 * magic-amount failure scenarios applied at the money-moving step, exactly
 * where production fails.
 *
 * The money rules the request has to satisfy (breakdown sums, item totals,
 * one currency) live in lib/emulator/order-amount.ts, shared by create and
 * patch; the patchable non-money fields are stored per order in
 * lib/emulator/purchase-unit.ts.
 */

import {
  insertPayment,
  getOrderById,
  setOrderDetails,
  setPaymentStatus,
} from "@/lib/sync-store";
import { getTrackersForOrder } from "@/lib/tracking-store";
import { fireWebhook } from "@/lib/emulator/events";
import {
  failureScenarioFor,
  scenarioFailure,
  shouldFailOnce,
  SLOW_RESPONSE_MS,
} from "@/lib/emulator/failures";
import { rememberApprovalContext } from "@/lib/emulator/approval-context";
import {
  awaitsPayerAction,
  getPaymentSource,
  paymentSourceWire,
  readPaymentSource,
  rememberPaymentSource,
  type StoredPaymentSource,
} from "@/lib/emulator/payment-source";
import { getVaultTokenById } from "@/lib/vault-store";
import { mintPaymentToken } from "@/lib/emulator/handlers/vault";
import { openDisputeForOrder } from "@/lib/emulator/handlers/open-dispute";
import {
  amountIssues,
  amountSyntaxDetails,
  invalidCurrencyIssues,
  MONEY_VALUE,
  unsupportedCurrencyIssue,
  withUpperCaseCurrencies,
} from "@/lib/emulator/order-amount";
import {
  getPurchaseUnit,
  setPurchaseUnit,
  SOFT_DESCRIPTOR_REFLECTED,
  type PurchaseUnitDetail,
} from "@/lib/emulator/purchase-unit";
import {
  authorizationDenied,
  authorizationFor,
  authorizationStatusFor,
  captureFor,
  capturesOf,
} from "@/lib/emulator/handlers/payment-objects";
import {
  currencyCode,
  invalid,
  matches,
  moneyValue,
  oneOf,
  required,
  requiredList,
  SHAPE_NAMED_ISSUES,
  validateOrdersV2,
  ordersV2ValidationFailure,
  type ValidationDetail,
} from "@/lib/emulator/validate";
import {
  asObject,
  authorizationIdFor,
  buildOrder,
  buildTracker,
  captureIdFor,
  notFound,
  randomId,
  unprocessable,
  unprocessableAll,
  vaultCustomerIdFor,
  type EmulatorResponse,
  type OrderWireStatus,
  type Json,
  type UnprocessableDetail,
} from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";
import { CURRENCY_CODE_ANY_TEXT } from "@/lib/money";
import type { Order } from "@/types";
import { nowIso } from "@/lib/now";
import { sleep } from "@/lib/sleep";
import { documentedBody } from "@/lib/emulator/openapi";
import { echoValue } from "@/lib/emulator/openapi/schema";

/**
 * How PayPal addresses one purchase unit in an error path — by its own
 * reference_id, defaulting to `default` for a single-unit order:
 * `/purchase_units/@reference_id=='default'/amount/value`.
 */
function unitAddress(unit: Json): string {
  const reference =
    typeof unit.reference_id === "string" && unit.reference_id.trim()
      ? unit.reference_id.trim()
      : "default";
  return `/purchase_units/@reference_id=='${reference}'`;
}

/**
 * The 400 rules PayPal applies to each purchase unit: the amount it always
 * requires, plus the syntax of every money field a breakdown or an items
 * array carries.
 */
function purchaseUnitDetails(raw: unknown): Array<ValidationDetail | null> {
  const unit = asObject(raw);
  const at = unitAddress(unit);

  if (unit.amount === undefined || unit.amount === null) {
    return [
      required(
        `${at}/amount`,
        unit.amount,
        "The total order amount is required on every purchase unit.",
      ),
    ];
  }

  const amount = asObject(unit.amount);
  return [
    // PayPal's own money pattern, not the two-decimal AMOUNT_VALUE: sandbox
    // passes any well-formed decimal through its 400 rules and answers the
    // value at 422 instead (credentialed, 2026-10-02, #748): "12.345" is
    // DECIMAL_PRECISION, "-5.00" CANNOT_BE_ZERO_OR_NEGATIVE and ".5" a 201,
    // while "1,00" and "abc" stay 400 INVALID_PARAMETER_SYNTAX. The 422s
    // are amountIssues' in lib/emulator/order-amount.ts.
    moneyValue(
      `${at}/amount/value`,
      amount.value,
      MONEY_VALUE,
      'The order amount, as a numeric string, e.g. "25.00".',
      SHAPE_NAMED_ISSUES,
    ),
    // Any three characters but blanks: sandbox creates `"usd"` and `"Usd"`
    // and reads both back `"USD"` (#741, credentialed), which
    // withUpperCaseCurrencies mirrors, and answers `us1`, `US$` and `U D`
    // with 422 INVALID_CURRENCY_CODE (#763), which invalidCurrencyIssues
    // answers.
    currencyCode(
      `${at}/amount/currency_code`,
      amount.currency_code,
      'The three-character ISO-4217 currency code, e.g. "USD".',
      SHAPE_NAMED_ISSUES,
      CURRENCY_CODE_ANY_TEXT,
    ),
    ...amountSyntaxDetails(unit, at),
  ];
}

/**
 * The 422 money rules for every purchase unit in a request: each unit's own
 * sums, plus the one PayPal applies ACROSS units — an order may not mix
 * currencies, whichever unit the second one appears in. `units` have been
 * through withUpperCaseCurrencies, so `usd` beside `USD` is one currency.
 */
function purchaseUnitIssues(units: unknown[]): UnprocessableDetail[] {
  const issues = units.flatMap((raw) => {
    const unit = asObject(raw);
    return amountIssues(unit, unitAddress(unit));
  });

  const first = asObject(asObject(units[0]).amount).currency_code;
  units.forEach((raw, index) => {
    const unit = asObject(raw);
    const code = asObject(unit.amount).currency_code;
    if (index === 0 || code === undefined || code === first) return;
    issues.push({
      field: `${unitAddress(unit)}/amount/currency_code`,
      location: "body",
      issue: "MULTI_CURRENCY_ORDER",
      description:
        "Multiple differing values of currency_code are not supported. " +
        "Entire Order request must have the same currency_code.",
    });
  });

  return issues;
}

/**
 * The patchable non-money fields of a purchase unit, in the wire shape PayPal
 * echoes them back in. `soft_descriptor` is truncated here because PayPal
 * truncates it too: it accepts 127 characters and reflects 22.
 * https://developer.paypal.com/docs/api/orders/v2/#definition-purchase_unit_request
 */
function detailOf(unit: Json): PurchaseUnitDetail {
  const breakdown = asObject(unit.amount).breakdown;
  return {
    ...(breakdown ? { breakdown: asObject(breakdown) } : {}),
    ...(Array.isArray(unit.items) ? { items: unit.items.map(asObject) } : {}),
    ...(unit.shipping ? { shipping: asObject(unit.shipping) } : {}),
    ...(unit.payee ? { payee: asObject(unit.payee) } : {}),
    ...(typeof unit.description === "string"
      ? { description: unit.description }
      : {}),
    ...(typeof unit.custom_id === "string"
      ? { custom_id: unit.custom_id }
      : {}),
    ...(typeof unit.invoice_id === "string"
      ? { invoice_id: unit.invoice_id }
      : {}),
    ...(typeof unit.soft_descriptor === "string"
      ? {
          soft_descriptor: unit.soft_descriptor.slice(
            0,
            SOFT_DESCRIPTOR_REFLECTED,
          ),
        }
      : {}),
  };
}

// ─── payment_source: cards, saved methods, and vaulting ──────────────────────
//
// The wallet flow leaves the instrument to the buyer; a CARD order names it,
// and PayPal's answer follows from which card it is. The rules and the test
// numbers live in lib/emulator/payment-source.ts and lib/test-cards.ts; what
// is here is only the ORDER's side of them: which status the create answers
// with, and when the money moves.
//   https://developer.paypal.com/docs/api/orders/v2/#definition-card
//   https://developer.paypal.com/api/orders-v2/expanded/3d-secure

/**
 * The 400 rules for a card an order names. PayPal's published card schema
 * marks nothing required — because a card may instead be a `vault_id` — but a
 * card that is neither a number nor a saved token cannot fund anything, and
 * an emulator that accepted it would mint an order that can never be paid.
 */
function cardSourceDetails(body: Json): Array<ValidationDetail | null> {
  const card = asObject(asObject(body.payment_source).card);
  if (card.vault_id !== undefined) return [];
  return [
    required(
      "/payment_source/card/number",
      card.number,
      "The primary account number (PAN) for the payment card.",
    ),
    matches(
      "/payment_source/card/number",
      card.number,
      /^[0-9]{13,19}$/,
      "The card number must be 13 to 19 digits.",
    ),
    required(
      "/payment_source/card/expiry",
      card.expiry,
      "The card expiration year and month, in Internet date format.",
    ),
  ];
}

/**
 * Charge a SAVED method: replace the request's `vault_id` with the stored
 * token's own brand, last digits and customer, or refuse the way PayPal
 * refuses a reference to something that is not there.
 */
async function resolveVaultedSource(
  source: StoredPaymentSource,
): Promise<{ source: StoredPaymentSource } | { refusal: EmulatorResponse }> {
  const vaultId = source.card?.vaultId ?? source.paypal?.vaultId;
  if (!vaultId) return { source };

  const token = await getVaultTokenById(vaultId);
  if (!token || token.kind !== "PAYMENT") {
    return {
      refusal: unprocessable(
        "INVALID_PARAMETER_VALUE",
        `Payment token ${vaultId} does not exist. List a customer's saved methods with GET /v3/vault/payment-tokens?customer_id=…`,
        {
          field:
            source.type === "CARD"
              ? "/payment_source/card/vault_id"
              : "/payment_source/paypal/vault_id",
          location: "body",
        },
      ),
    };
  }

  return {
    source: {
      ...source,
      customerId: token.customerId,
      ...(token.merchantCustomerId
        ? { merchantCustomerId: token.merchantCustomerId }
        : {}),
      ...(source.type === "CARD"
        ? {
            card: {
              ...source.card,
              brand: token.cardBrand ?? "UNKNOWN",
              lastDigits: token.cardLastDigits ?? "",
              ...(token.cardExpiry ? { expiry: token.cardExpiry } : {}),
              ...(token.cardName ? { name: token.cardName } : {}),
              vaultId,
            },
          }
        : {
            paypal: {
              ...source.paypal,
              ...(token.email ? { email: token.email } : {}),
              vaultId,
            },
          }),
    },
  };
}

/**
 * The instrument an order was created with is present, so PayPal acts on the
 * order's intent in the create call: a CAPTURE order is charged and an
 * AUTHORIZE order authorized. Returns the create response.
 *
 * Measured against sandbox for AUTHORIZE (2026-10-02, #691, the card
 * `4012888888881881` from lib/test-cards.ts): the create answers `201
 * COMPLETED`, order links reduced to `self`, with
 * `purchase_units[0].payments.authorizations[0]` CREATED, and a later
 * `/authorize` on that order answers `422 ORDER_ALREADY_AUTHORIZED`. PayPal's
 * card testing page says to call `/authorize` after an AUTHORIZE create
 * ("Authorize payment", steps 1 and 2:
 * https://developer.paypal.com/tools/sandbox/card-testing/#authorize-payment),
 * and sandbox refuses exactly that call; the emulator follows the
 * measurement, because that refusal is what an integration meets.
 *
 * A saved method (`payment_source.card.vault_id`, `payment_source.paypal
 * .vault_id`, or the `token` shape) is an instrument in hand too, so an
 * AUTHORIZE order paid with one is authorized here as well. That follows the
 * card measurement above; no saved method was measured with intent AUTHORIZE.
 *
 * Three outcomes, the same for both intents:
 *   • a rejection trigger in the card's name → `201 COMPLETED` whose CAPTURE
 *     is DECLINED, or whose AUTHORIZATION is DENIED (measured with
 *     `CCREJECT-REFUSED` on 2026-10-02, #691), carrying the processor's own
 *     response code. An integration that reads only the order status ships
 *     the goods for a payment that never happened.
 *   • a magic amount ending .19 → `422 INSTRUMENT_DECLINED`, PayPal Emulator's
 *     deterministic decline (lib/emulator/failures.ts). No capture or
 *     authorization exists. A CAPTURE order's row records the decline; an
 *     AUTHORIZE order stays APPROVED, as handleCreateOrder inserted it, so
 *     its authorization 404s on every Payments v2 route and a retried
 *     `/authorize` meets the same decline.
 *   • anything else → `201 COMPLETED` with a COMPLETED capture or a CREATED
 *     authorization inside.
 */
async function chargeInCreateCall(
  order: Order,
  source: StoredPaymentSource,
  unit: PurchaseUnitDetail,
): Promise<EmulatorResponse> {
  const rejection = source.card?.rejection;
  const authorize = order.intent === "AUTHORIZE";
  if (
    !rejection &&
    failureScenarioFor(order.amount) === "instrument_declined"
  ) {
    // An AUTHORIZE order keeps its APPROVED row: every reader of one
    // (authorizationStatusFor, the Payments v2 handlers, /authorize) takes
    // DECLINED to mean a money step ran, and none did.
    if (!authorize) await setPaymentStatus(order.id, "DECLINED");
    return unprocessable(
      "INSTRUMENT_DECLINED",
      `The instrument presented was either declined by the processor or bank, or it can't be used for this payment. (Simulated: amounts ending .19 always decline.) Ask the buyer for another card.`,
    );
  }

  const declined = rejection !== undefined;
  const status: Order["status"] = declined
    ? "DECLINED"
    : authorize
      ? "AUTHORIZED"
      : "COMPLETED";
  await setPaymentStatus(order.id, status);
  const settled: Order = { ...order, status };

  // Vault on success, exactly as `store_in_vault: ON_SUCCESS` says, and an
  // authorization is a success too: PayPal saves the card "in the response
  // from the Authorize or Capture request" ("Save cards with the Orders
  // API"). A declined payment saves nothing.
  // https://developer.paypal.com/api/orders-v2/save-with-purchase/cards
  const vaulted =
    !declined && source.storeInVault
      ? await vaultOrderSource(order, source)
      : source;

  const resource = {
    id: order.id,
    type: "order" as const,
    amount: order.amount,
    currency: order.currency,
    customer: order.customer,
  };
  if (!authorize) {
    fireWebhook(
      declined
        ? WEBHOOK_EVENTS.CAPTURE_DENIED
        : WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      { ...resource, captureId: captureIdFor(order.id) },
    );
  } else if (!declined) {
    // PayPal publishes no event for a denied authorization: nothing was
    // reserved, so there is nothing for a handler to release.
    fireWebhook(WEBHOOK_EVENTS.AUTHORIZATION_CREATED, resource);
  }

  // The order a wallet create and every read report, intent and amount
  // included: sandbox's single-step card create carries both (#693,
  // measured 2026-10-01).
  return {
    status: 201,
    body: buildOrder({
      id: order.id,
      status: "COMPLETED",
      intent: order.intent,
      amount: order.amount,
      currency: order.currency,
      createTime: order.createdAt,
      updateTime: nowIso(),
      unit,
      paymentSource: paymentSourceWire(vaulted),
      ...(authorize
        ? {
            authorizations: [
              authorizationFor(settled, declined ? "DENIED" : "CREATED"),
            ],
          }
        : {
            captures: [
              await captureFor(
                settled,
                declined ? "DECLINED" : "COMPLETED",
                "order",
              ),
            ],
          }),
    }),
  };
}

/**
 * Save the instrument this order was paid with, and remember the token on the
 * order so the response can report it in
 * `payment_source.<source>.attributes.vault`.
 *
 * This is the second way a payment token comes into being — the first is the
 * vault's own endpoints — and it fires the same VAULT.PAYMENT-TOKEN.CREATED,
 * because to a handler there is no difference: a method it can charge later
 * now exists.
 * https://developer.paypal.com/docs/api/orders/v2/#definition-vault_instruction_base
 */
async function vaultOrderSource(
  order: Order,
  source: StoredPaymentSource,
): Promise<StoredPaymentSource> {
  // Whose saved method this is. A card carries no email, so the merchant's
  // own customer reference is the only thing that can name the buyer — and
  // PayPal documents that field as exactly that. Failing both, the order's
  // payer stands in, which is what the Customers page groups on.
  const merchantEmail = source.merchantCustomerId?.includes("@")
    ? source.merchantCustomerId
    : undefined;
  const email = source.paypal?.email ?? merchantEmail ?? order.customer;
  const now = nowIso();
  const token = await mintPaymentToken({
    sourceType: source.type,
    customerId: source.customerId ?? vaultCustomerIdFor(email),
    ...(source.merchantCustomerId
      ? { merchantCustomerId: source.merchantCustomerId }
      : {}),
    email,
    ...(source.type === "CARD"
      ? {
          cardBrand: source.card?.brand,
          cardLastDigits: source.card?.lastDigits,
          ...(source.card?.expiry ? { cardExpiry: source.card.expiry } : {}),
          ...(source.card?.name ? { cardName: source.card.name } : {}),
        }
      : {
          usageType: source.paypal?.usageType ?? "MERCHANT",
          ...(source.paypal?.usagePattern
            ? { usagePattern: source.paypal.usagePattern }
            : {}),
          ...(source.paypal?.description
            ? { description: source.paypal.description }
            : {}),
        }),
    orderId: order.id,
    createdAt: now,
    updatedAt: now,
  });

  const vaulted: StoredPaymentSource = {
    ...source,
    customerId: token.customerId,
    vaultTokenId: token.id,
  };
  rememberPaymentSource(order.id, vaulted);
  return vaulted;
}

export async function handleCreateOrder(body: Json): Promise<EmulatorResponse> {
  // Real PayPal refuses an under-specified order. The emulator used to turn
  // `{}` into a $10.00 USD CAPTURE — which is exactly the request an
  // integration then ships to sandbox and watches 400.
  const units = Array.isArray(body.purchase_units) ? body.purchase_units : [];
  const namesCard = asObject(body.payment_source).card !== undefined;
  const refusal = validateOrdersV2([
    required(
      "/intent",
      body.intent,
      "The intent to either capture payment immediately or authorize a payment for an order after order creation.",
    ),
    oneOf(
      "/intent",
      body.intent,
      ["CAPTURE", "AUTHORIZE"],
      "The intent must be CAPTURE or AUTHORIZE.",
    ),
    requiredList(
      "/purchase_units",
      body.purchase_units,
      "An order must carry at least one purchase unit.",
    ),
    ...units.flatMap(purchaseUnitDetails),
    ...(namesCard ? cardSourceDetails(body) : []),
  ]);
  if (refusal) return refusal;

  // A code PayPal does not know, read as sent so the refusal echoes it.
  const unknownCurrency = units.flatMap((raw) => {
    const unit = asObject(raw);
    return invalidCurrencyIssues(unit, unitAddress(unit));
  });
  if (unknownCurrency.length > 0) return unprocessableAll(unknownCurrency);

  // The money rules real integrations trip over: a breakdown whose parts do
  // not add up to the total, items whose line totals do not add up to
  // item_total or tax_total, a second currency anywhere in the order. They
  // and everything stored read the codes upper-cased, as sandbox does.
  const canonical = units.map((raw) => withUpperCaseCurrencies(asObject(raw)));
  const issues = purchaseUnitIssues(canonical);
  if (issues.length > 0) return unprocessableAll(issues);
  const unsupported = unsupportedCurrencyIssue(asObject(canonical[0]));
  if (unsupported) return unprocessableAll([unsupported]);

  const parsed = readPaymentSource(body);
  const resolved = parsed ? await resolveVaultedSource(parsed) : null;
  if (resolved && "refusal" in resolved) return resolved.refusal;
  const source = resolved?.source ?? null;

  const intent = body.intent === "AUTHORIZE" ? "AUTHORIZE" : "CAPTURE";
  const amountObj = asObject(asObject(canonical[0]).amount);
  const value = String(amountObj.value);
  const currency = String(amountObj.currency_code);

  // A named instrument needs no buyer-approval leg: the merchant already
  // holds it. A card facing a 3D Secure challenge does, and so does a PayPal
  // wallet named without a vault_id; both park in PAYER_ACTION_REQUIRED
  // until the buyer acts (awaitsPayerAction).
  const instrumentPresent = source !== null && !awaitsPayerAction(source);

  const id = `ORD-${randomId(6)}`;
  const order: Order = {
    kind: "order",
    id,
    // chargeInCreateCall moves an instrument-present row on, except for an
    // AUTHORIZE order refused with the .19 decline, which stays APPROVED so
    // a retried /authorize meets that decline again.
    status: instrumentPresent ? "APPROVED" : "PENDING",
    // purchaseUnitDetails refused anything but a finite money string through
    // moneyValue (lib/emulator/validate.ts), so this parse cannot miss.
    amount: Number(value),
    currency,
    customer: source?.paypal?.email ?? "buyer@personal.example.com",
    createdAt: nowIso(),
    intent,
  };
  await insertPayment(order, "emulator");
  // Keep the return/cancel URLs so the approval page can send the "buyer"
  // back into the developer's app, like real PayPal. PayPal's current field
  // wins over the deprecated one, URL by URL (lib/emulator/approval-context.ts).
  rememberApprovalContext(
    id,
    asObject(asObject(body.payment_source).paypal).experience_context,
    body.application_context,
  );
  if (source) rememberPaymentSource(id, source);

  const detail = detailOf(asObject(canonical[0]));
  setPurchaseUnit(id, detail);

  // Single-step: the instrument is in hand, so PayPal captures or
  // authorizes it here, per the intent, and answers COMPLETED.
  if (source && instrumentPresent) {
    return chargeInCreateCall(order, source, detail);
  }

  const status = orderWireStatus(order, source);
  const awaitingWallet = walletAwaitingBuyer(status, source);
  return {
    // 200, not the 201 every other create gets: what sandbox answers a
    // wallet the buyer has yet to approve (walletAwaitingBuyer).
    status: awaitingWallet ? 200 : 201,
    body: buildOrder({
      id,
      status,
      intent,
      amount: order.amount,
      currency,
      ...(awaitingWallet ? {} : { createTime: order.createdAt }),
      // No `update_time`: nothing has happened to this order yet, and PayPal
      // stamps one only once something has (issue #218 C). An order that
      // reads back with an update time it never earned teaches a client to
      // treat "unchanged since create" as impossible.
      unit: detail,
      ...(source ? { paymentSource: paymentSourceWire(source) } : {}),
    }),
  };
}

/**
 * The email an order reports as its `payer`, or none for an order a card
 * paid. `payer` is the PayPal account that approved and paid, and sandbox
 * reports none on a card order, in its create, its read or its track
 * response (#693, measured 2026-10-01): no account was involved. The
 * emulator still stores a buyer email on every order, for the dashboard.
 *
 * "Paid by a card" is read from the in-memory payment source store
 * (lib/emulator/payment-source.ts), the same boundary the read's
 * `payment_source` has: after a restart, or once the store has evicted the
 * order, a card order reads with a `payer` again, in the same read that
 * loses its `payment_source` and the capture's card fields.
 */
function payerEmailOf(order: Order): string | undefined {
  return getPaymentSource(order.id)?.type === "CARD"
    ? undefined
    : order.customer;
}

/**
 * The 201 a capture answers with: PayPal returns the ORDER, with the capture
 * inside its purchase unit and the order-level links reduced to `self`.
 * https://developer.paypal.com/docs/api/orders/v2/#orders_capture
 */
function capturedOrderResponse(
  order: Order,
  capture: Record<string, unknown>,
  source?: StoredPaymentSource | null,
): EmulatorResponse {
  const payerEmail = payerEmailOf(order);
  return {
    status: 201,
    body: buildOrder({
      id: order.id,
      status: "COMPLETED",
      currency: order.currency,
      ...(payerEmail ? { payerEmail } : {}),
      createTime: order.createdAt,
      updateTime: nowIso(),
      captures: [capture],
      ...(source ? { paymentSource: paymentSourceWire(source) } : {}),
    }),
  };
}

export async function handleGetOrder(id: string): Promise<EmulatorResponse> {
  const order = await getOrderById(id);
  if (!order) return notFound(`Order ${id} not found`);
  return { status: 200, body: await orderReadBody(order) };
}

/**
 * The status PayPal reports for an order, from PayPal Emulator's stored row and the
 * payment source its create named. The one derivation the create, the read
 * and the capture and authorize refusals share, so an order cannot read
 * PAYER_ACTION_REQUIRED in one answer and CREATED in the next (#838).
 *
 * Refunds live on the capture in real PayPal: the order stays COMPLETED,
 * and an authorized order reads COMPLETED with the authorization attached.
 * An unapproved order is the one status that does NOT come from the stored
 * row alone: the row says PENDING (nothing approved, nothing captured), and
 * PayPal says PAYER_ACTION_REQUIRED when the source makes the buyer act at
 * `payer-action` (awaitsPayerAction), CREATED otherwise.
 */
function orderWireStatus(
  order: Order,
  source: StoredPaymentSource | null,
): OrderWireStatus {
  switch (order.status) {
    case "COMPLETED":
    case "REFUNDED":
    case "PARTIALLY_REFUNDED":
    case "PENDING_SETTLEMENT":
    case "AUTHORIZED":
      return "COMPLETED";
    case "APPROVED":
      return "APPROVED";
    case "VOIDED":
      return "VOIDED";
    case "PENDING":
      return awaitsPayerAction(source) ? "PAYER_ACTION_REQUIRED" : "CREATED";
    case "DECLINED":
      // Unchanged by #838: the row a declined capture leaves has always
      // read CREATED here.
      return "CREATED";
  }
}

/**
 * A PayPal wallet order the buyer has yet to approve: PAYER_ACTION_REQUIRED
 * through `payment_source.paypal`. Sandbox answers it differently from a
 * CREATED order, and only this shape has been measured (#838, 2026-10-08,
 * create with `Prefer: return=representation`):
 *
 *   • the create answers `200`, not `201`, and carries no `create_time`;
 *   • a read carries `create_time` but no `payer` and no `update_time`,
 *     like a CREATED order: nobody has logged in and nothing has happened.
 *
 * A card on a 3D Secure challenge reads PAYER_ACTION_REQUIRED too, but its
 * answers were never measured, so it keeps the 201, the create time and the
 * update time it had before.
 */
function walletAwaitingBuyer(
  status: OrderWireStatus,
  source: StoredPaymentSource | null,
): boolean {
  return status === "PAYER_ACTION_REQUIRED" && source?.type === "PAYPAL";
}

/**
 * The order as a read reports it: `GET /v2/checkout/orders/{id}`, and the
 * track call, which answers with the same full order and the tracker it
 * added inside (handlers/tracking.ts). Sandbox's track response is its read
 * plus the tracker, field for field (#693, measured 2026-10-01), which is
 * why there is one builder for both.
 */
export async function orderReadBody(
  order: Order,
): Promise<Record<string, unknown>> {
  // The card an order was created with, when it was created with one: the
  // 3D Secure result an integration polls this endpoint for lives on it
  // (lib/emulator/payment-source.ts).
  const source = getPaymentSource(order.id);

  const wireStatus = orderWireStatus(order, source);

  // The documented "poll the order to find the capture" path: PayPal returns
  // the capture inside the order, so an integration that lost the capture
  // response can recover its id from here. An authorization captured more
  // than once lists each capture (#848).
  const captures = capturesOf(order);
  const authorizationStatus = authorizationStatusFor(order);
  // Shipment trackers live on the purchase unit's shipping detail, so an
  // integration that added tracking reads it back here (handlers/tracking.ts).
  const trackers = await getTrackersForOrder(order.id);

  // What the buyer's approval, a capture or an authorization changed — and
  // therefore whether this order has a `payer` and an `update_time` at all.
  // A CREATED order has neither on sandbox, and nor does a wallet order the
  // buyer has yet to approve (walletAwaitingBuyer): PayPal learns who the
  // payer is when they approve, and stamps an update time when something
  // happens (issue #218 C). The emulator knows the buyer's email from the
  // moment the order is created (offline there is no paypal.com to learn it
  // at), so withholding it until approval is what keeps the read honest. A
  // card order never has one (payerEmailOf).
  const changed =
    wireStatus !== "CREATED" && !walletAwaitingBuyer(wireStatus, source);
  const payerEmail = changed ? payerEmailOf(order) : undefined;

  return buildOrder({
    id: order.id,
    status: wireStatus,
    intent: order.intent,
    amount: order.amount,
    currency: order.currency,
    ...(payerEmail ? { payerEmail } : {}),
    createTime: order.createdAt,
    // The emulator keeps no per-order change clock — PayPal Emulator's payment row
    // has one column for a time and it holds the create — so the read
    // reports "now" for an order that HAS changed. The shape is right and
    // the instant is not; a client must not compare two reads' update
    // times, which PayPal does not promise either.
    ...(changed ? { updateTime: nowIso() } : {}),
    unit: getPurchaseUnit(order.id),
    ...(source ? { paymentSource: paymentSourceWire(source) } : {}),
    ...(captures.length > 0
      ? {
          captures: await Promise.all(
            captures.map((capture) =>
              captureFor(order, capture.status, "order", capture),
            ),
          ),
        }
      : {}),
    trackers: trackers.map((tracker) =>
      buildTracker({
        id: tracker.id,
        orderId: tracker.orderId,
        status: tracker.status,
        items: tracker.items,
        notifyPayer: tracker.notifyPayer,
      }),
    ),
    ...(authorizationStatus
      ? { authorizations: [authorizationFor(order, authorizationStatus)] }
      : {}),
  });
}

// ─── PATCH /v2/checkout/orders/{id} ──────────────────────────────────────────
//
// A JSON Patch document (RFC 6902) applied to the order — how PayPal lets an
// integration change an amount, a shipping address or a cart AFTER the order
// exists and BEFORE the money moves. It is the most common Orders v2 call
// after create, and the emulator answered it with a 404.
//
// Two properties make it worth emulating exactly. It is ATOMIC: an operation
// that cannot be honoured leaves the order untouched, so a client batching
// four edits and getting a 422 must know that none of them landed. And its
// error catalogue is its own — "that field cannot be patched", "that path is
// not a JSON Pointer", "specify a value" — none of which an emulator that
// answered 204 to everything would ever teach.
//
// Patchable paths and their allowed operations:
//   https://developer.paypal.com/docs/api/orders/v2/#orders_patch
// Issue names and wording:
//   https://developer.paypal.com/api/orders/v2/error-messages

/**
 * PayPal's `op` enum, verbatim — and, since #227, a type only. The vendored
 * `patch` schema carries the same six values, so the gate is what refuses an
 * `op` outside them and this file needs the names for `PATCHABLE` alone.
 */
type PatchOp = "add" | "remove" | "replace" | "move" | "copy" | "test";

/**
 * Every path PATCH accepts, with the operations PayPal's patchable-attributes
 * table allows for it. A path outside this table earns 422 NOT_PATCHABLE; a
 * path in it with the wrong operation earns 400 INVALID_PATCH_OPERATION.
 *
 * Keys are the path AFTER the purchase-unit selector. The two order-level
 * paths keep their leading slash, which is what tells them apart.
 */
const PATCHABLE = {
  "/intent": ["replace"],
  "/payer": ["replace", "add"],
  amount: ["replace"],
  items: ["replace", "add", "remove"],
  description: ["replace", "add", "remove"],
  custom_id: ["replace", "add", "remove"],
  invoice_id: ["replace", "add", "remove"],
  soft_descriptor: ["replace", "remove"],
  "payee/email_address": ["replace"],
  "shipping/name": ["replace", "add"],
  "shipping/email_address": ["replace", "add"],
  "shipping/phone_number": ["replace", "add"],
  "shipping/type": ["replace", "add"],
  "shipping/options": ["replace", "add"],
  "shipping/address": ["replace", "add"],
} satisfies Record<string, readonly PatchOp[]>;

/** A path the table above covers. */
type PatchTarget = keyof typeof PATCHABLE;

/** Whether `path` is one of the patchable paths, narrowing it when it is. */
function isPatchTarget(path: string): path is PatchTarget {
  return Object.hasOwn(PATCHABLE, path);
}

/** The two fields PayPal names as never patchable, by their error location. */
const NEVER_PATCHABLE: Record<string, true> = { "/id": true, "/status": true };

/** `@reference_id=='default'` or a bare index — both forms PayPal accepts. */
const UNIT_SELECTOR = /^(?:@reference_id=='([^']*)')$|^(\d+)$/;

const POINTER_FORMAT =
  "Path should be a valid JSON Pointer https://tools.ietf.org/html/rfc6901 " +
  "that references a location within the request where the operation is " +
  "performed.";

/**
 * The order as a patchable document: its intent, its payer, and its single
 * purchase unit in REQUEST shape — so the same money rules that guard create
 * can be run over the patched result without a second description of them.
 */
interface PatchDraft {
  intent: Order["intent"];
  payerEmail: string;
  unit: Json;
}

function draftOf(order: Order): PatchDraft {
  const detail = getPurchaseUnit(order.id);
  return {
    intent: order.intent,
    payerEmail: order.customer,
    unit: {
      reference_id: "default",
      amount: {
        currency_code: order.currency,
        value: order.amount.toFixed(2),
        ...(detail.breakdown ? { breakdown: detail.breakdown } : {}),
      },
      ...(detail.payee ? { payee: detail.payee } : {}),
      ...(detail.description === undefined
        ? {}
        : { description: detail.description }),
      ...(detail.custom_id === undefined
        ? {}
        : { custom_id: detail.custom_id }),
      ...(detail.invoice_id === undefined
        ? {}
        : { invoice_id: detail.invoice_id }),
      ...(detail.soft_descriptor === undefined
        ? {}
        : { soft_descriptor: detail.soft_descriptor }),
      ...(detail.items ? { items: detail.items } : {}),
      ...(detail.shipping ? { shipping: detail.shipping } : {}),
    },
  };
}

/** The value a patch target names inside the working purchase unit. */
function readTarget(unit: Json, target: string): unknown {
  let node: unknown = unit;
  for (const step of target.split("/")) {
    if (node === undefined || node === null) return undefined;
    node = asObject(node)[step];
  }
  return node;
}

/**
 * Write one, creating the intermediate object a `shipping/*` or `payee/*`
 * path needs. Only the top-level fields accept `remove` (PayPal's table gives
 * the nested ones `replace, add` alone), so a removal is always a delete from
 * the unit itself.
 */
function writeTarget(unit: Json, target: string, value: unknown): void {
  const steps = target.split("/");
  const leaf = steps.pop() as string;
  let node: Json = unit;
  for (const step of steps) {
    if (!node[step] || typeof node[step] !== "object") node[step] = {};
    node = node[step] as Json;
  }
  if (value === undefined) {
    delete node[leaf];
    return;
  }
  node[leaf] = value;
}

/**
 * Which patchable field a path names, or the refusal PayPal answers a path it
 * cannot use. Only the emulator's own single unit exists, so any other
 * reference_id is a filter that matches nothing — PayPal's
 * REFERENCE_ID_NOT_FOUND.
 */
function resolveTarget(
  path: string,
): { target: PatchTarget } | { refusal: EmulatorResponse } {
  if (!path.startsWith("/")) {
    return {
      refusal: unprocessable("INVALID_JSON_POINTER_FORMAT", POINTER_FORMAT, {
        field: path,
        location: "body",
      }),
    };
  }
  if (NEVER_PATCHABLE[path]) {
    return {
      refusal: ordersV2ValidationFailure(
        invalid("FIELD_NOT_PATCHABLE", path, "Field cannot be patched."),
      ),
    };
  }
  if (path === "/intent" || path === "/payer") return { target: path };

  const segments = path.slice(1).split("/");
  // The whole `purchase_units` array is patchable at PayPal, but a PayPal Emulator
  // order IS one purchase unit — there is no second one to add and none to
  // drop — so the array itself is refused and the unit is patched through its
  // own reference_id path instead.
  if (segments[0] !== "purchase_units" || segments.length === 1) {
    return {
      refusal: unprocessable(
        "NOT_PATCHABLE",
        segments[0] === "purchase_units"
          ? "Cannot be patched: a PayPal Emulator order carries exactly one " +
              "purchase unit. Patch it through " +
              "/purchase_units/@reference_id=='default'/{field}."
          : "Cannot be patched.",
        { field: path, location: "body" },
      ),
    };
  }

  const selector = UNIT_SELECTOR.exec(segments[1] ?? "");
  if (!selector) {
    return {
      refusal: unprocessable("INVALID_JSON_POINTER_FORMAT", POINTER_FORMAT, {
        field: path,
        location: "body",
      }),
    };
  }
  const reference = selector[1] ?? selector[2];
  if (reference !== "default" && reference !== "0") {
    return {
      refusal: unprocessable(
        "REFERENCE_ID_NOT_FOUND",
        "Filter expression value is incorrect. Please check the value of " +
          "the reference_id and try again.",
        { field: path, location: "body" },
      ),
    };
  }

  const target = segments.slice(2).join("/");
  if (!isPatchTarget(target)) {
    return {
      refusal: unprocessable("NOT_PATCHABLE", "Cannot be patched.", {
        field: path,
        location: "body",
      }),
    };
  }
  return { target };
}

/**
 * Apply one operation to the draft, or return the refusal it earns. A JSON
 * Patch is atomic, so the first refusal ends the whole request and nothing is
 * written — which is why the draft is a copy and the store is only touched
 * once every operation has been applied.
 *
 * `op` is not checked here. `patch_request` is now vendored, and `patch`
 * requires `op` with an `enum` of exactly the six `PATCH_OPS` below, so the
 * gate refuses a missing one MISSING_REQUIRED_PARAMETER and any other value
 * — `""` and `"   "` with them — INVALID_PARAMETER_VALUE, at `/0/op` rather
 * than at `op` with the operation's number in prose. It reports every bad
 * operation in one 400 where this loop stopped at the first, and the pointer
 * says which one, which is what the prose was for. Sandbox points at `/op`
 * for the same mistake on this route, which is a recorded difference rather
 * than this file's to fix (#418, and the contract step that carries it).
 *
 * `path` IS checked here, and since #418 it reaches this function: the type
 * check the gate used to answer said `400 /0/path INVALID_PARAMETER_SYNTAX`
 * where sandbox answers `422 path INVALID_JSON_POINTER_FORMAT` (credentialed,
 * three probe rounds), a status no pre-dispatch 400 can carry. So
 * `patch.path` is `handlerOwned` in the checkout_orders_v2 slice, beside
 * `patch.from`, and the refusal below is the measured one. The Billing and
 * Catalog v1 patch families answer that mistake `400 /0/path
 * INVALID_PATCH_PATH` from the gate, and Webhooks v1 (since #613) answers it
 * from lib/emulator/handlers/webhooks.ts by the JSON type of the `path`:
 * three vocabularies, three answers, none copied onto another.
 */
function applyOperation(
  draft: PatchDraft,
  raw: unknown,
  index: number,
  approved: boolean,
): EmulatorResponse | null {
  const operation = asObject(raw);
  const where = `operation ${index + 1}`;
  const op = operation.op as PatchOp;

  if (operation.path === undefined || operation.path === "") {
    return unprocessable(
      "PATCH_PATH_REQUIRED",
      "Please specify a 'path' for the field for which the operation needs " +
        `to be performed (${where}).`,
      { location: "body" },
    );
  }
  if (typeof operation.path !== "string") {
    // `path`, not `/0/path`: sandbox names the FIELD here and not its
    // position in the document (#418, measured), which is the same shape its
    // other patch refusals wear on this route. It also echoes the offending
    // input as a string, `value: "42"` for `path: 42` (the credentialed run
    // of 2026-10-01 at 3e2daec, the #318 run that #612 records), the same
    // way the gate's walker echoes a value it refuses. The two
    // string-pointer refusals in `resolveTarget` (no leading `/`, a unit
    // segment `UNIT_SELECTOR` rejects) carry no `value` because no run has
    // sent them to sandbox: a measurement gap, not an oversight.
    return unprocessable("INVALID_JSON_POINTER_FORMAT", POINTER_FORMAT, {
      field: "path",
      value: echoValue(operation.path),
      location: "body",
    });
  }

  const resolved = resolveTarget(operation.path);
  if ("refusal" in resolved) return resolved.refusal;
  const { target } = resolved;
  const path = operation.path;

  const allowed: readonly PatchOp[] = PATCHABLE[target];
  if (!allowed.includes(op)) {
    return ordersV2ValidationFailure(
      invalid(
        "INVALID_PATCH_OPERATION",
        "op",
        `The operation cannot be honored: ${path} accepts ` +
          `${allowed.join(", ")} (${where}).`,
        op,
      ),
    );
  }

  if ((op === "add" || op === "replace") && operation.value === undefined) {
    return unprocessable(
      "PATCH_VALUE_REQUIRED",
      "Please specify a 'value' for the field that is being patched.",
      { field: path, location: "body" },
    );
  }

  // ── The order-level paths, whose own rules replace the presence rule ──────
  //
  // `intent` and `payer` always exist on an emulator order, so an `add` to
  // either would fail a presence check PayPal's own patchable table says is
  // allowed. Each has a documented refusal of its own instead.
  if (target === "/intent") {
    if (operation.value === draft.intent) return null;
    return unprocessable(
      "CANNOT_MODIFY_INTENT",
      "The value of 'intent' cannot be changed. Please create a new order.",
      { field: path, location: "body" },
    );
  }
  if (target === "/payer") {
    if (approved) {
      return unprocessable(
        "PAYER_PATCH_NOT_ALLOWED",
        "Payer path patch is not allowed after payer has approved the order.",
        { field: path, location: "body" },
      );
    }
    const email = asObject(operation.value).email_address;
    if (typeof email === "string") draft.payerEmail = email;
    return null;
  }

  // ── RFC 6902 presence, in PayPal's own words ─────────────────────────────
  //
  // "use add" is only advice a caller can take when the field accepts `add`.
  // For the replace-only fields (`amount`, `soft_descriptor`, a payee email)
  // there is no other operation that could set them, so a `replace` there is
  // the upsert PayPal's own patchable table implies.
  const present = readTarget(draft.unit, target) !== undefined;
  const addable = allowed.includes("add");
  const violation =
    op === "add" && present
      ? "Cannot add a property that's already present, use replace."
      : op === "replace" && !present && addable
        ? "Cannot replace a property that's not present, use add."
        : op === "remove" && !present
          ? "Cannot remove a property that's not present, use add."
          : null;
  if (violation) {
    return ordersV2ValidationFailure(
      invalid(
        "INVALID_PATCH_OPERATION",
        "op",
        `The operation cannot be honored. ${violation} (${where}: ${path})`,
        op,
      ),
    );
  }

  writeTarget(
    draft.unit,
    target,
    op === "remove" ? undefined : operation.value,
  );
  return null;
}

/** PayPal Emulator row statuses that are still PayPal's CREATED or APPROVED. */
const PATCHABLE_STATUSES: Record<string, true> = {
  PENDING: true,
  APPROVED: true,
};

/** PayPal's ceiling on `shipping.options` (its schema's own maxItems). */
const SHIPPING_OPTIONS_MAX = 30;

/**
 * The shipping rules PayPal applies to a purchase unit's `shipping.options`,
 * split by envelope like the money rules: the required-field and array-bound
 * failures are 400s.
 */
function shippingDetails(
  unit: Json,
  at: string,
): Array<ValidationDetail | null> {
  const shipping = asObject(unit.shipping);
  if (!Array.isArray(shipping.options)) return [];
  const options = shipping.options;

  const details: Array<ValidationDetail | null> = [];
  if (options.length > SHIPPING_OPTIONS_MAX) {
    details.push(
      invalid(
        "INVALID_ARRAY_MAX_ITEMS",
        `${at}/shipping/options`,
        "The number of items in an array parameter is too large: PayPal " +
          `accepts at most ${SHIPPING_OPTIONS_MAX} shipping options.`,
        options.length,
      ),
    );
  }
  options.forEach((raw, index) => {
    const option = asObject(raw);
    const field = `${at}/shipping/options/${index}`;
    details.push(
      required(`${field}/id`, option.id, "The shipping option id is required."),
      required(
        `${field}/label`,
        option.label,
        "The shipping option label the payer sees is required.",
      ),
      typeof option.selected === "boolean"
        ? null
        : invalid(
            "MISSING_REQUIRED_PARAMETER",
            `${field}/selected`,
            "Every shipping option must say whether it is selected.",
          ),
    );
  });
  return details;
}

/**
 * The 422 shipping rules: exactly one selected option, unique ids, options
 * XOR a fulfilment `type`, and a selected option whose amount is the one the
 * breakdown actually charges for shipping.
 */
function shippingIssues(unit: Json, at: string): UnprocessableDetail[] {
  const shipping = asObject(unit.shipping);
  if (!Array.isArray(shipping.options)) return [];
  const options = shipping.options.map(asObject);
  const issues: UnprocessableDetail[] = [];

  if (shipping.type !== undefined) {
    issues.push({
      field: `${at}/shipping/options`,
      location: "body",
      issue: "SHIPPING_OPTIONS_NOT_SUPPORTED",
      description:
        "Shipping options are not supported when shipping.type is specified.",
    });
  }

  const seen = new Set<string>();
  for (const option of options) {
    const id = typeof option.id === "string" ? option.id : "";
    if (!id) continue;
    if (seen.has(id)) {
      issues.push({
        field: `${at}/shipping/options`,
        location: "body",
        issue: "DUPLICATE_SHIPPING_OPTION_ID",
        description:
          "Please specify a unique shipping option id for each shipping " +
          "option provided in the request and try again.",
      });
      break;
    }
    seen.add(id);
  }

  const selected = options.filter((option) => option.selected === true);
  if (options.length > 0 && selected.length === 0) {
    issues.push({
      field: `${at}/shipping/options`,
      location: "body",
      issue: "SHIPPING_OPTION_NOT_SELECTED",
      description:
        "At least one of the shipping.option should be set to " +
        "'selected = true'.",
    });
  }
  if (selected.length > 1) {
    issues.push({
      field: `${at}/shipping/options`,
      location: "body",
      issue: "MULTIPLE_SHIPPING_OPTION_SELECTED",
      description: "Only one shipping.option can be set to 'selected = true'.",
    });
  }

  // The selected option IS the shipping the buyer pays for, so it has to be
  // the shipping the breakdown charges — otherwise the order totals one
  // figure and the checkout offers another.
  const charged = asObject(asObject(unit.amount).breakdown).shipping;
  const offered = selected[0]?.amount;
  if (charged !== undefined && offered !== undefined) {
    const chargedValue = asObject(charged).value;
    const offeredValue = asObject(offered).value;
    if (
      typeof chargedValue === "string" &&
      typeof offeredValue === "string" &&
      Number(chargedValue) !== Number(offeredValue)
    ) {
      issues.push({
        field: `${at}/shipping/options`,
        location: "body",
        issue: "PREFERRED_SHIPPING_OPTION_AMOUNT_MISMATCH",
        description:
          "The amount provided in the preferred shipping option should " +
          "match the amount provided in amount breakdown.",
      });
    }
  }

  return issues;
}

/**
 * `PATCH /v2/checkout/orders/{id}` — a JSON Patch document against an order
 * the buyer has not paid for yet. `204 No Content` on success, with the
 * patched amount landing in PayPal Emulator's payment row so the capture, a re-read
 * and the PAYMENT.CAPTURE.COMPLETED resource all report the new figure.
 *
 * The request body is an ARRAY, and since #227 the vendored `patch_request`
 * says so: a body that is not one earns the gate's `MALFORMED_REQUEST_JSON`
 * before this function is reached, which is the same refusal this function
 * used to build by hand. The narrowing below is a precondition, not a rule —
 * it throws, because reaching it means the gate was bypassed and a 500 is
 * the honest answer to that.
 */
export async function handlePatchOrder(
  id: string,
  body: unknown,
): Promise<EmulatorResponse> {
  const order = await getOrderById(id);
  if (!order) return notFound(`Order ${id} not found`);

  // PayPal patches an order with a CREATED or APPROVED status and nothing
  // else: once the money has moved the order is a receipt, not a draft.
  if (!PATCHABLE_STATUSES[order.status]) {
    return unprocessable(
      "ORDER_ALREADY_COMPLETED",
      `The order cannot be patched after it is completed: order ${id} is ` +
        `${order.status}. Create a new order for the new amount.`,
      { location: "body" },
    );
  }

  if (!Array.isArray(body)) {
    throw new TypeError(
      "handlePatchOrder was given a body that is not an array of operations. " +
        "PATCH /v2/checkout/orders/{id} is gated on patch_request, which " +
        "refuses that with MALFORMED_REQUEST_JSON before dispatch. See " +
        "lib/emulator/openapi/schema.ts.",
    );
  }
  // An empty patch changes nothing, which PayPal's own `minItems: 0` allows.
  if (body.length === 0) return { status: 204, body: null };

  const draft = draftOf(order);
  const approved = order.status === "APPROVED";
  for (const [index, operation] of body.entries()) {
    const refused = applyOperation(draft, operation, index, approved);
    if (refused) return refused;
  }
  // A patch `value` reaches this handler as sent (`patch_request` declares
  // it free-form), so the patched unit is narrowed through the create's own
  // `purchase_units`: an undeclared key in a patched item or address is
  // neither stored nor read back, as on create (#378).
  const { purchase_units: narrowed } = documentedBody(
    "POST",
    ["v2", "checkout", "orders"],
    { purchase_units: [draft.unit] },
  );
  draft.unit = asObject(Array.isArray(narrowed) ? narrowed[0] : undefined);

  // The patched order has to satisfy the rules a create would have applied:
  // an integration that patches its way to a breakdown that does not add up
  // must hear about it here rather than at capture.
  const at = unitAddress(draft.unit);
  const refusal = validateOrdersV2([
    ...purchaseUnitDetails(draft.unit),
    ...shippingDetails(draft.unit, at),
  ]);
  if (refusal) return refusal;
  const unknownCurrency = invalidCurrencyIssues(draft.unit, at);
  if (unknownCurrency.length > 0) return unprocessableAll(unknownCurrency);
  // Upper-cased after the 400 rules and the unknown-code rule, so a refusal
  // echoes the code as sent, and before the 422 rules and the store, as on
  // create.
  draft.unit = withUpperCaseCurrencies(draft.unit);

  const issues = [
    ...purchaseUnitIssues([draft.unit]),
    ...shippingIssues(draft.unit, at),
  ];
  if (issues.length > 0) return unprocessableAll(issues);
  const unsupported = unsupportedCurrencyIssue(draft.unit);
  if (unsupported) return unprocessableAll([unsupported]);

  const amount = asObject(draft.unit.amount);
  await setOrderDetails(id, {
    // Validated by purchaseUnitDetails above, like the create (#526).
    amount: Number(amount.value),
    currency: String(amount.currency_code),
    customer: draft.payerEmail,
  });
  setPurchaseUnit(id, detailOf(draft.unit));

  return { status: 204, body: null };
}

/**
 * The 422 a capture or an authorize meets on an order nobody has approved.
 * The issue follows what is pending, and the copy names the link the order
 * actually offers (orderWireStatus decides which), so the refusal and the
 * read cannot disagree:
 *
 *   • a card still facing its 3D Secure challenge: PAYER_ACTION_REQUIRED,
 *     the words PayPal uses for an action left at `payer-action`;
 *   • anything else unapproved: ORDER_NOT_APPROVED. That includes a PayPal
 *     wallet order that reads PAYER_ACTION_REQUIRED: sandbox refuses its
 *     capture with ORDER_NOT_APPROVED, not with the order's status (#838,
 *     measured 2026-10-08), so only the link the copy names differs.
 */
function unapprovedRefusal(
  order: Order,
  action: "capture" | "authorize",
): EmulatorResponse {
  const { id } = order;
  const source = getPaymentSource(id);
  if (source?.card?.challengePending) {
    return unprocessable(
      "PAYER_ACTION_REQUIRED",
      `Order ${id} is PAYER_ACTION_REQUIRED: the buyer has not completed 3D Secure authentication. Send them to the order's payer-action link (GET /approve?token=${id}) first, then ${action} with an empty payload.`,
    );
  }
  const link =
    orderWireStatus(order, source) === "PAYER_ACTION_REQUIRED"
      ? "payer-action"
      : "approve";
  return unprocessable(
    "ORDER_NOT_APPROVED",
    `Order ${id} has not been approved by the buyer. Open the order's ${link} link (GET /approve?token=${id}) first. Offline, visiting it approves instantly.`,
  );
}

export async function handleCaptureOrder(
  id: string,
): Promise<EmulatorResponse> {
  const order = await getOrderById(id);
  if (!order) return notFound(`Order ${id} not found`);

  // Intent gate — capturing an AUTHORIZE-intent order directly is a
  // different flow: authorize first, then capture the authorization.
  if (order.intent === "AUTHORIZE") {
    return unprocessable(
      "ACTION_DOES_NOT_MATCH_INTENT",
      `Order ${id} was created with intent AUTHORIZE. Call POST ` +
        `/v2/checkout/orders/${id}/authorize, then capture the returned ` +
        `authorization via POST /v2/payments/authorizations/{auth_id}/capture.`,
      { location: "body" },
    );
  }
  // Real PayPal refuses to capture an order the buyer hasn't approved, and a
  // create → capture flow with no approval step fails 100% of the time on
  // sandbox — so the emulator enforces the same rule rather than teaching it.
  if (order.status === "PENDING") return unapprovedRefusal(order, "capture");
  if (order.status !== "APPROVED") {
    return unprocessable(
      "ORDER_ALREADY_CAPTURED",
      `Order ${id} cannot be captured: its status is ${order.status}.`,
    );
  }

  // ── Failure simulation ───────────────────────────────────────────────────
  //
  // The magic amount picks a scenario; lib/emulator/failures.ts turns the
  // ones that are ERRORS into the response — the same table the
  // PayPal-Mock-Response hook in the router reads, so the two triggers
  // cannot drift. The scenarios below this line are the ones that answer 2xx
  // and differ in what they do to the order.
  const scenario = failureScenarioFor(order.amount);

  if (scenario === "instrument_declined") {
    // Deterministic: this amount ALWAYS declines, like Stripe's decline card.
    // The recovery a real integration must implement is restarting the
    // approval flow so the buyer picks another funding source.
    return scenarioFailure(scenario);
  }
  if (scenario === "rate_limit" && shouldFailOnce(`capture-429:${order.id}`)) {
    return scenarioFailure(scenario);
  }
  if (
    scenario === "server_error" &&
    shouldFailOnce(`capture-500:${order.id}`)
  ) {
    return scenarioFailure(scenario);
  }
  if (scenario === "slow") {
    // Succeeds — eventually. Lets client timeout/abort handling be exercised.
    await sleep(SLOW_RESPONSE_MS);
  }

  // Deterministic (ORD-X → CAP-X) so the capture id returned here, the one in
  // the webhook payload, and the one accepted by the refund endpoint all agree.
  const captureId = captureIdFor(order.id);

  if (scenario === "capture_denied") {
    // The capture CALL is accepted but the payment is declined — the async
    // denial pattern: 201 with captures[0].status DECLINED, then the
    // PAYMENT.CAPTURE.DENIED webhook.
    await setPaymentStatus(id, "DECLINED");
    fireWebhook(WEBHOOK_EVENTS.CAPTURE_DENIED, {
      id: order.id,
      type: "order",
      amount: order.amount,
      currency: order.currency,
      customer: order.customer,
      captureId,
    });

    return capturedOrderResponse(
      order,
      await captureFor(order, "DECLINED", "order"),
    );
  }

  if (scenario === "echeck") {
    // The call is ACCEPTED but the money hasn't moved: 201 with the capture
    // in status PENDING (reason ECHECK). Fulfilling here is the classic
    // eCheck bug — wait for PAYMENT.CAPTURE.COMPLETED (the row's Settle
    // button, standing in for days of bank settlement).
    await setPaymentStatus(id, "PENDING_SETTLEMENT");
    fireWebhook(WEBHOOK_EVENTS.CAPTURE_PENDING, {
      id: order.id,
      type: "order",
      amount: order.amount,
      currency: order.currency,
      customer: order.customer,
      captureId,
    });

    return capturedOrderResponse(
      order,
      await captureFor(order, "PENDING", "order"),
    );
  }

  await setPaymentStatus(id, "COMPLETED");

  // `store_in_vault: ON_SUCCESS` means exactly this moment: the money moved,
  // so the instrument may be saved. A token minted here fires the same
  // VAULT.PAYMENT-TOKEN.CREATED the vault's own endpoints fire.
  const source = getPaymentSource(order.id);
  const vaulted =
    source?.storeInVault && !source.vaultTokenId
      ? await vaultOrderSource(order, source)
      : source;

  // Drive the developer's webhook handler, exactly like a real capture would.
  fireWebhook(WEBHOOK_EVENTS.CAPTURE_COMPLETED, {
    id: order.id,
    type: "order",
    amount: order.amount,
    currency: order.currency,
    customer: order.customer,
    captureId,
  });

  // Magic .79: the buyer disputes the fresh capture immediately.
  if (scenario === "dispute") {
    openDisputeForOrder(
      { ...order, status: "COMPLETED" },
      "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
    ).catch(() => undefined);
  }

  return capturedOrderResponse(
    order,
    await captureFor(order, "COMPLETED", "order"),
    vaulted,
  );
}

/**
 * Authorize an approved AUTHORIZE-intent order: reserve funds without moving
 * them. Mirrors handleCaptureOrder's guards and magic-amount scenarios, sets
 * the order AUTHORIZED, and fires PAYMENT.AUTHORIZATION.CREATED. The
 * authorization id is derived from the order (ORD-X → AUTH-X) so the Payments
 * endpoints, the webhook payload, and the wire response all agree.
 */
export async function handleAuthorizeOrder(
  id: string,
): Promise<EmulatorResponse> {
  const order = await getOrderById(id);
  if (!order) return notFound(`Order ${id} not found`);

  if (order.intent !== "AUTHORIZE") {
    return unprocessable(
      "ACTION_DOES_NOT_MATCH_INTENT",
      `Order ${id} was created with intent CAPTURE. Call POST ` +
        `/v2/checkout/orders/${id}/capture instead.`,
      { location: "body" },
    );
  }
  if (order.status === "PENDING") return unapprovedRefusal(order, "authorize");
  // A card AUTHORIZE order reaches AUTHORIZED in its create call, so this is
  // also the refusal an integration meets when it follows PayPal's card
  // testing page and calls `/authorize` after that create (measured
  // 2026-10-02, #691; see chargeInCreateCall).
  if (order.status === "AUTHORIZED" || order.status === "VOIDED") {
    return unprocessable(
      "ORDER_ALREADY_AUTHORIZED",
      `Order ${id} has already been authorized (current status: ` +
        `${order.status}). Its authorization is ${authorizationIdFor(id)}.`,
    );
  }
  // A denied authorization leaves the order authorizable. Sandbox answers
  // `/authorize` on one `201 COMPLETED` with a new authorization, DENIED
  // again while the card still carries its rejection trigger (measured
  // 2026-10-02, #691). The emulator's stored card cannot change, so a retry
  // is always denied, and it keeps one authorization id per order
  // (ORD-X → AUTH-X) where sandbox mints a new one.
  if (authorizationDenied(order)) {
    const source = getPaymentSource(order.id);
    return {
      status: 201,
      body: buildOrder({
        id: order.id,
        status: "COMPLETED",
        currency: order.currency,
        createTime: order.createdAt,
        updateTime: nowIso(),
        unit: getPurchaseUnit(order.id),
        ...(source ? { paymentSource: paymentSourceWire(source) } : {}),
        authorizations: [authorizationFor(order, "DENIED")],
      }),
    };
  }
  if (order.status !== "APPROVED") {
    return unprocessable(
      "ORDER_ALREADY_CAPTURED",
      `Order ${id} cannot be authorized: its status is ${order.status}.`,
    );
  }

  // Failure simulation applies at the money-reserving step for this intent —
  // through the same table the capture path and the mock header read.
  const scenario = failureScenarioFor(order.amount);
  if (scenario === "instrument_declined") return scenarioFailure(scenario);
  if (scenario === "rate_limit" && shouldFailOnce(`auth-429:${order.id}`)) {
    return scenarioFailure(scenario);
  }
  if (scenario === "server_error" && shouldFailOnce(`auth-500:${order.id}`)) {
    return scenarioFailure(scenario);
  }
  if (scenario === "slow") await sleep(SLOW_RESPONSE_MS);

  await setPaymentStatus(id, "AUTHORIZED");

  fireWebhook(WEBHOOK_EVENTS.AUTHORIZATION_CREATED, {
    id: order.id,
    type: "order",
    amount: order.amount,
    currency: order.currency,
    customer: order.customer,
  });

  const payerEmail = payerEmailOf(order);
  return {
    status: 201,
    body: buildOrder({
      id: order.id,
      status: "COMPLETED",
      currency: order.currency,
      ...(payerEmail ? { payerEmail } : {}),
      createTime: order.createdAt,
      updateTime: nowIso(),
      authorizations: [
        authorizationFor({ ...order, status: "AUTHORIZED" }, "CREATED"),
      ],
    }),
  };
}
