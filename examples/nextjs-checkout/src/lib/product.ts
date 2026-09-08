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
