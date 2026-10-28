"use client";

/**
 * The editor's working copy of the catalog: a deep clone of the file's contents
 * that the form mutates, the paypal.catalog.ts source rendered from it, and the
 * Save that writes that source back. The file stays the source of truth — this
 * is an editor for it, which is why `dirty` compares generated code rather
 * than form fields.
 */

import { useMemo, useState } from "react";
import { useServerAction } from "@/components/ui/use-server-action";
import { catalogToCode } from "@/lib/catalog/codegen";
import { saveCatalogAction } from "@/app/actions/catalog";
import type {
  CatalogInput,
  PlanInput,
  ProductInput,
} from "@/lib/catalog/schema";

export function useCatalogEditor(catalog: CatalogInput) {
  const {
    run,
    isPending,
    error: saveErr,
    setError: setSaveErr,
  } = useServerAction({
    fallbackError:
      "PayPal Emulator could not save paypal.catalog.ts. Your edits are still on " +
      "screen: try saving again.",
  });
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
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
    run(() => saveCatalogAction(state), {
      onSuccess: () =>
        setSaveMsg(
          "Saved to paypal.catalog.ts. Apply to push it to the emulator.",
        ),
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

  return {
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
    /** How many plans reference each product key — a referenced product cannot be removed. */
    plansByProduct,
  };
}
