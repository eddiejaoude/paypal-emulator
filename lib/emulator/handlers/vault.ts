/**
 * Payment Method Tokens v3 — the vault: saving a payment method now and
 * charging it later, with no buyer present.
 *
 * PayPal splits the save into two resources on purpose, and the split is the
 * whole lesson:
 *
 *   POST /v3/vault/setup-tokens    a TEMPORARY hold on the instrument. A card
 *                                  with no verification is APPROVED at once;
 *                                  a PayPal wallet — and a card with a 3D
 *                                  Secure contingency — comes back
 *                                  PAYER_ACTION_REQUIRED with an `approve`
 *                                  link the buyer must follow.
 *   POST /v3/vault/payment-tokens  exchanges an APPROVED setup token for the
 *                                  PERMANENT token, which is the thing you
 *                                  store and charge. This is what fires
 *                                  VAULT.PAYMENT-TOKEN.CREATED.
 *
 * An integration that skips the middle step gets PayPal's own refusal here —
 * `422 INVALID_SETUP_TOKEN`, "use an approved setup token to save the payer's
 * payment method to the vault" — which is exactly the error that sends real
 * integrations looking for the approval leg they forgot to implement.
 *
 * Shapes and links: the setup token's link set follows its status (`approve`
 * before consent, `confirm` after), the payment token's is `self` + `delete`,
 * and both are built in lib/emulator/wire.ts from PayPal's own samples.
 *   https://developer.paypal.com/docs/api/payment-tokens/v3/
 *   https://developer.paypal.com/api/payment-tokens/save-without-purchase/cards
 *   https://developer.paypal.com/api/payment-tokens/save-without-purchase/paypal
 *
 * Cards never reach storage: PayPal answers with a brand, the last four
 * digits and an expiry, and that is all lib/vault-store.ts keeps.
 */

import {
  deleteVaultToken,
  getVaultTokenById,
  getVaultTokensForCustomer,
  upsertVaultToken,
} from "@/lib/vault-store";
import { fireWebhook } from "@/lib/emulator/events";
import {
  cardBrandFor,
  lastDigitsOf,
  testCardFor,
  type TestCard,
} from "@/lib/test-cards";
import {
  invalid,
  validate,
  validationFailure,
  type ValidationDetail,
} from "@/lib/emulator/validate";
import {
  asObject,
  asString,
  buildVaultPaymentToken,
  buildVaultSetupToken,
  buildVaultTokenList,
  notFound,
  randomId,
  unprocessable,
  vaultCustomerIdFor,
  vaultTokenWireInput,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";
import type { VaultToken } from "@/types";
import { nowIso } from "@/lib/now";

/** The emulator's default buyer, the one every other offline flow uses. */
const DEFAULT_BUYER = "buyer@personal.example.com";

/**
 * The `verification.method` that makes PayPal run 3D Secure on every save,
 * whatever the card and whatever the region.
 * https://developer.paypal.com/api/payment-tokens/save-without-purchase/cards
 */
const SCA_ALWAYS = "SCA_ALWAYS";

/**
 * Whether saving this card needs the buyer: a 3D Secure step-up card, or any
 * card whose request asked for `SCA_ALWAYS`. Everything else is a
 * format-only check at PayPal ("there's usually no transaction when saving a
 * card") and comes back APPROVED immediately.
 * https://developer.paypal.com/api/payment-tokens/save-without-purchase/cards
 *
 * `verification_method` is the only spelling Payment Tokens v3 declares on a
 * setup token's card. The Orders v2 form, `attributes.verification.method`,
 * is not declared here, so the router drops it before it gets here
 * (documentedBody, #378).
 */
function cardNeedsApproval(card: Json, known: TestCard | null): boolean {
  if (asString(card.verification_method) === SCA_ALWAYS) return true;
  return known?.threeDSecure?.challenge === true;
}

/** The stored source of a card save — brand, last four, expiry, name. */
function cardSourceOf(
  card: Json,
): Pick<
  VaultToken,
  "cardBrand" | "cardLastDigits" | "cardExpiry" | "cardName"
> & { sourceType: "CARD" } {
  const number = asString(card.number);
  const expiry = asString(card.expiry);
  const name = asString(card.name);
  return {
    sourceType: "CARD",
    cardBrand: cardBrandFor(number),
    cardLastDigits: lastDigitsOf(number),
    ...(expiry ? { cardExpiry: expiry } : {}),
    ...(name ? { cardName: name } : {}),
  };
}

/** The `resource` a VAULT.PAYMENT-TOKEN.* event carries. */
export function vaultTokenResource(token: VaultToken) {
  return {
    id: token.id,
    type: "vault-token" as const,
    vaultToken: token,
    ...(token.email ? { customer: token.email } : {}),
  };
}

/**
 * The customer a vault request names: the caller's `customer.id` when it
 * supplied one, otherwise the id derived from whichever email the flow knows.
 * PayPal mints the customer on the first save and expects it back on every
 * later one, which is what links a buyer's second card to their first.
 */
function customerOf(
  body: Json,
  email: string,
): { customerId: string; merchantCustomerId?: string; email?: string } {
  const customer = asObject(body.customer);
  const supplied = asString(customer.id);
  const merchantCustomerId = asString(customer.merchant_customer_id);
  // A merchant customer reference that IS an email is the buyer's address —
  // PayPal documents the field as the merchant's own representation of the
  // customer, and PayPal Emulator's dashboard groups buyers by email, so it is the
  // one case where the reference tells us who the saved method belongs to.
  const known = merchantCustomerId.includes("@") ? merchantCustomerId : email;
  return {
    customerId: supplied || vaultCustomerIdFor(known),
    ...(merchantCustomerId ? { merchantCustomerId } : {}),
    ...(known ? { email: known } : {}),
  };
}

/**
 * The card rules PayPal applies to a vault request. The number and the
 * expiry are the two fields a save cannot do without: a token minted from a
 * missing number would be a saved method that can never be charged.
 * https://developer.paypal.com/docs/api/payment-tokens/v3/#setup-tokens_create
 */
function cardDetails(card: Json): Array<ValidationDetail | null> {
  return [
    card.number === undefined
      ? invalid(
          "MISSING_REQUIRED_PARAMETER",
          "/payment_source/card/number",
          "The primary account number (PAN) for the payment card.",
        )
      : null,
    card.expiry === undefined
      ? invalid(
          "MISSING_REQUIRED_PARAMETER",
          "/payment_source/card/expiry",
          "The card expiration year and month, in Internet date format.",
        )
      : null,
  ];
}

/**
 * `POST /v3/vault/setup-tokens` — hold an instrument, and say whether the
 * buyer has to approve it.
 *
 * A card comes back APPROVED unless the request (or the test card) asks for
 * 3D Secure; a PayPal wallet ALWAYS comes back PAYER_ACTION_REQUIRED,
 * because saving a wallet is a billing agreement and only the buyer can
 * consent to one.
 */
export async function handleCreateSetupToken(
  body: Json,
): Promise<EmulatorResponse> {
  const source = asObject(body.payment_source);
  const card = asObject(source.card);
  const paypal = asObject(source.paypal);
  const hasCard = source.card !== undefined;
  const hasPaypal = source.paypal !== undefined;

  if (!hasCard && !hasPaypal) {
    return validationFailure(
      invalid(
        "MISSING_REQUIRED_PARAMETER",
        "/payment_source",
        "The payment method to vault with the instrument details. PayPal Emulator's emulator vaults `card` and `paypal`.",
      ),
    );
  }
  if (hasCard) {
    const refusal = validate(cardDetails(card));
    if (refusal) return refusal;
  }

  const now = nowIso();
  // A wallet's buyer is the one who approves it: Payment Tokens v3 declares
  // no `email_address` on a setup token's `paypal` source, so the router
  // drops one before it gets here (documentedBody, #378).
  const email = hasPaypal ? DEFAULT_BUYER : "";
  const customer = customerOf(body, email);
  const known = hasCard ? testCardFor(asString(card.number)) : null;
  const needsApproval = hasCard ? cardNeedsApproval(card, known) : true;

  const token: VaultToken = {
    id: `SETUP-${randomId(8)}`,
    kind: "SETUP",
    status: needsApproval ? "PAYER_ACTION_REQUIRED" : "APPROVED",
    ...customer,
    ...(hasCard
      ? cardSourceOf(card)
      : {
          sourceType: "PAYPAL" as const,
          usageType: asString(paypal.usage_type) || "MERCHANT",
          ...(asString(paypal.usage_pattern)
            ? { usagePattern: asString(paypal.usage_pattern) }
            : {}),
          ...(asString(paypal.description)
            ? { description: asString(paypal.description) }
            : {}),
        }),
    createdAt: now,
    updatedAt: now,
  };
  await upsertVaultToken(token);

  return { status: 201, body: setupTokenBody(token) };
}

/**
 * A stored setup token as its wire body. The create 201 and the read 200 are
 * the same object — PayPal's samples differ only in the status the token has
 * reached, and the link set follows from that.
 */
function setupTokenBody(token: VaultToken): Record<string, unknown> {
  const { source, ...identity } = vaultTokenWireInput(token);
  return buildVaultSetupToken({
    ...identity,
    status: token.status === "APPROVED" ? "APPROVED" : "PAYER_ACTION_REQUIRED",
    source,
  });
}

/**
 * `GET /v3/vault/setup-tokens/{id}` — the state of a setup token, which is
 * where an integration reads the buyer's verdict after the approval leg.
 */
export async function handleGetSetupToken(
  id: string,
): Promise<EmulatorResponse> {
  const token = await getVaultTokenById(id);
  if (!token || token.kind !== "SETUP") {
    return notFound(`Setup token ${id} not found`);
  }
  return { status: 200, body: setupTokenBody(token) };
}

/**
 * PayPal's refusal when the setup token named cannot be exchanged: absent,
 * already spent, or still waiting on the buyer.
 * `INVALID_SETUP_TOKEN` is PayPal's own issue name for it.
 */
function invalidSetupToken(reason: string): EmulatorResponse {
  return unprocessable("INVALID_SETUP_TOKEN", reason, {
    field: "/payment_source/token/id",
    location: "body",
  });
}

/**
 * Save a token for a customer and announce it. The one place
 * VAULT.PAYMENT-TOKEN.CREATED is fired from, so a token minted by the vault
 * endpoints and one minted by an order's `store_in_vault` instruction arrive
 * at a handler identically.
 */
export async function mintPaymentToken(
  fields: Omit<VaultToken, "id" | "kind" | "status">,
): Promise<VaultToken> {
  const token: VaultToken = {
    ...fields,
    id: `VT-${randomId(8)}`,
    kind: "PAYMENT",
    status: "VAULTED",
  };
  await upsertVaultToken(token);
  fireWebhook(
    WEBHOOK_EVENTS.VAULT_PAYMENT_TOKEN_CREATED,
    vaultTokenResource(token),
  );
  return token;
}

/**
 * `POST /v3/vault/payment-tokens` — exchange an approved setup token for the
 * permanent one, or vault a card directly.
 *
 * The setup token is CONSUMED: PayPal's is a one-time reference to the
 * instrument, so a second exchange of the same id is refused rather than
 * quietly minting a second saved method for one consent.
 */
export async function handleCreatePaymentToken(
  body: Json,
): Promise<EmulatorResponse> {
  const source = asObject(body.payment_source);
  const setupId = asString(asObject(source.token).id);
  const card = asObject(source.card);
  const now = nowIso();

  if (setupId) {
    const setup = await getVaultTokenById(setupId);
    if (!setup || setup.kind !== "SETUP") {
      return invalidSetupToken(
        `Setup token ${setupId} does not exist. Create one with POST /v3/vault/setup-tokens.`,
      );
    }
    if (setup.status !== "APPROVED") {
      return invalidSetupToken(
        `Setup token ${setupId} is ${setup.status}. Use an approved setup token to save the payer's payment method to the vault. Send the buyer through its approve link first.`,
      );
    }

    const supplied = customerOf(body, setup.email ?? "");
    await deleteVaultToken(setup.id);
    const token = await mintPaymentToken({
      sourceType: setup.sourceType,
      customerId: setup.customerId,
      ...(setup.merchantCustomerId || supplied.merchantCustomerId
        ? {
            merchantCustomerId:
              supplied.merchantCustomerId ?? setup.merchantCustomerId,
          }
        : {}),
      ...(setup.email ? { email: setup.email } : {}),
      ...(setup.cardBrand ? { cardBrand: setup.cardBrand } : {}),
      ...(setup.cardLastDigits ? { cardLastDigits: setup.cardLastDigits } : {}),
      ...(setup.cardExpiry ? { cardExpiry: setup.cardExpiry } : {}),
      ...(setup.cardName ? { cardName: setup.cardName } : {}),
      ...(setup.usageType ? { usageType: setup.usageType } : {}),
      ...(setup.usagePattern ? { usagePattern: setup.usagePattern } : {}),
      ...(setup.description ? { description: setup.description } : {}),
      createdAt: now,
      updatedAt: now,
    });
    return {
      status: 201,
      body: buildVaultPaymentToken(vaultTokenWireInput(token)),
    };
  }

  if (source.card === undefined) {
    return validationFailure(
      invalid(
        "MISSING_REQUIRED_PARAMETER",
        "/payment_source",
        "Vault a card directly, or exchange an approved setup token with `token`.",
      ),
    );
  }
  const refusal = validate(cardDetails(card));
  if (refusal) return refusal;

  const customer = customerOf(body, "");
  const token = await mintPaymentToken({
    ...customer,
    ...cardSourceOf(card),
    createdAt: now,
    updatedAt: now,
  });
  return {
    status: 201,
    body: buildVaultPaymentToken(vaultTokenWireInput(token)),
  };
}

/** `GET /v3/vault/payment-tokens/{id}` — one saved payment method. */
export async function handleGetPaymentToken(
  id: string,
): Promise<EmulatorResponse> {
  const token = await getVaultTokenById(id);
  if (!token || token.kind !== "PAYMENT") {
    return notFound(`Payment token ${id} not found`);
  }
  return {
    status: 200,
    body: buildVaultPaymentToken(vaultTokenWireInput(token)),
  };
}

/** PayPal's ceiling on a vault page, from its own `page_size` parameter. */
const MAX_PAGE_SIZE = 5;

/**
 * `GET /v3/vault/payment-tokens?customer_id=…` — a customer's whole vault,
 * paged. `customer_id` is required, and PayPal reports the totals only when
 * the caller asks for them with `total_required`.
 */
export async function handleListPaymentTokens(
  query: URLSearchParams,
): Promise<EmulatorResponse> {
  const customerId = query.get("customer_id") ?? "";
  if (!customerId) {
    return validationFailure(
      invalid(
        "MISSING_REQUIRED_PARAMETER",
        "customer_id",
        "A unique identifier representing a specific customer in merchant's/partner's system or records.",
      ),
    );
  }

  const all = await getVaultTokensForCustomer(customerId);
  const pageSize = Math.min(
    Math.max(
      Number(query.get("page_size") ?? MAX_PAGE_SIZE) || MAX_PAGE_SIZE,
      1,
    ),
    MAX_PAGE_SIZE,
  );
  const page = Math.max(Number(query.get("page") ?? 1) || 1, 1);
  const start = (page - 1) * pageSize;

  return {
    status: 200,
    body: buildVaultTokenList({
      customerId,
      tokens: all.slice(start, start + pageSize).map(vaultTokenWireInput),
      page,
      pageSize,
      totalItems: all.length,
      totalRequired: query.get("total_required") === "true",
    }),
  };
}

/**
 * `DELETE /v3/vault/payment-tokens/{id}` — forget a saved method. PayPal
 * answers 204 with no body and sends VAULT.PAYMENT-TOKEN.DELETED, which is
 * the only notice a handler gets that a stored token it holds is now dead.
 */
export async function handleDeletePaymentToken(
  id: string,
): Promise<EmulatorResponse> {
  const token = await getVaultTokenById(id);
  if (!token || token.kind !== "PAYMENT") {
    return notFound(`Payment token ${id} not found`);
  }
  await deleteVaultToken(id);
  fireWebhook(
    WEBHOOK_EVENTS.VAULT_PAYMENT_TOKEN_DELETED,
    vaultTokenResource(token),
  );
  return { status: 204, body: null };
}

/**
 * The buyer approving a setup token — the leg that happens on paypal.com in
 * production, reached offline through the same `/approve` link every other
 * emulator flow uses (lib/emulator/handlers/approve.ts).
 *
 * Approval does NOT vault anything: PayPal's flow requires the merchant to
 * exchange the approved setup token for a payment token, and an emulator
 * that saved the method here would hide the step that fires
 * VAULT.PAYMENT-TOKEN.CREATED.
 */
export async function approveSetupToken(
  token: VaultToken,
): Promise<EmulatorResponse> {
  if (token.status === "PAYER_ACTION_REQUIRED") {
    await upsertVaultToken({
      ...token,
      status: "APPROVED",
      updatedAt: nowIso(),
    });
    return {
      status: 200,
      body: {
        message: `Buyer approval simulated: setup token ${token.id} is APPROVED. Exchange it with POST /v3/vault/payment-tokens carrying { "payment_source": { "token": { "id": "${token.id}", "type": "SETUP_TOKEN" } } }, exactly like production.`,
      },
    };
  }
  return {
    status: 200,
    body: {
      message: `Setup token ${token.id} is already ${token.status}. Exchange it for a payment token next.`,
    },
  };
}
