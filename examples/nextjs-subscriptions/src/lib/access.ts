import type { AccessState } from "@/lib/store";

/** How each access state reads to the customer, on every page that shows one. */
export const ACCESS_COPY: Record<
  AccessState,
  { label: string; detail: string }
> = {
  pending: {
    label: "Waiting for activation",
    detail:
      "Access starts when PayPal's BILLING.SUBSCRIPTION.ACTIVATED webhook reaches this app.",
  },
  granted: {
    label: "Access granted",
    detail: "The subscription is paid up, as far as this app has been told.",
  },
  past_due: {
    label: "Past due",
    detail:
      "A payment failed and PayPal is retrying it. Access continues for now.",
  },
  revoked: {
    label: "Access revoked",
    detail:
      "The subscription is suspended, canceled or expired, so the app has turned access off.",
  },
};
