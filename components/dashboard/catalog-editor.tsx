"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CopyButton } from "@/components/ui/copy-button";
import { CodeBlock } from "@/components/ui/code-block";
import { catalogToCode } from "@/lib/catalog/codegen";
import { saveCatalogAction } from "@/app/actions/catalog";
import type { CatalogInput, PlanInput } from "@/lib/catalog/schema";
import type { BillingInterval } from "@/types";

const CURRENCIES = ["USD", "EUR", "GBP", "CAD", "AUD", "JPY"];
const UNITS: BillingInterval[] = ["MONTH", "YEAR", "WEEK", "DAY"];

const INPUT =
  "rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-sm text-zinc-200 focus:border-blue-500 focus:outline-none";

interface Props {
  catalog: CatalogInput;
}

/**
 * Form ⇄ code editor. Edits a working copy of the catalog and live-renders the
 * paypal.catalog.ts source; you copy it into the file (Studio never overwrites
 * your file — it stays the source of truth). Apply reads the file.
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

  function setPlan(k: string, next: PlanInput) {
    setSaveMsg(null);
    setState((s) => ({ ...s, plans: { ...s.plans, [k]: next } }));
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

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {/* ── Form ─────────────────────────────────────────── */}
      <div className="flex flex-col gap-4">
        <p className="text-xs text-zinc-500">
          Edit a plan, then <span className="text-zinc-300">Save</span> to write{" "}
          <span className="font-mono text-zinc-400">paypal.catalog.ts</span> (or{" "}
          <span className="text-zinc-300">Copy</span> the code to paste
          yourself). Then Apply to push it to the emulator.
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
              <span className="text-[11px] text-zinc-500">
                product: {plan.product}
              </span>
            </div>

            <div className="flex flex-col gap-3">
              <label className="flex flex-col gap-1">
                <span className="text-[11px] font-medium text-zinc-500">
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

              <div className="flex items-end gap-2">
                <label className="flex flex-1 flex-col gap-1">
                  <span className="text-[11px] font-medium text-zinc-500">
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
                  <span className="text-[11px] font-medium text-zinc-500">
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
                <span className="text-[11px] font-medium text-zinc-500">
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
                      className="rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-500 hover:border-red-800 hover:text-red-400 disabled:opacity-30"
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
                    <span className="text-[11px] text-zinc-500">days @</span>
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
      </div>

      {/* ── Code ─────────────────────────────────────────── */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-xs text-zinc-500">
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
