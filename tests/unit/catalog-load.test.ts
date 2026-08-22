/**
 * The dynamic catalog loader — apply/view must see the file ON DISK (a
 * dashboard Save under `next start`, or STUDIO_CATALOG_FILE in tests), and
 * fall back to the compiled import when the file is missing or unevaluable.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { loadCatalogInput } from "@/lib/catalog/load";
import compiled from "@/paypal.catalog";

const DIR = ".tmp-load-unit";
const FILE = `${DIR}/paypal.catalog.generated.ts`;

beforeAll(() => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  process.env.STUDIO_CATALOG_FILE = FILE;
});
afterAll(() => {
  delete process.env.STUDIO_CATALOG_FILE;
  rmSync(DIR, { recursive: true, force: true });
});

describe("loadCatalogInput", () => {
  it("falls back to the compiled catalog when the file is missing", async () => {
    const loaded = await loadCatalogInput();
    expect(loaded).toEqual(compiled);
  });

  it("reads the file on disk, not the compiled copy", async () => {
    writeFileSync(
      FILE,
      `// generated for test
import { defineCatalog } from "@/lib/catalog/schema";

export default defineCatalog({
  products: {
    "studio-pro": { name: "Edited Pro" },
  },
  plans: {
    "pro-monthly": {
      product: "studio-pro",
      name: "Edited Monthly",
      interval: { unit: "MONTH", count: 1 },
      prices: { USD: 42 },
    },
  },
});
`,
    );
    const loaded = await loadCatalogInput();
    expect(loaded.plans["pro-monthly"].prices.USD).toBe(42);
    expect(loaded.plans["pro-monthly"].name).toBe("Edited Monthly");
  });

  it("falls back to compiled when the file is unevaluable as plain JS", async () => {
    writeFileSync(
      FILE,
      `import { defineCatalog } from "@/lib/catalog/schema";
export default defineCatalog({ products: {}, plans: {} }) satisfies unknown;
`,
    );
    const loaded = await loadCatalogInput();
    expect(loaded).toEqual(compiled);
  });
});
