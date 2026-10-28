/**
 * The dynamic catalog loader — apply/view must see the file ON DISK (a
 * dashboard Save under `next start`, or PAYPAL_EMULATOR_CATALOG_FILE in tests), fall
 * back to the compiled import when the file is missing or unevaluable, and say
 * so when it does: a silent fallback serves build-time data while the
 * developer reads their own edited file.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { loadCatalogInput } from "@/lib/catalog/load";
import compiled from "@/paypal.catalog";
import { at, key } from "../support/at";

const DIR = ".tmp-load-unit";
const FILE = `${DIR}/paypal.catalog.generated.ts`;

beforeAll(() => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  process.env.PAYPAL_EMULATOR_CATALOG_FILE = FILE;
});
afterAll(() => {
  delete process.env.PAYPAL_EMULATOR_CATALOG_FILE;
  rmSync(DIR, { recursive: true, force: true });
});
afterEach(() => vi.restoreAllMocks());

describe("loadCatalogInput", () => {
  it("falls back to the compiled catalog when the file is missing", async () => {
    const loaded = await loadCatalogInput();
    expect(loaded.catalog).toEqual(compiled);
    expect(loaded.source).toBe("compiled");
    // Nothing went wrong — there is simply no file yet.
    expect(loaded.error).toBeUndefined();
  });

  it("reads the file on disk, not the compiled copy", async () => {
    writeFileSync(
      FILE,
      `// generated for test
import { defineCatalog } from "@/lib/catalog/schema";

export default defineCatalog({
  products: {
    "acme-pro": { name: "Edited Pro" },
  },
  plans: {
    "pro-monthly": {
      product: "acme-pro",
      name: "Edited Monthly",
      interval: { unit: "MONTH", count: 1 },
      prices: { USD: 42 },
    },
  },
});
`,
    );
    const loaded = await loadCatalogInput();
    expect(loaded.source).toBe("disk");
    expect(key(loaded.catalog.plans, "pro-monthly").prices.USD).toBe(42);
    expect(key(loaded.catalog.plans, "pro-monthly").name).toBe(
      "Edited Monthly",
    );
  });

  it("strips a MULTI-LINE import instead of choking on it", async () => {
    // Prettier wraps a long import exactly like this, and a hand-written
    // catalog importing a shared constant will have one.
    writeFileSync(
      FILE,
      `import {
  defineCatalog,
  type CatalogInput,
} from "@/lib/catalog/schema";
import "server-only";

export default defineCatalog({
  products: { "acme-pro": { name: "Wrapped Pro" } },
  plans: {
    "pro-monthly": {
      product: "acme-pro",
      name: "Wrapped Monthly",
      interval: { unit: "MONTH", count: 1 },
      prices: { USD: 7 },
    },
  },
});
`,
    );
    const loaded = await loadCatalogInput();
    expect(loaded.source).toBe("disk");
    expect(key(loaded.catalog.products, "acme-pro").name).toBe("Wrapped Pro");
    expect(key(loaded.catalog.plans, "pro-monthly").prices.USD).toBe(7);
  });

  it("warns with the parse error and reports source: compiled", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writeFileSync(
      FILE,
      `import { defineCatalog } from "@/lib/catalog/schema";
export default defineCatalog({ products: {}, plans: {} }) satisfies unknown;
`,
    );
    const loaded = await loadCatalogInput();

    expect(loaded.catalog).toEqual(compiled);
    expect(loaded.source).toBe("compiled");
    expect(loaded.error).toBeTruthy();
    // The warning names the file and carries the parse error, so the failure
    // is visible in the server log and not only in the dashboard.
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(at(warn.mock.calls, 0)[0]);
    expect(message).toContain(FILE);
    expect(message).toContain(loaded.error!);
  });

  it("warns once per distinct failure, not once per read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Same broken file as the previous test: already warned, so a re-read
    // (the dashboard renders on every request) must stay quiet.
    await loadCatalogInput();
    expect(warn).not.toHaveBeenCalled();

    // A DIFFERENT failure is news again.
    writeFileSync(FILE, `export default defineCatalog(<<<syntax error>>>);\n`);
    const loaded = await loadCatalogInput();
    expect(loaded.source).toBe("compiled");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("reports a file that evaluates to something that isn't a catalog", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writeFileSync(FILE, `export default 42;\n`);
    const loaded = await loadCatalogInput();
    expect(loaded.catalog).toEqual(compiled);
    expect(loaded.source).toBe("compiled");
    expect(loaded.error).toMatch(/export default defineCatalog/);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
