import { loadCatalogView } from "@/lib/catalog/view";
import { offlinePlanId } from "@/lib/catalog/ids";
import { CatalogApply } from "@/components/dashboard/catalog-apply";
import { CatalogEditor } from "@/components/dashboard/catalog";
import { PlanPrice } from "@/components/dashboard/plan-price";
import { fmtCurrency } from "@/lib/format";
import { catalogTargetLabel } from "@/lib/catalog/present";
import { LEAVE_SNAPSHOT_ACTION, SNAPSHOT_LABEL } from "@/lib/mode-copy";
import type { PayPalEmulatorMode } from "@/lib/env";
import type { NormalizedPlan } from "@/lib/catalog/schema";
import type { Change } from "@/lib/catalog/diff";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";
import { SectionLabel } from "@/components/ui/section-label";

export const metadata: Metadata = { title: navLabel("catalog") };

export const dynamic = "force-dynamic";

function intervalLabel(unit: string, count: number) {
  const u = unit.toLowerCase();
  return count === 1 ? `every ${u}` : `every ${count} ${u}s`;
}

/**
 * The one-line verdict, naming the environment Apply targets. Apply works
 * against the emulator AND a real sandbox, so every line here says which —
 * "in sync" means nothing without knowing what with.
 */
function StatusBanner({
  status,
  counts,
  mode,
}: {
  status: string;
  counts?: { create: number; update: number; blocked: number };
  mode: PayPalEmulatorMode;
}) {
  const target = catalogTargetLabel(mode);
  // The fallback is a value, not a second lookup, so an unknown status still
  // resolves to something the render can read.
  const neverApplied = {
    cls: "border-blue-900/60 bg-blue-950/30 text-blue-400",
    text: `Not applied to ${target} yet.`,
  };
  const map: Record<string, { cls: string; text: string }> = {
    "in-sync": {
      cls: "border-green-900/60 bg-green-950/30 text-green-400",
      text: `In sync with ${target}.`,
    },
    drift: {
      cls: "border-amber-900/60 bg-amber-950/30 text-amber-400",
      text: `Drifted from ${target}: ${counts?.create ?? 0} to create, ${counts?.update ?? 0} to change. Apply to reconcile.`,
    },
    "never-applied": neverApplied,
    blocked: {
      cls: "border-red-900/60 bg-red-950/30 text-red-400",
      text: `An immutable change needs a revision before it can be applied to ${target} (a later phase).`,
    },
    invalid: {
      cls: "border-red-900/60 bg-red-950/30 text-red-400",
      text: "The catalog file has a problem.",
    },
    error: {
      cls: "border-red-900/60 bg-red-950/30 text-red-400",
      text: `Couldn't read what ${target} currently has.`,
    },
    // Not the same sentence as `error`: nothing was read because the path
    // PayPal Emulator was given is not usable, so naming the environment would point
    // the developer at the wrong thing (#371). The card below carries the
    // refusal itself, which names the variable.
    misconfigured: {
      cls: "border-red-900/60 bg-red-950/30 text-red-400",
      text: "PayPal Emulator cannot use the catalog file it was pointed at.",
    },
    // The sandbox snapshot (#292): an expected state, not a failure. The
    // catalog below is the file; what waits is the comparison with PayPal
    // and Apply, and the sentence says which control ends the wait.
    snapshot: {
      cls: "border-amber-900/60 bg-amber-950/30 text-amber-400",
      text: `${SNAPSHOT_LABEL}: your catalog is shown without comparing it with ${target}, and Apply is off. Click ${LEAVE_SNAPSHOT_ACTION} to compare and apply.`,
    },
  };
  const s = map[status] ?? neverApplied;
  return (
    <div className={`rounded-md border px-4 py-2.5 text-sm ${s.cls}`}>
      {s.text}
    </div>
  );
}

const CHANGE_STYLE: Record<string, { sym: string; cls: string }> = {
  "product-create": { sym: "+", cls: "text-green-400" },
  "plan-create": { sym: "+", cls: "text-green-400" },
  "plan-price-update": { sym: "~", cls: "text-blue-400" },
  "plan-update": { sym: "~", cls: "text-blue-400" },
  "plan-activate": { sym: "↻", cls: "text-amber-400" },
  "plan-immutable-block": { sym: "✗", cls: "text-red-400" },
};

function ManagedTag({ managed }: { managed: boolean }) {
  return managed ? (
    <span className="flex-shrink-0 rounded border border-green-900/60 bg-green-950/30 px-1.5 py-0.5 text-[10px] font-medium text-green-400">
      in catalog
    </span>
  ) : (
    <span
      className="flex-shrink-0 rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[10px] font-medium text-zinc-400"
      title="Exists in the environment but isn't described by your catalog"
    >
      unmanaged
    </span>
  );
}

function ChangeRow({ change }: { change: Change }) {
  const s = CHANGE_STYLE[change.kind];
  if (!s) return null;
  return (
    <li className="flex items-start gap-3 px-4 py-2.5">
      <span className={`font-mono text-sm font-bold ${s.cls}`}>{s.sym}</span>
      <div className="min-w-0">
        <p className="text-sm text-zinc-200">{change.summary}</p>
        {change.reason && (
          <p className="mt-0.5 text-xs text-amber-400">{change.reason}</p>
        )}
        {change.detail && (
          <p className="mt-0.5 text-xs text-zinc-400">{change.detail}</p>
        )}
      </div>
    </li>
  );
}

export default async function CatalogPage() {
  const view = await loadCatalogView();
  const isOffline = view.mode === "offline";
  const hasError =
    view.status === "invalid" ||
    view.status === "error" ||
    view.status === "misconfigured";

  // Group the normalized (per-currency) plans back by logical plan for display.
  const byPlan = new Map<string, NormalizedPlan[]>();
  for (const p of view.normalized?.plans ?? []) {
    const list = byPlan.get(p.planKey) ?? [];
    list.push(p);
    byPlan.set(p.planKey, list);
  }

  const actionable = (view.diff?.changes ?? []).filter(
    (c) => c.kind !== "noop",
  );

  // Which existing resources this catalog manages (matched by target id), so
  // the real environment data can flag catalog-managed vs pre-existing rows.
  const managedPlanIds = new Set(
    (view.diff?.changes ?? [])
      .filter((c) => c.resource === "plan")
      .map((c) => c.id),
  );
  const managedProductIds = new Set(
    view.normalized?.products.map((p) => p.id) ?? [],
  );

  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      {/* Header */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-zinc-50">Catalog</h1>
          <p className="mt-1 max-w-xl text-sm text-zinc-400">
            Your products and plans as code, in{" "}
            <span className="font-mono text-zinc-400">paypal.catalog.ts</span>.
            Apply makes an environment match the file: the same as{" "}
            <span className="font-mono text-zinc-400">
              npm run catalog:apply
            </span>
            .
          </p>
        </div>
        {!hasError && view.status !== "snapshot" && (
          <CatalogApply
            status={view.status}
            mode={view.mode}
            counts={view.diff?.summary}
          />
        )}
      </div>

      {/* The catalog on this page is NOT the file on disk — say so loudly.
          Everything below (the diff, Apply, the editor's starting point) would
          otherwise describe a build-time copy while the developer reads their
          own edited file. */}
      {view.sourceError && (
        <div className="rounded-md border border-amber-900/60 bg-amber-950/30 px-4 py-2.5 text-sm text-amber-400">
          Showing the compiled catalog. paypal.catalog.ts could not be
          evaluated:{" "}
          <span className="font-mono text-amber-300">{view.sourceError}</span>
        </div>
      )}

      <StatusBanner
        status={view.status}
        counts={view.diff?.summary}
        mode={view.mode}
      />

      {hasError ? (
        <div className="rounded-lg border border-red-900/50 bg-red-950/20 p-4 font-mono text-sm text-red-300">
          {view.error}
        </div>
      ) : (
        <>
          {/* Products */}
          <section>
            <SectionLabel className="mb-3">
              Products in your catalog
            </SectionLabel>
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {view.normalized?.products.map((p) => (
                <div
                  key={p.key}
                  className="rounded-lg border border-zinc-800 bg-zinc-900 p-4"
                >
                  <div className="flex items-center justify-between">
                    <p className="font-medium text-zinc-100">{p.name}</p>
                    <span className="font-mono text-[11px] text-zinc-400">
                      {p.id}
                    </span>
                  </div>
                  {p.description && (
                    <p className="mt-1 text-xs text-zinc-400">
                      {p.description}
                    </p>
                  )}
                  <div className="mt-3 flex gap-1.5">
                    <span className="rounded bg-zinc-800 px-2 py-0.5 font-mono text-[10px] text-zinc-400">
                      {p.type}
                    </span>
                    <span className="rounded bg-zinc-800 px-2 py-0.5 font-mono text-[10px] text-zinc-400">
                      {p.category}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Plans */}
          <section>
            <SectionLabel className="mb-3">Plans in your catalog</SectionLabel>
            <div className="grid gap-4 lg:grid-cols-2">
              {[...byPlan.entries()].map(([planKey, currencies]) => {
                // A group exists because a row put it there, so it always has
                // a first row; nothing to render if it somehow does not.
                const first = currencies[0];
                if (!first) return null;
                return (
                  <div
                    key={planKey}
                    className="rounded-lg border border-zinc-800 bg-zinc-900 p-5"
                  >
                    <div className="flex items-start justify-between">
                      <div>
                        <p className="font-medium text-zinc-100">
                          {first.name}
                        </p>
                        <p className="mt-0.5 font-mono text-[11px] text-zinc-400">
                          {planKey} ·{" "}
                          {intervalLabel(first.interval, first.intervalCount)}
                        </p>
                      </div>
                      {first.trial && (
                        <span className="rounded border border-violet-900/60 bg-violet-950/40 px-1.5 py-0.5 text-[10px] font-medium text-violet-400">
                          {first.trial.days}-day trial
                        </span>
                      )}
                    </div>
                    <div className="mt-4 divide-y divide-zinc-800 border-t border-zinc-800">
                      {currencies.map((c) => (
                        <div
                          key={c.currency}
                          className="flex items-center justify-between py-2"
                        >
                          <span className="font-mono text-sm text-zinc-200">
                            {fmtCurrency(c.price, c.currency)}
                          </span>
                          {isOffline && (
                            <span className="font-mono text-[11px] text-zinc-400">
                              {offlinePlanId(planKey, c.currency)}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Changes (diff) */}
          {actionable.length > 0 && (
            <section>
              <SectionLabel className="mb-3">Changes on apply</SectionLabel>
              <ul className="divide-y divide-zinc-800 rounded-lg border border-zinc-800 bg-zinc-900">
                {actionable.map((c) => (
                  <ChangeRow key={`${c.kind}:${c.key}`} change={c} />
                ))}
              </ul>
            </section>
          )}

          {/* What the environment currently has — the real data pulled back */}
          {view.live && (
            <section>
              <div className="mb-3 flex items-baseline gap-2">
                <SectionLabel>Currently in {view.mode}</SectionLabel>
                <span className="text-xs text-zinc-400">
                  {view.live.products.length} product
                  {view.live.products.length === 1 ? "" : "s"} ·{" "}
                  {view.live.plans.length} plan
                  {view.live.plans.length === 1 ? "" : "s"} pulled from{" "}
                  {view.mode === "offline" ? "the emulator" : "PayPal"}
                </span>
              </div>

              {view.live.products.length > 0 && (
                <div className="mb-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                  {view.live.products.map((p) => (
                    <div
                      key={p.id}
                      className="rounded-lg border border-zinc-800 bg-zinc-900 p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <p className="truncate text-sm text-zinc-200">
                          {p.name || p.id}
                        </p>
                        <ManagedTag managed={managedProductIds.has(p.id)} />
                      </div>
                      <p className="mt-0.5 font-mono text-[11px] text-zinc-400">
                        {p.id}
                      </p>
                    </div>
                  ))}
                </div>
              )}

              <div className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900">
                <table className="w-full min-w-[44rem] text-sm">
                  <thead>
                    <tr className="border-b border-zinc-800 text-left text-zinc-400">
                      <th className="px-4 py-3 font-medium">Plan</th>
                      <th className="px-4 py-3 font-medium">Plan ID</th>
                      <th className="px-4 py-3 text-right font-medium">
                        Price
                      </th>
                      <th className="px-4 py-3 font-medium">Billing</th>
                      <th className="px-4 py-3 font-medium">Status</th>
                      <th className="px-4 py-3 font-medium">Managed</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800">
                    {view.live.plans.length === 0 && (
                      <tr>
                        <td
                          colSpan={6}
                          className="px-4 py-6 text-center text-xs text-zinc-400"
                        >
                          No plans in {view.mode} yet. Apply the catalog to
                          create them.
                        </td>
                      </tr>
                    )}
                    {view.live.plans.map((pl) => (
                      <tr key={pl.id} className="hover:bg-zinc-800/40">
                        <td className="px-4 py-3 text-zinc-200">
                          {pl.name}
                          {pl.trial && (
                            <span className="ml-2 rounded border border-violet-900/60 bg-violet-950/40 px-1.5 py-0.5 text-[10px] text-violet-400">
                              {pl.trial.days}-day trial
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 font-mono text-[11px] text-zinc-400">
                          {pl.id}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <PlanPrice
                            price={pl.price}
                            align="end"
                            className="text-zinc-300"
                          />
                        </td>
                        <td className="px-4 py-3 text-xs text-zinc-400">
                          {intervalLabel(pl.interval, pl.intervalCount)}
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                              pl.status === "ACTIVE"
                                ? "bg-green-950/40 text-green-400"
                                : "bg-zinc-800 text-zinc-400"
                            }`}
                          >
                            {pl.status}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          <ManagedTag managed={managedPlanIds.has(pl.id)} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* Edit & export */}
          <section>
            <SectionLabel className="mb-3">Edit &amp; export</SectionLabel>
            <CatalogEditor catalog={view.catalog} />
          </section>
        </>
      )}
    </div>
  );
}
