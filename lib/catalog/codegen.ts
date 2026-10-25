/**
 * Render a CatalogInput back to paypal.catalog.ts source. Pure and
 * client-safe: the dashboard's form uses it to live-preview the code as you
 * edit, and Save (lib/catalog/save) writes exactly this rendering to the
 * catalog file. The file stays the source of truth — Save is just an editor
 * for it, and you can always Copy the code and paste it yourself instead.
 */

import type {
  CatalogInput,
  ProductInput,
  PlanInput,
} from "@/lib/catalog/schema";

/** A JS string literal with correct escaping (handles the em dash, quotes). */
function str(s: string): string {
  return JSON.stringify(s);
}

/** Object-literal key: bare when it's a safe identifier, quoted otherwise. */
function key(k: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
}

function num(n: number): string {
  return String(n);
}

function productBlock(k: string, p: ProductInput): string {
  const lines = [`    ${str(k)}: {`, `      name: ${str(p.name)},`];
  if (p.description) lines.push(`      description: ${str(p.description)},`);
  if (p.type) lines.push(`      type: ${str(p.type)},`);
  if (p.category) lines.push(`      category: ${str(p.category)},`);
  lines.push(`    },`);
  return lines.join("\n");
}

function planBlock(k: string, plan: PlanInput): string {
  const prices = Object.entries(plan.prices)
    .map(([cur, val]) => `${key(cur)}: ${num(val)}`)
    .join(", ");
  const count = plan.interval.count ?? 1;
  const lines = [
    `    ${str(k)}: {`,
    `      product: ${str(plan.product)},`,
    `      name: ${str(plan.name)},`,
  ];
  if (plan.description)
    lines.push(`      description: ${str(plan.description)},`);
  lines.push(
    `      interval: { unit: ${str(plan.interval.unit)}, count: ${count} },`,
    `      prices: { ${prices} },`,
  );
  if (plan.trial) {
    lines.push(
      `      trial: { days: ${num(plan.trial.days)}, price: ${num(plan.trial.price ?? 0)} },`,
    );
  }
  lines.push(`    },`);
  return lines.join("\n");
}

/** Render the whole catalog as a paypal.catalog.ts source string. */
export function catalogToCode(input: CatalogInput): string {
  const products = Object.entries(input.products)
    .map(([k, p]) => productBlock(k, p))
    .join("\n");
  const plans = Object.entries(input.plans)
    .map(([k, p]) => planBlock(k, p))
    .join("\n");

  return `// paypal.catalog.ts: your products and plans as code.
// Edit here or in the PayPal Emulator dashboard, then: npm run catalog:apply -- offline
import { defineCatalog } from "@/lib/catalog/schema";

export default defineCatalog({
  products: {
${products}
  },

  plans: {
${plans}
  },
});
`;
}
