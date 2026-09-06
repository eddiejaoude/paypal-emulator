"use client";

/**
 * Form ⇄ code editor. Edits a working copy of the catalog — products and plans
 * can be edited, added, and removed — and live-renders the paypal.catalog.ts
 * source. Save writes that source to the catalog file (the file stays the
 * source of truth; Save is just an editor for it), or Copy the code and paste
 * it yourself. Apply reads the file.
 *
 * The working copy and everything derived from it live in editor-state; this
 * file is the two columns and which card renders where.
 */

import type { CatalogInput } from "@/lib/catalog/schema";
import { useCatalogEditor } from "@/components/dashboard/catalog/editor-state";
import {
  validatePlanKey,
  validateProductKey,
} from "@/components/dashboard/catalog/validation";
import { AddEntry } from "@/components/dashboard/catalog/add-entry";
import { ProductCard } from "@/components/dashboard/catalog/product-card";
import { PlanCard } from "@/components/dashboard/catalog/plan-card";
import { DiffPanel } from "@/components/dashboard/catalog/diff-panel";
import { SectionLabel } from "@/components/ui/section-label";

interface Props {
  catalog: CatalogInput;
}

export function CatalogEditor({ catalog }: Props) {
  const {
    state,
    code,
    baseCode,
    dirty,
    isPending,
    saveMsg,
    saveErr,
    save,
    setPlan,
    removePlan,
    addPlan,
    setProduct,
    removeProduct,
    addProduct,
    productKeys,
    plansByProduct,
  } = useCatalogEditor(catalog);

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
        <SectionLabel as="p" className="text-[11px]">
          Products
        </SectionLabel>
        {Object.entries(state.products).map(([productKey, product]) => (
          <ProductCard
            key={productKey}
            productKey={productKey}
            product={product}
            refs={plansByProduct.get(productKey) ?? 0}
            onChange={(next) => setProduct(productKey, next)}
            onRemove={() => removeProduct(productKey)}
          />
        ))}
        <AddEntry
          placeholder="new-product-key"
          buttonLabel="Add product"
          validate={(key) => validateProductKey(state, key)}
          onAdd={(key) => addProduct(key)}
        />

        {/* Plans */}
        <SectionLabel as="p" className="mt-2 text-[11px]">
          Plans
        </SectionLabel>
        {Object.entries(state.plans).map(([planKey, plan]) => (
          <PlanCard
            key={planKey}
            planKey={planKey}
            plan={plan}
            productKeys={productKeys}
            onChange={(next) => setPlan(planKey, next)}
            onRemove={() => removePlan(planKey)}
          />
        ))}
        <AddEntry
          placeholder="new-plan-key"
          buttonLabel="Add plan"
          disabled={productKeys.length === 0}
          disabledReason="Add a product first — every plan belongs to one."
          validate={(key) => validatePlanKey(state, key)}
          onAdd={(key) => {
            // The button is disabled without a product, so there is always
            // one to attach the new plan to.
            const [firstProduct] = productKeys;
            if (firstProduct) addPlan(key, firstProduct);
          }}
        />
      </div>

      {/* ── Code ─────────────────────────────────────────── */}
      {/* min-w-0 on both columns: the generated code block's longest line is
          ~600px and, without it, that min-content width sized the whole
          single-column grid on a phone. */}
      <DiffPanel
        code={code}
        baseCode={baseCode}
        dirty={dirty}
        isPending={isPending}
        saveMsg={saveMsg}
        saveErr={saveErr}
        onSave={save}
      />
    </div>
  );
}
