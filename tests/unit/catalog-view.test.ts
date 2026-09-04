/**
 * The Catalog page's data loader (#183): lib/catalog/view.ts turns "what does
 * this environment look like?" into one of seven statuses.
 *
 * Three of the seven had no coverage at all, and each is the branch that keeps
 * the page from crashing rather than the one that renders it:
 *   • `invalid` — paypal.catalog.ts is unusable, so there is no normalized
 *     catalog to diff. Reaching it in e2e needs a deliberately broken file.
 *   • `unsupported-env` — live mode, where apply is not enabled. No catalog
 *     spec runs against `live-refused`.
 *   • `error` — sandbox state could not be read (network, credentials).
 *     Errors in the catalog surface as DATA, not as a thrown render.
 *
 * The three module boundaries the view reads through are replaced: the file
 * loader, `normalizeCatalog`, and `planCatalog`. Everything else — the code
 * generator, the diff projection, the error classification — is the real
 * thing, because how a status is *decided* is what is being asserted.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogDiff, Change, LiveState } from "@/lib/catalog/diff";
import type { CatalogInput } from "@/lib/catalog/schema";
import type { StudioMode } from "@/lib/env";
import type * as EnvModule from "@/lib/env";
import type * as SchemaModule from "@/lib/catalog/schema";
import { CatalogEnvError, CatalogError } from "@/lib/catalog/errors";
import { catalogToCode } from "@/lib/catalog/codegen";
import { loadCatalogView } from "@/lib/catalog/view";
import { tempDataDir } from "../support/temp-data-dir";

tempDataDir("catalog-view", { environment: "offline", credentials: false });

const h = vi.hoisted(() => ({
  mode: "offline" as StudioMode,
  loaded: null as {
    catalog: CatalogInput;
    source: "disk" | "compiled";
    error?: string;
  } | null,
  normalizeError: null as unknown,
  plan: null as { mode: StudioMode; diff: CatalogDiff; live: LiveState } | null,
  planError: null as unknown,
  planCalls: { n: 0 },
}));

vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof EnvModule>()),
  getMode: async () => h.mode,
}));

vi.mock("@/lib/catalog/load", () => ({
  loadCatalogInput: async () => h.loaded,
}));

vi.mock("@/lib/catalog/schema", async (importOriginal) => {
  const actual = await importOriginal<typeof SchemaModule>();
  return {
    ...actual,
    normalizeCatalog: (input: CatalogInput) => {
      if (h.normalizeError) throw h.normalizeError;
      return actual.normalizeCatalog(input);
    },
  };
});

vi.mock("@/lib/catalog/apply", () => ({
  planCatalog: async () => {
    h.planCalls.n++;
    if (h.planError) throw h.planError;
    return h.plan;
  },
}));

/** A catalog that normalizes cleanly — one product, one plan, one currency. */
const CATALOG: CatalogInput = {
  products: { "studio-pro": { name: "Studio Pro" } },
  plans: {
    "pro-monthly": {
      product: "studio-pro",
      name: "Pro Monthly",
      interval: { unit: "MONTH" },
      prices: { USD: 20 },
    },
  },
};

const EMPTY_LIVE: LiveState = { products: [], plans: [] };

/** A change of `kind`, with only the fields the view's decision reads. */
function change(kind: Change["kind"]): Change {
  return {
    kind,
    resource: "plan",
    key: "pro-monthly@USD",
    id: "P-1",
    summary: kind,
  };
}

/** A diff with explicit counts — the view reads `blocked`, the counts, and the kinds. */
function diffOf(overrides: Partial<CatalogDiff> = {}): CatalogDiff {
  return {
    changes: [],
    orphaned: [],
    blocked: false,
    summary: { create: 0, update: 0, blocked: 0, noop: 0, orphaned: 0 },
    ...overrides,
  };
}

beforeEach(() => {
  h.mode = "offline";
  h.loaded = { catalog: CATALOG, source: "disk" };
  h.normalizeError = null;
  h.planError = null;
  h.planCalls.n = 0;
  h.plan = {
    mode: "offline",
    diff: diffOf({
      changes: [change("noop")],
      summary: { create: 0, update: 0, blocked: 0, noop: 1, orphaned: 0 },
    }),
    live: EMPTY_LIVE,
  };
});

describe("the view every status carries", () => {
  it("renders the committed catalog as code alongside it", async () => {
    const view = await loadCatalogView();

    expect(view.mode).toBe("offline");
    expect(view.catalog).toBe(CATALOG);
    // The page shows the code for the catalog it is showing — not a
    // separately loaded copy that could disagree with it.
    expect(view.code).toBe(catalogToCode(CATALOG));
    expect(view.source).toBe("disk");
  });

  it("omits sourceError when the file on disk was usable", async () => {
    const view = await loadCatalogView();
    expect("sourceError" in view).toBe(false);
  });

  it("reports why the file on disk was rejected", async () => {
    // `source: "compiled"` means the page is describing the BUILD-TIME copy,
    // so the reason has to travel with it — a silent fallback is the stale
    // -data failure the loader exists to prevent.
    h.loaded = {
      catalog: CATALOG,
      source: "compiled",
      error: "Unexpected token in paypal.catalog.ts",
    };

    const view = await loadCatalogView();

    expect(view.source).toBe("compiled");
    expect(view.sourceError).toBe("Unexpected token in paypal.catalog.ts");
  });
});

describe("a catalog that cannot be normalized", () => {
  it("is invalid, with the author-facing message as data", async () => {
    h.normalizeError = new CatalogError(
      'Plan "pro-monthly" needs a non-empty name.',
    );

    const view = await loadCatalogView();

    expect(view.status).toBe("invalid");
    expect(view.error).toBe('Plan "pro-monthly" needs a non-empty name.');
    // Nothing downstream can be trusted: there is no normalized catalog, so
    // there is no diff either.
    expect(view.normalized).toBeUndefined();
    expect(view.diff).toBeUndefined();
    expect(view.live).toBeUndefined();
  });

  it("still renders the code, so the mistake is visible on the page", async () => {
    h.normalizeError = new CatalogError("bad currency");
    const view = await loadCatalogView();
    expect(view.code).toBe(catalogToCode(CATALOG));
    expect(view.catalog).toBe(CATALOG);
  });

  it("does not try to read the environment", async () => {
    h.normalizeError = new CatalogError("bad currency");
    await loadCatalogView();
    expect(h.planCalls.n).toBe(0);
  });

  it("reports a non-catalog failure verbatim too", async () => {
    // catalogErrorMessage classifies anything thrown; the message is what the
    // page shows, whatever the class.
    h.normalizeError = new TypeError("input.products is not iterable");
    const view = await loadCatalogView();
    expect(view.status).toBe("invalid");
    expect(view.error).toBe("input.products is not iterable");
  });
});

describe("live mode", () => {
  it("browses the catalog instead of diffing it", async () => {
    h.mode = "live";

    const view = await loadCatalogView();

    expect(view.status).toBe("unsupported-env");
    expect(view.mode).toBe("live");
    // The catalog and its normalization are still shown — only apply is off.
    expect(view.normalized?.plans).toHaveLength(1);
    expect(view.diff).toBeUndefined();
    expect(view.live).toBeUndefined();
  });

  it("never reaches for the environment's state", async () => {
    // planCatalog would refuse live anyway; not calling it means the page
    // never spends a PayPal round trip to be told so.
    h.mode = "live";
    await loadCatalogView();
    expect(h.planCalls.n).toBe(0);
  });
});

describe("an environment that cannot be read", () => {
  it("surfaces the failure as data rather than crashing the page", async () => {
    h.planError = new Error("PayPal returned 500");

    const view = await loadCatalogView();

    expect(view.status).toBe("error");
    expect(view.error).toBe("PayPal returned 500");
    // The catalog itself was fine, so the browse view still has its data.
    expect(view.normalized?.products).toHaveLength(1);
    expect(view.diff).toBeUndefined();
  });

  it("reports a refused environment with the refusal's own wording", async () => {
    h.planError = new CatalogEnvError("live");
    const view = await loadCatalogView();
    expect(view.status).toBe("error");
    expect(view.error).toContain("live apply is not enabled");
  });

  it("reports a thrown non-error as its string form", async () => {
    h.planError = "socket hang up";
    const view = await loadCatalogView();
    expect(view.status).toBe("error");
    expect(view.error).toBe("socket hang up");
  });
});

describe("the diffed statuses", () => {
  it("is in-sync when applying would do nothing", async () => {
    const view = await loadCatalogView();

    expect(view.status).toBe("in-sync");
    expect(view.diff).toBe(h.plan?.diff);
    expect(view.live).toBe(EMPTY_LIVE);
    expect(view.error).toBeUndefined();
  });

  it("stays in-sync when the only finding is an orphaned plan", async () => {
    // Orphans are surfaced for awareness, not applied — they are not drift.
    h.plan = {
      mode: "offline",
      diff: diffOf({
        changes: [change("noop")],
        orphaned: [
          {
            id: "P-OLD",
            name: "Pro Monthly",
            status: "ACTIVE",
            price: 20,
            currency: "CHF",
            interval: "MONTH",
            intervalCount: 1,
          },
        ],
        summary: { create: 0, update: 0, blocked: 0, noop: 1, orphaned: 1 },
      }),
      live: EMPTY_LIVE,
    };

    const view = await loadCatalogView();

    expect(view.status).toBe("in-sync");
    expect(view.diff?.orphaned).toHaveLength(1);
  });

  it("is never-applied when every change is a create", async () => {
    // Nothing of ours exists in this environment yet, which reads differently
    // to "someone changed the catalog" — the page offers a first apply.
    h.plan = {
      mode: "offline",
      diff: diffOf({
        changes: [change("product-create"), change("plan-create")],
        summary: { create: 2, update: 0, blocked: 0, noop: 0, orphaned: 0 },
      }),
      live: EMPTY_LIVE,
    };

    await expect(loadCatalogView()).resolves.toMatchObject({
      status: "never-applied",
    });
  });

  it.each<[string, Change["kind"][]]>([
    // Anything of ours already exists, so this is a change to a live catalog
    // rather than a first apply.
    ["an in-place price update", ["plan-price-update"]],
    ["a metadata update", ["plan-update"]],
    ["a reactivation", ["plan-activate"]],
    ["a create alongside a no-op", ["noop", "plan-create"]],
    ["a create alongside an update", ["plan-price-update", "plan-create"]],
  ])("is drift when the diff carries %s", async (_label, kinds) => {
    h.plan = {
      mode: "offline",
      diff: diffOf({
        changes: kinds.map(change),
        summary: {
          create: kinds.filter((k) => k.endsWith("-create")).length,
          update: kinds.filter(
            (k) => k.endsWith("-update") || k === "plan-activate",
          ).length,
          blocked: 0,
          noop: kinds.filter((k) => k === "noop").length,
          orphaned: 0,
        },
      }),
      live: EMPTY_LIVE,
    };

    await expect(loadCatalogView()).resolves.toMatchObject({ status: "drift" });
  });

  it("is blocked whenever an immutable change refuses the apply", async () => {
    // Blocked outranks drift: there is pending work, but it cannot be applied,
    // and offering Apply would be a lie.
    h.plan = {
      mode: "offline",
      diff: diffOf({
        changes: [change("plan-immutable-block"), change("plan-create")],
        blocked: true,
        summary: { create: 1, update: 0, blocked: 1, noop: 0, orphaned: 0 },
      }),
      live: EMPTY_LIVE,
    };

    await expect(loadCatalogView()).resolves.toMatchObject({
      status: "blocked",
    });
  });

  it("is blocked even when nothing else would change", async () => {
    h.plan = {
      mode: "offline",
      diff: diffOf({
        changes: [change("plan-immutable-block")],
        blocked: true,
        summary: { create: 0, update: 0, blocked: 1, noop: 0, orphaned: 0 },
      }),
      live: EMPTY_LIVE,
    };

    await expect(loadCatalogView()).resolves.toMatchObject({
      status: "blocked",
    });
  });
});
