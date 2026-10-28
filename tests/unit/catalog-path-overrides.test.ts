/**
 * PAYPAL_EMULATOR_CATALOG_FILE and PAYPAL_EMULATOR_CATALOG_LOCKFILE as PATHS: what each value a
 * developer can plausibly type resolves to, and what a refused one costs
 * (#255).
 *
 * Both variables used to be `join`ed onto the working directory, which made
 * two mistakes silent. An absolute override became `<cwd>/tmp/...` — a
 * directory created inside the working tree by a developer who believed they
 * had redirected the write out of it. A blank-but-not-empty one became a
 * FILENAME: `PAYPAL_EMULATOR_CATALOG_LOCKFILE="   "` wrote a file named three spaces
 * into the repo root and answered 200.
 *
 * The empty string was worse than either, and it is the reason the refusal
 * lives at path resolution rather than at the write: it resolved to the
 * directory itself, `readLockfile` caught the EISDIR from its read and
 * returned an empty lockfile, and the apply therefore created a product and a
 * plan at PayPal before the first `writeLockfile` threw. Plans cannot be
 * deleted in PayPal, so each retry left one more orphan and the lockfile
 * recorded none of them. Hence the last describe: the count at the far end
 * after a refused apply is zero, and a second attempt does not move it.
 *
 * The control matters as much as the refusals. A guard that refuses
 * everything reads exactly like one that refuses the right things, so every
 * refusal here is paired with the value it must still accept.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { productIdForKey } from "@/lib/catalog/ids";
import { tempDataDir } from "../support/temp-data-dir";

// The apply below asks which profile is active to pick the lockfile slot, and
// that read goes through state.json in the data dir. `credentials: false` is
// also what makes the slot the unattributed `sandbox` one, so the developer's
// own `.paypal-emulator` cannot decide whether this file passes (#285).
tempDataDir("catalog-path-overrides", {
  environment: "sandbox",
  credentials: false,
});

/** Where a valid override points: outside the repo, wiped per test. */
let scratch: string;

const SAMPLE = {
  products: { "acme-pro": { name: "Acme Pro" } },
  plans: {
    "pro-monthly": {
      product: "acme-pro",
      name: "Pro Monthly",
      interval: { unit: "MONTH" as const, count: 1 },
      prices: { USD: 20 },
    },
  },
};

/**
 * Stateful stand-in for the PayPal account, shared with the mock below. What
 * the last describe counts: a refused apply must leave both arrays empty,
 * because a plan created at PayPal cannot be deleted again.
 */
const h = vi.hoisted(() => ({
  products: [] as Array<{ id: string; name: string }>,
  plans: [] as Array<{
    id: string;
    name: string;
    description: string;
    status: string;
    price: number;
    currency: string;
    interval: string;
    intervalCount: number;
    productId: string;
  }>,
  seq: { n: 0 },
  /** Every token exchange, so "before the first outbound call" is measurable. */
  tokens: { n: 0 },
}));

vi.mock("@/lib/env", () => ({
  getMode: async () => "sandbox",
  isOffline: async () => false,
}));

vi.mock("@/lib/paypal-api", () => ({
  getPayPalToken: async () => {
    h.tokens.n++;
    return "TOKEN";
  },
  fetchPayPalProducts: async () => h.products.map((p) => ({ ...p })),
  // The live read answers a LivePlan: the price as an amount with its
  // currency, the way toLivePlan parses PayPal's fixed_price.
  fetchCatalogPlans: async () =>
    h.plans.map(({ price, currency, ...p }) => ({
      ...p,
      price: { amount: price, currency },
    })),
  fetchCatalogPlanById: async (_t: string, id: string) => {
    const plan = h.plans.find((p) => p.id === id);
    if (!plan) return null;
    const { price, currency, ...rest } = plan;
    return { ...rest, price: { amount: price, currency } };
  },
  createPayPalProduct: async (
    _t: string,
    input: { id: string; name: string },
  ) => {
    h.products.push({ id: input.id, name: input.name });
    return { id: input.id };
  },
  createPayPalPlan: async (
    _t: string,
    input: {
      name: string;
      description: string;
      productId: string;
      price: number;
      currency: string;
      interval: string;
      intervalCount: number;
    },
  ) => {
    const id = `P-SBX-${++h.seq.n}`;
    h.plans.push({ ...input, id, status: "ACTIVE" });
    return { id };
  },
  updatePayPalPlanPricing: async () => {},
  updatePayPalPlanDetails: async () => {},
  activatePayPalPlan: async () => {},
}));

const LOCKFILE_VAR = "PAYPAL_EMULATOR_CATALOG_LOCKFILE";
const CATALOG_VAR = "PAYPAL_EMULATOR_CATALOG_FILE";

/** Whatever the file-level setup left in place, restored after every test. */
const saved = {
  lockfile: process.env[LOCKFILE_VAR],
  catalog: process.env[CATALOG_VAR],
};

function setOverrides(value: string | undefined): void {
  for (const variable of [LOCKFILE_VAR, CATALOG_VAR]) {
    if (value === undefined) delete process.env[variable];
    else process.env[variable] = value;
  }
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "paypal-emulator-catalog-paths-"));
  h.products.length = 0;
  h.plans.length = 0;
  h.seq.n = 0;
  h.tokens.n = 0;
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
  if (saved.lockfile === undefined) delete process.env[LOCKFILE_VAR];
  else process.env[LOCKFILE_VAR] = saved.lockfile;
  if (saved.catalog === undefined) delete process.env[CATALOG_VAR];
  else process.env[CATALOG_VAR] = saved.catalog;

  // A write that escaped its override lands in the working directory, so the
  // symptom is an entry there whose whole name is whitespace. Asserted per
  // test and then REMOVED, and the order matters twice over: per test so the
  // failure names the caller that leaked, and removed so no later test
  // measures something this one left behind. Measured on the pre-fix code,
  // where the leak inverted a result: the save test wrote its catalog to
  // `<cwd>/   `, and the apply below then read that file, failed to parse it
  // as JSON and answered the 500 this file demands for an entirely different
  // reason. Restoring the order-independence is what makes the refusal claim
  // hold on its own.
  const leaked = readdirSync(process.cwd()).filter(
    (name) => name.trim() === "",
  );
  // `recursive` as well as `force`: a leak can be a DIRECTORY, because every
  // writer here runs `mkdir(dirname(path))` first, and an EISDIR thrown from
  // this line would replace the assertion below with a Node error and leave
  // the entry for the next test.
  for (const name of leaked)
    rmSync(join(process.cwd(), name), { recursive: true, force: true });
  expect(leaked).toEqual([]);
});

/**
 * Imported per call rather than statically: `tempDataDir` above has to have
 * redirected `.paypal-emulator` before lib/state-store first reads it, and the mocks
 * registered before lib/catalog/apply resolves its PayPal client. Both paths
 * are resolved per use since #285, so this is belt and braces, and it is the
 * shape every other catalog unit file uses.
 */
async function paths() {
  const { lockfilePath } = await import("@/lib/catalog/lockfile");
  const { catalogFilePath } = await import("@/lib/catalog/save");
  return { lockfilePath, catalogFilePath };
}

describe("a path override PayPal Emulator accepts", () => {
  it("resolves a relative value against the working directory", async () => {
    setOverrides(join(".tmp-path-overrides", "file.json"));
    const { lockfilePath, catalogFilePath } = await paths();
    const expected = resolve(process.cwd(), ".tmp-path-overrides", "file.json");
    expect(lockfilePath()).toBe(expected);
    expect(catalogFilePath()).toBe(expected);
  });

  it("honours an absolute value as given, never rebased under the cwd", async () => {
    // The measured bug: `join("<cwd>", "/tmp/l238-probe.lock.json")` is
    // `<cwd>/tmp/l238-probe.lock.json`, so the value was neither rejected nor
    // obviously wrong in a log line, and the developer got a `tmp/` directory
    // in their working tree instead of the redirect they asked for.
    const absolute = join(scratch, "elsewhere", "file.json");
    setOverrides(absolute);
    const { lockfilePath, catalogFilePath } = await paths();
    expect(lockfilePath()).toBe(absolute);
    expect(catalogFilePath()).toBe(absolute);
    expect(lockfilePath().startsWith(process.cwd() + sep)).toBe(false);
  });

  it("falls back to the committed file when the variable is absent", async () => {
    setOverrides(undefined);
    const { lockfilePath, catalogFilePath } = await paths();
    expect(lockfilePath()).toBe(
      resolve(process.cwd(), "paypal.catalog.lock.json"),
    );
    expect(catalogFilePath()).toBe(resolve(process.cwd(), "paypal.catalog.ts"));
  });
});

describe("a blank path override", () => {
  // The two values a stray `.env` line produces. Both used to be accepted:
  // one as a filename made of spaces, the other as the directory itself.
  for (const [label, value] of [
    ["whitespace", "   "],
    ["empty", ""],
  ] as const) {
    it(`is refused by both variables when it is ${label}`, async () => {
      setOverrides(value);
      const { lockfilePath, catalogFilePath } = await paths();
      expect(() => lockfilePath()).toThrow(LOCKFILE_VAR);
      expect(() => catalogFilePath()).toThrow(CATALOG_VAR);
    });
  }

  it("reaches the caller of readLockfile instead of reading as empty", async () => {
    // The regression that cost a plan: `lockfilePath()` was called INSIDE the
    // try block whose handler turns a missing file into an empty lockfile, so
    // the refusal was indistinguishable from "never applied yet" and apply
    // carried on to PayPal.
    setOverrides("   ");
    const { readLockfile } = await import("@/lib/catalog/lockfile");
    await expect(readLockfile()).rejects.toThrow(LOCKFILE_VAR);
  });

  it("stops writeLockfile before it creates anything", async () => {
    setOverrides("   ");
    const { writeLockfile, emptyLockfile } =
      await import("@/lib/catalog/lockfile");
    await expect(writeLockfile(emptyLockfile())).rejects.toThrow(LOCKFILE_VAR);
  });

  it("stops saveCatalog before it writes the catalog file", async () => {
    setOverrides("   ");
    const { saveCatalog } = await import("@/lib/catalog/save");
    await expect(saveCatalog(SAMPLE)).rejects.toThrow(CATALOG_VAR);
  });

  it("reaches the caller of loadCatalogInput instead of serving the compiled catalog", async () => {
    // Same shape as the lockfile read: the handler there exists for a path
    // nobody has saved to yet, and a silent fallback would answer the
    // dashboard and apply with build-time data under a variable the developer
    // thinks they set.
    setOverrides("   ");
    const { loadCatalogInput } = await import("@/lib/catalog/load");
    await expect(loadCatalogInput()).rejects.toThrow(CATALOG_VAR);
  });
});

describe("the catalog control route with a blank path override", () => {
  /** Loopback Host, no Origin: the CLI's own shape, which passes the gate. */
  function controlRequest(action: "plan" | "apply"): Request {
    return new Request(`http://127.0.0.1:2999/api/catalog/${action}`, {
      method: "POST",
      headers: { host: "127.0.0.1:2999", "content-type": "application/json" },
      body: JSON.stringify({ env: "sandbox" }),
    });
  }

  async function post(
    action: "plan" | "apply",
  ): Promise<{ status: number; name: string }> {
    const { POST } = await import("@/app/api/catalog/[action]/route");
    const res = await POST(controlRequest(action), {
      params: Promise.resolve({ action }),
    });
    const body = (await res.json()) as { name?: string };
    return { status: res.status, name: String(body.name) };
  }

  it("answers 500 CATALOG_ERROR and leaves zero products and zero plans at PayPal", async () => {
    process.env[LOCKFILE_VAR] = "   ";
    process.env[CATALOG_VAR] = join(scratch, "paypal.catalog.generated.ts");

    // Asserted as a count, not as "nothing new": the original measurement
    // looked at the filesystem, concluded "nothing written", and the fake was
    // holding a product and a plan the whole time.
    const first = await post("apply");
    expect(first).toEqual({ status: 500, name: "CATALOG_ERROR" });
    expect(h.products).toEqual([]);
    expect(h.plans).toEqual([]);
    // No token either: the refusal happens before the first outbound call,
    // which is the part a write-time check could not give.
    expect(h.tokens.n).toBe(0);

    // A retry is the plausible next move, and it used to cost one more
    // permanent plan each time, because the lockfile never recorded the last.
    const second = await post("apply");
    expect(second).toEqual({ status: 500, name: "CATALOG_ERROR" });
    expect(h.products).toEqual([]);
    expect(h.plans).toEqual([]);
    expect(h.tokens.n).toBe(0);
  });

  it("does the same for a blank catalog file, before the token exchange", async () => {
    // The mirror row, and the token count is the whole of it: this half is
    // resolved by `loadDesired`, which used to run AFTER `getPayPalToken`, so
    // the refusal cost one client-credentials POST before it was reported —
    // and with no stored profile the developer read a credentials error
    // instead of the variable's name.
    process.env[CATALOG_VAR] = "   ";
    process.env[LOCKFILE_VAR] = join(scratch, "paypal.catalog.lock.json");

    const first = await post("apply");
    expect(first).toEqual({ status: 500, name: "CATALOG_ERROR" });
    expect(h.products).toEqual([]);
    expect(h.plans).toEqual([]);
    expect(h.tokens.n).toBe(0);

    const second = await post("apply");
    expect(second).toEqual({ status: 500, name: "CATALOG_ERROR" });
    expect(h.products).toEqual([]);
    expect(h.plans).toEqual([]);
    expect(h.tokens.n).toBe(0);
    // And no lockfile at the valid path either: nothing ran.
    expect(existsSync(join(scratch, "paypal.catalog.lock.json"))).toBe(false);
  });

  // The dry run is its own function with its own ordering, and the apply rows
  // above cannot see it: seeding the old order into `planCatalog` alone left
  // all of them green. `plan` is also the verb a developer reaches for first,
  // so a token spent here is the one they meet before they meet apply.
  for (const [label, variable] of [
    ["lockfile", LOCKFILE_VAR],
    ["catalog file", CATALOG_VAR],
  ] as const) {
    it(`refuses a plan too, before the token exchange, for a blank ${label}`, async () => {
      const other = variable === LOCKFILE_VAR ? CATALOG_VAR : LOCKFILE_VAR;
      process.env[variable] = "   ";
      process.env[other] = join(scratch, "valid-for-the-other-half");

      expect(await post("plan")).toEqual({
        status: 500,
        name: "CATALOG_ERROR",
      });
      expect(h.tokens.n).toBe(0);
      expect(h.products).toEqual([]);
      expect(h.plans).toEqual([]);
    });
  }

  it("still applies with a valid override, creating exactly the catalog it names", async () => {
    // The control. Without it, "zero products and zero plans" is equally true
    // of an apply path that refuses every value it is given. The expected set
    // is exact, and it is this file's own SAMPLE rather than the committed
    // paypal.catalog.ts, so the assertion does not move when the repo's
    // catalog does — and writing it through `saveCatalog` exercises the
    // catalog override in the accepting direction as well.
    const lockfile = join(scratch, "nested", "paypal.catalog.lock.json");
    process.env[LOCKFILE_VAR] = lockfile;
    process.env[CATALOG_VAR] = join(scratch, "paypal.catalog.generated.ts");
    const { saveCatalog } = await import("@/lib/catalog/save");
    await saveCatalog(SAMPLE);

    const res = await post("apply");
    expect(res.status).toBe(200);
    expect(h.products.map((p) => p.id)).toEqual([productIdForKey("acme-pro")]);
    expect(
      h.plans.map((p) => ({
        id: p.id,
        productId: p.productId,
        currency: p.currency,
        price: p.price,
      })),
    ).toEqual([
      {
        id: "P-SBX-1",
        productId: productIdForKey("acme-pro"),
        currency: "USD",
        price: 20,
      },
    ]);
    expect(h.tokens.n).toBeGreaterThan(0);

    // At the absolute path it was pointed at, holding the id PayPal assigned
    // under the unattributed slot this file's zero-profile data dir produces.
    expect(JSON.parse(readFileSync(lockfile, "utf8"))).toEqual({
      version: 1,
      plans: { "pro-monthly@USD": { sandbox: "P-SBX-1" } },
    });
    // And NOT at the rebased twin `join(cwd, "/var/folders/...")`, which is
    // what the pre-fix code wrote: a `var/` tree inside the working copy,
    // reproduced on the base while this file was being written.
    expect(existsSync(join(process.cwd(), lockfile))).toBe(false);
  });
});
