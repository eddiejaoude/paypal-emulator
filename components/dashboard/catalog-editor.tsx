"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CopyButton } from "@/components/ui/copy-button";
import { CodeBlock } from "@/components/ui/code-block";
import { catalogToCode } from "@/lib/catalog/codegen";
import { productIdForKey, PRODUCT_TYPES } from "@/lib/catalog/ids";
import { CatalogError } from "@/lib/catalog/errors";
import { saveCatalogAction } from "@/app/actions/catalog";
import type {
  CatalogInput,
  PlanInput,
  ProductInput,
} from "@/lib/catalog/schema";
import type { BillingInterval } from "@/types";

const CURRENCIES = ["USD", "EUR", "GBP", "CAD", "AUD", "JPY"];
const UNITS: BillingInterval[] = ["MONTH", "YEAR", "WEEK", "DAY"];

// w-full + min-w-0: an <input> carries an intrinsic ~20-character width, so
// two of them side by side (Type/Category, the billing row) held this form at
// 410px and pushed it off a 390px screen.
const INPUT =
  "w-full min-w-0 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-sm text-zinc-200 focus:border-blue-500 focus:outline-none";

const REMOVE_BTN =
  "rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-400 hover:border-red-800 hover:text-red-400 disabled:opacity-30 disabled:hover:border-zinc-700 disabled:hover:text-zinc-500";

interface Props {
  catalog: CatalogInput;
}

/**
 * Form ⇄ code editor. Edits a working copy of the catalog — products and plans
 * can be edited, added, and removed — and live-renders the paypal.catalog.ts
 * source. Save writes that source to the catalog file (the file stays the
 * source of truth; Save is just an editor for it), or Copy the code and paste
 * it yourself. Apply reads the file.
 */
export function CatalogEditor({ catalog }: Props) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [state, setState] = useState<CatalogInput>(
    () => JSON.parse(JSON.stringify(catalog)) as CatalogInput,
  );
  const baseCode = useMemo(() => catalogToCode(catalog), [catalog]);
  const code = useMemo(() => catalogToCode(state), [state]);
  const dirty = baseCode !== code;

  function touch() {
    setSaveMsg(null);
    setSaveErr(null);
  }

  function setPlan(k: string, next: PlanInput) {
    touch();
    setState((s) => ({ ...s, plans: { ...s.plans, [k]: next } }));
  }

  function removePlan(k: string) {
    touch();
    setState((s) => {
      const plans = { ...s.plans };
      delete plans[k];
      return { ...s, plans };
    });
  }

  function addPlan(key: string, productKey: string) {
    touch();
    setState((s) => ({
      ...s,
      plans: {
        ...s.plans,
        [key]: {
          product: productKey,
          name: key,
          interval: { unit: "MONTH", count: 1 },
          prices: { USD: 10 },
        },
      },
    }));
  }

  function setProduct(k: string, next: ProductInput) {
    touch();
    setState((s) => ({ ...s, products: { ...s.products, [k]: next } }));
  }

  function removeProduct(k: string) {
    touch();
    setState((s) => {
      const products = { ...s.products };
      delete products[k];
      return { ...s, products };
    });
  }

  function addProduct(key: string) {
    touch();
    setState((s) => ({
      ...s,
      products: {
        ...s.products,
        [key]: { name: key, type: "SERVICE", category: "SOFTWARE" },
      },
    }));
  }

  function save() {
    setSaveMsg(null);
    setSaveErr(null);
    startTransition(async () => {
      const res = await saveCatalogAction(state);
      if (!res.success) {
        setSaveErr(res.error ?? "Save failed");
      } else {
        setSaveMsg(
          "Saved to paypal.catalog.ts — Apply to push it to the emulator.",
        );
        router.refresh();
      }
    });
  }

  const productKeys = Object.keys(state.products);
  const plansByProduct = new Map<string, number>();
  for (const plan of Object.values(state.plans)) {
    plansByProduct.set(
      plan.product,
      (plansByProduct.get(plan.product) ?? 0) + 1,
    );
  }

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {/* ── Form ─────────────────────────────────────────── */}
      <div className="flex min-w-0 flex-col gap-4">
        <p className="text-xs text-zinc-400">
          Edit, add, or remove products and plans, then{" "}
          <span className="text-zinc-300">Save</span> to write{" "}
          <span className="font-mono text-zinc-400">paypal.catalog.ts</span> (or{" "}
          <span className="text-zinc-300">Copy</span> the code to paste
          yourself). Then Apply to push it to the emulator.
        </p>

        {/* Products */}
        <p className="text-[11px] font-semibold uppercase tracking-widest text-zinc-400">
          Products
        </p>
        {Object.entries(state.products).map(([productKey, product]) => {
          const refs = plansByProduct.get(productKey) ?? 0;
          return (
            <div
              key={productKey}
              className="rounded-lg border border-zinc-800 bg-zinc-900 p-4"
            >
              <div className="mb-3 flex items-center justify-between">
                <span className="font-mono text-xs font-medium text-zinc-300">
                  {productKey}
                </span>
                <button
                  type="button"
                  aria-label={`Remove product ${productKey}`}
                  disabled={refs > 0}
                  title={
                    refs > 0
                      ? `${refs} plan${refs === 1 ? "" : "s"} reference this product — remove or repoint them first`
                      : "Remove this product"
                  }
                  onClick={() => removeProduct(productKey)}
                  className={REMOVE_BTN}
                >
                  Remove
                </button>
              </div>
              <div className="flex flex-col gap-3">
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium text-zinc-400">
                    Name
                  </span>
                  <input
                    type="text"
                    value={product.name}
                    aria-label={`${productKey} product name`}
                    onChange={(e) =>
                      setProduct(productKey, {
                        ...product,
                        name: e.target.value,
                      })
                    }
                    className={INPUT}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium text-zinc-400">
                    Description
                  </span>
                  <input
                    type="text"
                    value={product.description ?? ""}
                    aria-label={`${productKey} product description`}
                    onChange={(e) =>
                      setProduct(productKey, {
                        ...product,
                        description: e.target.value || undefined,
                      })
                    }
                    className={INPUT}
                  />
                </label>
                <div className="flex gap-2">
                  <label className="flex flex-1 flex-col gap-1">
                    <span className="text-[11px] font-medium text-zinc-400">
                      Type
                    </span>
                    <select
                      value={product.type ?? "SERVICE"}
                      aria-label={`${productKey} product type`}
                      onChange={(e) =>
                        setProduct(productKey, {
                          ...product,
                          type: e.target
                            .value as (typeof PRODUCT_TYPES)[number],
                        })
                      }
                      className={INPUT}
                    >
                      {PRODUCT_TYPES.map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex flex-1 flex-col gap-1">
                    <span className="text-[11px] font-medium text-zinc-400">
                      Category
                    </span>
                    <input
                      type="text"
                      value={product.category ?? ""}
                      placeholder="SOFTWARE"
                      aria-label={`${productKey} product category`}
                      onChange={(e) =>
                        setProduct(productKey, {
                          ...product,
                          category: e.target.value.toUpperCase() || undefined,
                        })
                      }
                      className={`${INPUT} font-mono`}
                    />
                  </label>
                </div>
              </div>
            </div>
          );
        })}
        <AddEntry
          placeholder="new-product-key"
          buttonLabel="Add product"
          validate={(key) => {
            if (state.products[key]) return `"${key}" already exists.`;
            try {
              productIdForKey(key);
            } catch (err) {
              return err instanceof CatalogError ? err.message : String(err);
            }
            return null;
          }}
          onAdd={(key) => addProduct(key)}
        />

        {/* Plans */}
        <p className="mt-2 text-[11px] font-semibold uppercase tracking-widest text-zinc-400">
          Plans
        </p>
        {Object.entries(state.plans).map(([planKey, plan]) => (
          <div
            key={planKey}
            className="rounded-lg border border-zinc-800 bg-zinc-900 p-4"
          >
            <div className="mb-3 flex items-center justify-between">
              <span className="font-mono text-xs font-medium text-zinc-300">
                {planKey}
              </span>
              <div className="flex items-center gap-2">
                <label className="flex items-center gap-1.5 text-[11px] text-zinc-400">
                  product:
                  <select
                    value={plan.product}
                    aria-label={`${planKey} product`}
                    onChange={(e) =>
                      setPlan(planKey, { ...plan, product: e.target.value })
                    }
                    className={`${INPUT} py-0.5 text-xs`}
                  >
                    {productKeys.map((k) => (
                      <option key={k} value={k}>
                        {k}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  aria-label={`Remove plan ${planKey}`}
                  title="Remove this plan from the catalog (existing PayPal plans are never deleted — it just becomes unmanaged)"
                  onClick={() => removePlan(planKey)}
                  className={REMOVE_BTN}
                >
                  Remove
                </button>
              </div>
            </div>

            <div className="flex flex-col gap-3">
              <label className="flex flex-col gap-1">
                <span className="text-[11px] font-medium text-zinc-400">
                  Name
                </span>
                <input
                  type="text"
                  value={plan.name}
                  aria-label={`${planKey} name`}
                  onChange={(e) =>
                    setPlan(planKey, { ...plan, name: e.target.value })
                  }
                  className={INPUT}
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[11px] font-medium text-zinc-400">
                  Description
                </span>
                <input
                  type="text"
                  value={plan.description ?? ""}
                  aria-label={`${planKey} description`}
                  onChange={(e) =>
                    setPlan(planKey, {
                      ...plan,
                      description: e.target.value || undefined,
                    })
                  }
                  className={INPUT}
                />
              </label>

              <div className="flex items-end gap-2">
                <label className="flex flex-1 flex-col gap-1">
                  <span className="text-[11px] font-medium text-zinc-400">
                    Billing interval
                  </span>
                  <select
                    value={plan.interval.unit}
                    aria-label={`${planKey} interval unit`}
                    onChange={(e) =>
                      setPlan(planKey, {
                        ...plan,
                        interval: {
                          ...plan.interval,
                          unit: e.target.value as BillingInterval,
                        },
                      })
                    }
                    className={INPUT}
                  >
                    {UNITS.map((u) => (
                      <option key={u} value={u}>
                        {u}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex w-20 flex-col gap-1">
                  <span className="text-[11px] font-medium text-zinc-400">
                    Count
                  </span>
                  <input
                    type="number"
                    min={1}
                    value={plan.interval.count ?? 1}
                    aria-label={`${planKey} interval count`}
                    onChange={(e) =>
                      setPlan(planKey, {
                        ...plan,
                        interval: {
                          ...plan.interval,
                          count: parseInt(e.target.value, 10) || 1,
                        },
                      })
                    }
                    className={INPUT}
                  />
                </label>
              </div>

              {/* Prices per currency */}
              <div className="flex flex-col gap-1.5">
                <span className="text-[11px] font-medium text-zinc-400">
                  Price per currency
                </span>
                {Object.entries(plan.prices).map(([cur, val]) => (
                  <div key={cur} className="flex items-center gap-2">
                    <span className="w-12 font-mono text-xs text-zinc-400">
                      {cur}
                    </span>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      value={val}
                      aria-label={`${planKey} ${cur} price`}
                      onChange={(e) => {
                        const prices = { ...plan.prices };
                        prices[cur] = parseFloat(e.target.value) || 0;
                        setPlan(planKey, { ...plan, prices });
                      }}
                      className={`${INPUT} flex-1 font-mono`}
                    />
                    <button
                      type="button"
                      aria-label={`Remove ${cur}`}
                      disabled={Object.keys(plan.prices).length <= 1}
                      onClick={() => {
                        const prices = { ...plan.prices };
                        delete prices[cur];
                        setPlan(planKey, { ...plan, prices });
                      }}
                      className={REMOVE_BTN}
                    >
                      ×
                    </button>
                  </div>
                ))}
                <AddCurrency
                  used={Object.keys(plan.prices)}
                  onAdd={(cur) =>
                    setPlan(planKey, {
                      ...plan,
                      prices: { ...plan.prices, [cur]: 10 },
                    })
                  }
                />
              </div>

              {/* Trial */}
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-2 text-xs text-zinc-400">
                  <input
                    type="checkbox"
                    checked={Boolean(plan.trial)}
                    aria-label={`${planKey} trial`}
                    onChange={(e) =>
                      setPlan(planKey, {
                        ...plan,
                        trial: e.target.checked
                          ? { days: 14, price: 0 }
                          : undefined,
                      })
                    }
                  />
                  Trial
                </label>
                {plan.trial && (
                  <>
                    <input
                      type="number"
                      min={1}
                      value={plan.trial.days}
                      aria-label={`${planKey} trial days`}
                      onChange={(e) =>
                        setPlan(planKey, {
                          ...plan,
                          trial: {
                            ...plan.trial!,
                            days: parseInt(e.target.value, 10) || 1,
                          },
                        })
                      }
                      className={`${INPUT} w-16 font-mono`}
                    />
                    <span className="text-[11px] text-zinc-400">days @</span>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      value={plan.trial.price ?? 0}
                      aria-label={`${planKey} trial price`}
                      onChange={(e) =>
                        setPlan(planKey, {
                          ...plan,
                          trial: {
                            ...plan.trial!,
                            price: parseFloat(e.target.value) || 0,
                          },
                        })
                      }
                      className={`${INPUT} w-20 font-mono`}
                    />
                  </>
                )}
              </div>
            </div>
          </div>
        ))}
        <AddEntry
          placeholder="new-plan-key"
          buttonLabel="Add plan"
          disabled={productKeys.length === 0}
          disabledReason="Add a product first — every plan belongs to one."
          validate={(key) =>
            state.plans[key] ? `"${key}" already exists.` : null
          }
          onAdd={(key) => addPlan(key, productKeys[0])}
        />
      </div>

      {/* ── Code ─────────────────────────────────────────── */}
      {/* min-w-0 on both columns: the generated code block's longest line is
          ~600px and, without it, that min-content width sized the whole
          single-column grid on a phone. */}
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-xs text-zinc-400">
            paypal.catalog.ts{" "}
            {dirty && <span className="text-amber-400">· unsaved changes</span>}
          </span>
          <div className="flex items-center gap-2">
            <CopyButton text={code} label="Copy code" />
            <button
              type="button"
              onClick={save}
              disabled={!dirty || isPending}
              className="rounded border border-blue-600 bg-blue-600 px-3 py-0.5 text-xs font-medium text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:border-zinc-700 disabled:bg-zinc-800 disabled:text-zinc-500"
            >
              {isPending ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
        <CodeBlock code={code} prev={baseCode} className="max-h-[560px]" />
        {saveMsg && (
          <span className="text-[11px] text-green-400">{saveMsg}</span>
        )}
        {saveErr && <span className="text-[11px] text-red-400">{saveErr}</span>}
      </div>
    </div>
  );
}

/** Key input + Add button for a new product or plan, with inline validation. */
function AddEntry({
  placeholder,
  buttonLabel,
  validate,
  onAdd,
  disabled = false,
  disabledReason,
}: {
  placeholder: string;
  buttonLabel: string;
  validate: (key: string) => string | null;
  onAdd: (key: string) => void;
  disabled?: boolean;
  disabledReason?: string;
}) {
  const [key, setKey] = useState("");
  const [err, setErr] = useState<string | null>(null);

  function add() {
    const trimmed = key.trim();
    if (!trimmed) return;
    const problem = validate(trimmed);
    if (problem) {
      setErr(problem);
      return;
    }
    setErr(null);
    setKey("");
    onAdd(trimmed);
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={key}
          placeholder={placeholder}
          aria-label={`${buttonLabel} key`}
          disabled={disabled}
          onChange={(e) => {
            setErr(null);
            setKey(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") add();
          }}
          className={`${INPUT} flex-1 font-mono disabled:opacity-40`}
        />
        <button
          type="button"
          disabled={disabled || !key.trim()}
          title={disabled ? disabledReason : undefined}
          onClick={add}
          className="rounded border border-zinc-700 bg-zinc-800 px-3 py-1 text-xs text-zinc-300 hover:bg-zinc-700 disabled:opacity-40"
        >
          {buttonLabel}
        </button>
      </div>
      {err && <span className="text-[11px] text-red-400">{err}</span>}
    </div>
  );
}

function AddCurrency({
  used,
  onAdd,
}: {
  used: string[];
  onAdd: (cur: string) => void;
}) {
  const avail = CURRENCIES.filter((c) => !used.includes(c));
  const [sel, setSel] = useState("");
  if (avail.length === 0) return null;
  return (
    <div className="flex items-center gap-2">
      <select
        value={sel}
        aria-label="Currency to add"
        onChange={(e) => setSel(e.target.value)}
        className={`${INPUT} flex-1`}
      >
        <option value="">Add currency…</option>
        {avail.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
      <button
        type="button"
        disabled={!sel}
        onClick={() => {
          if (sel) onAdd(sel);
          setSel("");
        }}
        className="rounded border border-zinc-700 bg-zinc-800 px-3 py-1 text-xs text-zinc-300 hover:bg-zinc-700 disabled:opacity-40"
      >
        Add
      </button>
    </div>
  );
}
