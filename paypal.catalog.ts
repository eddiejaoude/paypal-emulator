// paypal.catalog.ts — your products and plans as code.
// Edit here or in the Studio dashboard, then: npm run catalog:apply -- offline
import { defineCatalog } from "@/lib/catalog/schema";

export default defineCatalog({
  products: {
    "studio-pro": {
      name: "Studio Pro",
      description: "The Pro tier of our SaaS.",
      type: "SERVICE",
      category: "SOFTWARE",
    },
  },

  plans: {
    "pro-monthly": {
      product: "studio-pro",
      name: "Pro — Monthly",
      interval: { unit: "MONTH", count: 1 },
      prices: { USD: 20, EUR: 19 },
      trial: { days: 14, price: 0 },
    },
    "pro-annual": {
      product: "studio-pro",
      name: "Pro — Annual",
      interval: { unit: "YEAR", count: 1 },
      prices: { USD: 200, EUR: 190 },
    },
  },
});
