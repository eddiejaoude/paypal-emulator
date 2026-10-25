/**
 * Codegen, syntax tokenizer, and save-to-file. Pure functions plus the file
 * write (pointed at a throwaway path via PAYPAL_EMULATOR_CATALOG_FILE, never the real
 * paypal.catalog.ts).
 */
import { describe, it, expect, afterAll } from "vitest";
import { readFileSync, rmSync } from "node:fs";
import { defineCatalog } from "@/lib/catalog/schema";
import { catalogToCode } from "@/lib/catalog/codegen";
import { tokenizeTs } from "@/lib/highlight";
import { diffLines } from "@/lib/catalog/diff-lines";

const SAMPLE = defineCatalog({
  products: {
    "acme-pro": { name: "Acme Pro", type: "SERVICE", category: "SOFTWARE" },
  },
  plans: {
    "pro-monthly": {
      product: "acme-pro",
      name: "Pro monthly",
      interval: { unit: "MONTH", count: 1 },
      prices: { USD: 20, EUR: 19 },
      trial: { days: 14, price: 0 },
    },
  },
});

describe("catalogToCode", () => {
  it("renders defineCatalog with keys, prices, and trial", () => {
    const code = catalogToCode(SAMPLE);
    expect(code).toContain("defineCatalog({");
    expect(code).toContain('"pro-monthly": {');
    expect(code).toContain('product: "acme-pro"');
    expect(code).toContain("prices: { USD: 20, EUR: 19 }");
    expect(code).toContain("trial: { days: 14, price: 0 }");
    expect(code).toContain('interval: { unit: "MONTH", count: 1 }');
  });

  it("escapes quotes in names and keeps non-ASCII characters verbatim", () => {
    const code = catalogToCode(
      defineCatalog({
        ...SAMPLE,
        plans: {
          "pro-monthly": {
            ...SAMPLE.plans["pro-monthly"],
            name: 'Pro "Plus" café',
          },
        },
      }),
    );
    expect(code).toContain('name: "Pro \\"Plus\\" café"');
  });
});

describe("tokenizeTs", () => {
  it("classifies strings, numbers, keywords, and calls", () => {
    const toks = tokenizeTs(`import x from "y";\nconst n = 20; foo();`);
    const has = (type: string, text: string) =>
      toks.some((t) => t.type === type && t.text === text);
    expect(has("keyword", "import")).toBe(true);
    expect(has("string", '"y"')).toBe(true);
    expect(has("number", "20")).toBe(true);
    expect(has("fn", "foo")).toBe(true);
  });

  it("preserves every character (reassembles to the source)", () => {
    const src = catalogToCode(SAMPLE);
    expect(
      tokenizeTs(src)
        .map((t) => t.text)
        .join(""),
    ).toBe(src);
  });
});

describe("diffLines", () => {
  it("marks every line as context when identical", () => {
    const src = "a\nb\nc";
    expect(diffLines(src, src).every((l) => l.type === "context")).toBe(true);
  });

  it("shows a changed line as a del + an add", () => {
    const before = "a\nb\nc";
    const after = "a\nB\nc";
    const lines = diffLines(before, after);
    expect(lines.find((l) => l.type === "del")?.text).toBe("b");
    expect(lines.find((l) => l.type === "add")?.text).toBe("B");
    // The unchanged lines survive as context.
    expect(
      lines.filter((l) => l.type === "context").map((l) => l.text),
    ).toEqual(["a", "c"]);
  });

  it("reflects a price edit in the generated catalog code", () => {
    const before = catalogToCode(SAMPLE);
    const after = before.replace("USD: 20", "USD: 23");
    const lines = diffLines(before, after);
    expect(
      lines.some((l) => l.type === "del" && l.text.includes("USD: 20")),
    ).toBe(true);
    expect(
      lines.some((l) => l.type === "add" && l.text.includes("USD: 23")),
    ).toBe(true);
  });
});

describe("saveCatalog", () => {
  const dir = ".tmp-catalog-unit";
  process.env.PAYPAL_EMULATOR_CATALOG_FILE = `${dir}/paypal.catalog.ts`;
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("writes a valid catalog to the configured path", async () => {
    const { saveCatalog, catalogFilePath } = await import("@/lib/catalog/save");
    await saveCatalog(SAMPLE);
    const written = readFileSync(catalogFilePath(), "utf8");
    expect(written).toContain("defineCatalog({");
    expect(written).toContain("USD: 20");
  });

  it("rejects an invalid catalog without writing", async () => {
    const { saveCatalog } = await import("@/lib/catalog/save");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(saveCatalog({} as any)).rejects.toThrow(/products and plans/);
  });
});
