// paypal.catalog.ts — your products and plans as code.
// Edit here or in the PayPal Emulator dashboard, then: npm run catalog:apply -- offline
import { defineCatalog } from "@/lib/catalog/schema";

export default defineCatalog({
  products: {
    "acme-pro": {
      name: "Acme Pro",
      description: "The Pro tier of our SaaS.",
      type: "SERVICE",
      category: "SOFTWARE",
    },
  },

  plans: {
    "pro-monthly": {
      product: "acme-pro",
      name: "Pro monthly",
      interval: { unit: "MONTH", count: 1 },
      prices: { USD: 20, EUR: 19 },
      trial: { days: 14, price: 0 },
    },
    "pro-annual": {
      product: "acme-pro",
      name: "Pro annual",
      interval: { unit: "YEAR", count: 1 },
      prices: { USD: 200, EUR: 190 },
    },
  },
});
