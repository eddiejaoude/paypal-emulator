"use client";

/**
 * One product in the form. A product with plans pointing at it cannot be
 * removed — the button says how many, rather than letting the catalog end up
 * with a plan whose product is gone.
 */

import { Button } from "@/components/ui/button";
import { PRODUCT_TYPES } from "@/lib/catalog/ids";
import type { ProductInput } from "@/lib/catalog/schema";
import { INPUT } from "@/components/dashboard/catalog/field-class";

export function ProductCard({
  productKey,
  product,
  refs,
  onChange,
  onRemove,
}: {
  productKey: string;
  product: ProductInput;
  /** How many plans reference this product. */
  refs: number;
  onChange: (next: ProductInput) => void;
  onRemove: () => void;
}) {
  return (
    <div
      key={productKey}
      className="rounded-lg border border-zinc-800 bg-zinc-900 p-4"
    >
      <div className="mb-3 flex items-center justify-between">
        <span className="font-mono text-xs font-medium text-zinc-300">
          {productKey}
        </span>
        {/* Danger weight: Remove used to read as a quiet zinc button
                    until hover, which made it look safer than "Refund". */}
        <Button
          variant="danger"
          size="sm"
          aria-label={`Remove product ${productKey}`}
          disabled={refs > 0}
          title={
            refs > 0
              ? `${refs} plan${refs === 1 ? "" : "s"} reference this product — remove or repoint them first`
              : "Remove this product"
          }
          onClick={onRemove}
          className="disabled:cursor-not-allowed"
        >
          Remove
        </Button>
      </div>
      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-1">
          <span className="text-[11px] font-medium text-zinc-400">Name</span>
          <input
            type="text"
            value={product.name}
            aria-label={`${productKey} product name`}
            onChange={(e) =>
              onChange({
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
              onChange({
                ...product,
                description: e.target.value || undefined,
              })
            }
            className={INPUT}
          />
        </label>
        <div className="flex gap-2">
          <label className="flex flex-1 flex-col gap-1">
            <span className="text-[11px] font-medium text-zinc-400">Type</span>
            <select
              value={product.type ?? "SERVICE"}
              aria-label={`${productKey} product type`}
              onChange={(e) =>
                onChange({
                  ...product,
                  type: e.target.value as (typeof PRODUCT_TYPES)[number],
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
                onChange({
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
}
