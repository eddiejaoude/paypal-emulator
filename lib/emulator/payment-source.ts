import "server-only";

/**
 * The instrument an order was created with — `payment_source` — and what the
 * emulator has to remember about it between the create call and the money
 * moving.
 *
 * The wallet flow needs none of this: the buyer picks their instrument on
 * paypal.com, and PayPal Emulator only ever knows the payer. A CARD order is
 * different, because the caller names the instrument itself and PayPal's
 * answer depends on which card it is:
 *
 *   • an ordinary test card is charged inside the create call — PayPal's
 *     single-step card flow, `status: "COMPLETED"` with the capture inside;
 *   • a rejection trigger in the card's name is refused by the processor,
 *     with a documented `processor_response.response_code`;
 *   • a 3D Secure step-up card parks the order in `PAYER_ACTION_REQUIRED`
 *     with a `payer-action` link, and only after the buyer authenticates does
 *     the order carry an `authentication_result`;
 *   • a PayPal wallet named WITHOUT a `vault_id` parks the order in
 *     `PAYER_ACTION_REQUIRED` too: the buyer still has to log in and approve,
 *     and PayPal sends them through `payer-action` rather than `approve`
 *     (see awaitsPayerAction).
 *
 * Which of those a number produces is data, not logic: lib/test-cards.ts is
 * a checked-in copy of PayPal's own sandbox tables.
 *
 * Stored in memory, next to the approval context and the purchase unit, and
 * for the same reason: a checkout session matters for minutes, not restarts,
 * and PayPal's is just as ephemeral. What SURVIVES a restart is the vaulted
 * token (lib/vault-store.ts) — the thing a merchant is supposed to keep.
 *
 * https://developer.paypal.com/docs/api/orders/v2/#definition-card
 * https://developer.paypal.com/api/orders-v2/expanded/3d-secure
 */

import {
  cardBrandFor,
  lastDigitsOf,
  rejectionTriggerFor,
  testCardFor,
  REJECTED_AVS_CODE,
  REJECTED_CVV_CODE,
  type RejectionTrigger,
  type ThreeDSecureOutcome,
} from "@/lib/test-cards";
import {
  asObject,
  asString,
  type Json,
  type OrderPaymentSourceInput,
} from "@/lib/emulator/wire";

/** The card an order names, reduced to what PayPal echoes back plus verdicts. */
export interface StoredCard {
  brand: string;
  lastDigits: string;
  expiry?: string;
  name?: string;
  /**
   * The 3D Secure outcome this card produces, when it is one of PayPal's 3DS
   * test cards or the request asked for `SCA_ALWAYS`.
   */
  threeDSecure?: ThreeDSecureOutcome;
  /**
   * True while the buyer still has to authenticate: the order sits in
   * PAYER_ACTION_REQUIRED and no money may move. Cleared by the approval leg.
   */
  challengePending?: boolean;
  /** The rejection trigger the request carried, if any. */
  rejection?: RejectionTrigger;
  /**
   * True when the request sent `card.billing_address`, which is what an
   * address verification (AVS) result needs: sandbox reports an `avs_code`
   * for a card sent with one and none for the same card sent without
   * (#693, measured 2026-10-02).
   */
  billingAddress?: true;
  /** Set when the order is paid with a SAVED card rather than a number. */
  vaultId?: string;
}

/** What an order remembers about the instrument that funds it. */
export interface StoredPaymentSource {
  type: "CARD" | "PAYPAL";
  card?: StoredCard;
  paypal?: {
    email?: string;
    usageType?: string;
    usagePattern?: string;
    description?: string;
    /** Set when the order is paid with a saved PayPal wallet. */
    vaultId?: string;
  };
  /**
   * `attributes.vault.store_in_vault: "ON_SUCCESS"` — save the instrument
   * once the money actually moves. PayPal's own enum has exactly that one
   * value, and the timing is the point: nothing is vaulted until a capture
   * succeeds.
   * https://developer.paypal.com/docs/api/orders/v2/#definition-vault_instruction_base
   */
  storeInVault?: boolean;
  /** The customer the vault instruction names, when it named one. */
  customerId?: string;
  merchantCustomerId?: string;
  /** The token minted for this order, once its capture vaulted the source. */
  vaultTokenId?: string;
}

/** PayPal's only `store_in_vault` value. */
const ON_SUCCESS = "ON_SUCCESS";

/** The verification method that forces 3D Secure on every transaction. */
const SCA_ALWAYS = "SCA_ALWAYS";

/**
 * What a 3D Secure run reports for a card PayPal's tables say nothing about,
 * when the request asked for `SCA_ALWAYS`: enrolled, challenged, and — once
 * the buyer authenticates — liability shifted. That is PayPal's test case 7,
 * the successful step-up, which is the scenario `SCA_ALWAYS` exists to reach.
 */
const FORCED_STEP_UP: ThreeDSecureOutcome = {
  enrollmentStatus: "Y",
  authenticationStatus: "Y",
  liabilityShift: "POSSIBLE",
  challenge: true,
};

/**
 * Read a create-order request's `payment_source` into what the order has to
 * remember, or null when the request named no instrument (the wallet flow).
 *
 * `vault_id` on either source means "charge the saved method": the caller
 * sends no number at all, so the brand and last digits come from the stored
 * token instead (lib/emulator/handlers/orders.ts resolves it).
 */
export function readPaymentSource(body: Json): StoredPaymentSource | null {
  const source = asObject(body.payment_source);
  const hasCard = source.card !== undefined;
  const hasPaypal = source.paypal !== undefined;
  const token = asObject(source.token);
  const tokenId = asString(token.id);

  // Orders v2 types `payment_source.token` as a BILLING_AGREEMENT — a saved
  // PayPal wallet IS one, so a token id here charges the vaulted wallet.
  if (!hasCard && !hasPaypal && tokenId) {
    return { type: "PAYPAL", paypal: { vaultId: tokenId } };
  }

  if (hasCard) {
    const card = asObject(source.card);
    const attributes = asObject(card.attributes);
    const vault = asObject(attributes.vault);
    const customer = asObject(attributes.customer);
    const vaultId = asString(card.vault_id);
    const number = asString(card.number);
    const name = asString(card.name);
    const expiry = asString(card.expiry);
    const method = asString(asObject(attributes.verification).method);
    const known = testCardFor(number);
    // PayPal reads a rejection trigger from the cardholder name or the first
    // billing address line, and matches it exactly.
    const rejection = rejectionTriggerFor([
      name,
      asString(asObject(card.billing_address).address_line_1),
    ]);
    const threeDSecure =
      known?.threeDSecure ??
      (method === SCA_ALWAYS && !vaultId ? FORCED_STEP_UP : undefined);
    const billingAddress = card.billing_address !== undefined;

    return {
      type: "CARD",
      card: {
        brand: cardBrandFor(number),
        lastDigits: lastDigitsOf(number),
        ...(expiry ? { expiry } : {}),
        ...(name ? { name } : {}),
        ...(threeDSecure ? { threeDSecure } : {}),
        ...(threeDSecure?.challenge ? { challengePending: true } : {}),
        ...(rejection ? { rejection } : {}),
        ...(billingAddress ? { billingAddress: true as const } : {}),
        ...(vaultId ? { vaultId } : {}),
      },
      ...vaultInstruction(vault, customer),
    };
  }

  if (hasPaypal) {
    const paypal = asObject(source.paypal);
    const attributes = asObject(paypal.attributes);
    const vault = asObject(attributes.vault);
    const customer = asObject(attributes.customer);
    const email = asString(paypal.email_address);
    const vaultId = asString(paypal.vault_id);
    return {
      type: "PAYPAL",
      paypal: {
        ...(email ? { email } : {}),
        ...(asString(vault.usage_type)
          ? { usageType: asString(vault.usage_type) }
          : {}),
        ...(asString(vault.usage_pattern)
          ? { usagePattern: asString(vault.usage_pattern) }
          : {}),
        ...(asString(vault.description)
          ? { description: asString(vault.description) }
          : {}),
        ...(vaultId ? { vaultId } : {}),
      },
      ...vaultInstruction(vault, customer),
    };
  }

  return null;
}

/** The `attributes.vault` / `attributes.customer` half of a payment source. */
function vaultInstruction(
  vault: Json,
  customer: Json,
): Pick<
  StoredPaymentSource,
  "storeInVault" | "customerId" | "merchantCustomerId"
> {
  const customerId = asString(customer.id);
  const merchantCustomerId = asString(customer.merchant_customer_id);
  return {
    ...(asString(vault.store_in_vault) === ON_SUCCESS
      ? { storeInVault: true }
      : {}),
    ...(customerId ? { customerId } : {}),
    ...(merchantCustomerId ? { merchantCustomerId } : {}),
  };
}

/**
 * The stored source as an order response reports it.
 *
 * `authentication_result` appears only once 3D Secure has actually run: a
 * frictionless card carries it from the create call, and a step-up card only
 * after the buyer authenticates. Reporting a challenge's result before the
 * challenge would teach an integration to read liability_shift from a
 * response that does not yet have one.
 */
export function paymentSourceWire(
  source: StoredPaymentSource,
): OrderPaymentSourceInput {
  const vault = source.vaultTokenId
    ? {
        vault: {
          id: source.vaultTokenId,
          customerId: source.customerId ?? "",
        },
      }
    : {};

  if (source.type === "CARD" && source.card) {
    const card = source.card;
    // A frictionless card is authenticated by the time the create call
    // answers; a step-up card only after the buyer completes the challenge.
    const authenticated = card.challengePending ? undefined : card.threeDSecure;
    return {
      card: {
        brand: card.brand,
        lastDigits: card.lastDigits,
        ...(card.expiry ? { expiry: card.expiry } : {}),
        ...(card.name ? { name: card.name } : {}),
        ...(authenticated
          ? {
              authentication: {
                liabilityShift: authenticated.liabilityShift,
                ...(authenticated.enrollmentStatus
                  ? { enrollmentStatus: authenticated.enrollmentStatus }
                  : {}),
                ...(authenticated.authenticationStatus
                  ? {
                      authenticationStatus: authenticated.authenticationStatus,
                    }
                  : {}),
              },
            }
          : {}),
        ...vault,
      },
    };
  }

  return {
    paypal: {
      ...(source.paypal?.email ? { email: source.paypal.email } : {}),
      ...vault,
    },
  };
}

/**
 * What sandbox's processor answered for an approved card, measured on the
 * contract card `4012888888881881` (and on `4111111111111111` before it)
 * in every credentialed run for #624 and #693: AVS `A`, CVV `M` and
 * response code `0000`, whatever the security code (the contract card
 * sends none). PayPal publishes no table for an approved card, so these
 * are the measurement, not a lookup.
 */
const APPROVED_AVS_CODE = "A";
const APPROVED_CVV_CODE = "M";
const APPROVED_RESPONSE_CODE = "0000";

/**
 * The `processor_response` a card capture carries, which follows the
 * capture's status: a DECLINED capture reports a refusal and any other an
 * approval. The card's rejection trigger is not the verdict by itself,
 * because a capture can end up either way without it deciding: a 3D Secure
 * card is parked before the trigger is read and captured once the buyer
 * authenticates, and a magic amount can decline a card that had none.
 *
 * A refused card: PayPal states that every rejection scenario reports the
 * AVS code as globally unavailable and the CVV code as not processed,
 * whichever trigger was used, and that the response code is the trigger's
 * own. A DECLINED capture with no trigger gets none, since no code was
 * documented or measured for it.
 * https://developer.paypal.com/tools/sandbox/card-testing/
 *
 * An approved card: the measured codes above, with `avs_code` only when
 * the request carried a billing address to verify (StoredCard).
 */
export function processorResponseFor(
  card: StoredCard,
  declined: boolean,
): Record<string, string> | undefined {
  if (declined) {
    return card.rejection
      ? {
          avs_code: REJECTED_AVS_CODE,
          cvv_code: REJECTED_CVV_CODE,
          response_code: card.rejection.responseCode,
        }
      : undefined;
  }
  return {
    ...(card.billingAddress ? { avs_code: APPROVED_AVS_CODE } : {}),
    cvv_code: APPROVED_CVV_CODE,
    response_code: APPROVED_RESPONSE_CODE,
  };
}

// ─── Per-order storage ───────────────────────────────────────────────────────

const MAX_ENTRIES = 500;

const globalForSources = globalThis as unknown as {
  __paypalEmulatorPaymentSources?: Map<string, StoredPaymentSource>;
};

function store(): Map<string, StoredPaymentSource> {
  return (globalForSources.__paypalEmulatorPaymentSources ??= new Map());
}

export function rememberPaymentSource(
  orderId: string,
  source: StoredPaymentSource,
): void {
  const map = store();
  map.set(orderId, source);
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** The instrument this order was created with, or null when it named none. */
export function getPaymentSource(orderId: string): StoredPaymentSource | null {
  return store().get(orderId) ?? null;
}

/**
 * Whether an order created with this source waits on the buyer in
 * PAYER_ACTION_REQUIRED, rather than CREATED (no source) or charged in the
 * create call (a card, or a saved wallet):
 *
 *   • a card facing a 3D Secure challenge, until the buyer authenticates;
 *   • a PayPal wallet named without a `vault_id`, which is PayPal's current
 *     Orders v2 flow in place of the deprecated `application_context`. Its
 *     "Sample JSON order request 1" (https://developer.paypal.com/whats-an-order.md)
 *     answers a create with `payment_source.paypal.experience_context`
 *     `PAYER_ACTION_REQUIRED`, linking `self` and `payer-action` (#838).
 *
 * Read only while the order is unapproved: approval moves the stored row on,
 * and the row decides every later status (orderWireStatus in
 * lib/emulator/handlers/orders.ts).
 */
export function awaitsPayerAction(source: StoredPaymentSource | null): boolean {
  if (source === null) return false;
  if (source.card?.challengePending === true) return true;
  return source.type === "PAYPAL" && source.paypal?.vaultId === undefined;
}

/**
 * The buyer completed the 3D Secure challenge: the order may move money, and
 * a read now reports the authentication result. Returns the source, or null
 * when this order has no card waiting on one.
 */
export function completeCardChallenge(
  orderId: string,
): StoredPaymentSource | null {
  const source = store().get(orderId);
  if (!source?.card?.challengePending) return null;
  const settled: StoredPaymentSource = {
    ...source,
    card: { ...source.card, challengePending: false },
  };
  store().set(orderId, settled);
  return settled;
}
