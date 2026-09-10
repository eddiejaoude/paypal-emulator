import type { PayPalCapture, PayPalOrder } from "@/lib/paypal";

export const PRODUCT = {
  name: "Contour pour-over set",
  eyebrow: "Small-batch stoneware",
  description:
    "A hand-glazed brewer and matching cup designed for quiet morning rituals.",
  amountMinor: 4800,
  currency: "USD",
} as const;

export function formatProductPrice(): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: PRODUCT.currency,
  }).format(PRODUCT.amountMinor / 100);
}

export function completedProductCapture(
  order: PayPalOrder,
): PayPalCapture | null {
  if (order.status !== "COMPLETED" || order.captures.length !== 1) return null;

  const capture = order.captures[0];
  if (!capture) return null;
  const expectedValue = (PRODUCT.amountMinor / 100).toFixed(2);
  return capture.status === "COMPLETED" &&
    capture.amount.currencyCode === PRODUCT.currency &&
    capture.amount.value === expectedValue
    ? capture
    : null;
}

export function formatCapturePrice(capture: PayPalCapture): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: capture.amount.currencyCode,
  }).format(Number(capture.amount.value));
}
