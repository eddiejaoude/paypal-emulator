"use client";

/**
 * One plan in the form: the product it belongs to, its billing interval, a
 * price per currency and an optional trial. Removing it only stops PayPal Emulator
 * managing it — an existing PayPal plan is never deleted.
 */

import { Button } from "@/components/ui/button";
import type { BillingInterval } from "@/types";
import type { PlanInput } from "@/lib/catalog/schema";
import { INPUT } from "@/components/dashboard/catalog/field-class";
import { AddCurrency } from "@/components/dashboard/catalog/add-entry";

const UNITS: BillingInterval[] = ["MONTH", "YEAR", "WEEK", "DAY"];

export function PlanCard({
  planKey,
  plan,
  productKeys,
  onChange,
  onRemove,
}: {
  planKey: string;
  plan: PlanInput;
  /** The product keys this plan can point at. */
  productKeys: string[];
  onChange: (next: PlanInput) => void;
  onRemove: () => void;
}) {
  return (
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
              onChange={(e) => onChange({ ...plan, product: e.target.value })}
              className={`${INPUT} py-0.5 text-xs`}
            >
              {productKeys.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </label>
          <Button
            variant="danger"
            size="sm"
            aria-label={`Remove plan ${planKey}`}
            title="Remove this plan from the catalog (existing PayPal plans are never deleted: it just becomes unmanaged)"
            onClick={onRemove}
          >
            Remove
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-1">
          <span className="text-[11px] font-medium text-zinc-400">Name</span>
          <input
            type="text"
            value={plan.name}
            aria-label={`${planKey} name`}
            onChange={(e) => onChange({ ...plan, name: e.target.value })}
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
              onChange({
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
                onChange({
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
            <span className="text-[11px] font-medium text-zinc-400">Count</span>
            <input
              type="number"
              min={1}
              value={plan.interval.count ?? 1}
              aria-label={`${planKey} interval count`}
              onChange={(e) =>
                onChange({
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
                  onChange({ ...plan, prices });
                }}
                className={`${INPUT} flex-1 font-mono`}
              />
              <Button
                variant="danger"
                size="sm"
                aria-label={`Remove ${cur}`}
                disabled={Object.keys(plan.prices).length <= 1}
                onClick={() => {
                  const prices = { ...plan.prices };
                  delete prices[cur];
                  onChange({ ...plan, prices });
                }}
                className="disabled:cursor-not-allowed"
              >
                ×
              </Button>
            </div>
          ))}
          <AddCurrency
            used={Object.keys(plan.prices)}
            onAdd={(cur) =>
              onChange({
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
                onChange({
                  ...plan,
                  trial: e.target.checked ? { days: 14, price: 0 } : undefined,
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
                  onChange({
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
                  onChange({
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
  );
}
