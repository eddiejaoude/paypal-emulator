import { Suspense } from "react";
import type { Metadata } from "next";

import { getProxyBaseUrl, isOffline } from "@/lib/env";
import { hasStoredCredentials } from "@/lib/state-store";
import { ADD_SANDBOX_HINT } from "@/lib/setup-credentials";
import { MODE_CONTROL_LOCATION, MODE_LABEL } from "@/lib/mode-copy";
import { CATALOG_INDEX } from "@/lib/explorer/catalog";
import { resolveTestLabMode } from "@/lib/test-lab";
import { listPayments } from "@/lib/paypal";
import { isOrder } from "@/types";
import { navLabel } from "@/components/layout/nav-items";
import { TargetIndicator } from "@/components/dashboard/target-indicator";
import { ExplorerClient } from "@/components/dashboard/explorer";

export const metadata: Metadata = { title: navLabel("explorer") };

/** Payment rows read to find orders among, and the orders offered. */
const KNOWN_ORDERS_READ = 50;
const KNOWN_ORDERS_SHOWN = 20;

/**
 * API Explorer — every operation PayPal publishes for the APIs PayPal Emulator covers,
 * authored from the published contract and sent through the recording proxy.
 *
 * The catalog is read HERE and never from the client: `lib/explorer/catalog`
 * is `server-only` because it loads ten generated family documents, and only
 * the 31 kB index is small enough to hand to the browser. The per-operation
 * detail arrives through `loadExplorerOperation` when one is chosen.
 */
export default async function ExplorerPage({
  searchParams,
}: {
  searchParams: Promise<{ op?: string | string[] }>;
}) {
  // ?op=<operation id> is the permalink. Validated against the catalog, so a
  // stale or hand-typed id opens the picker instead of a dead selection.
  // ?id=<resource id> fills that operation's one path parameter, which the
  // client reads and checks against the inspector's id pattern (#1223).
  // Bodies and headers are never in the URL: they can carry customer data.
  const { op } = await searchParams;
  const requested = Array.isArray(op) ? op[0] : op;
  const initialOperationId = CATALOG_INDEX.operations.some(
    (operation) => operation.id === requested,
  )
    ? requested
    : undefined;

  const hasCredits = hasStoredCredentials();
  const offline = await isOffline();
  // Where the requests point. Resolved HERE, on the server, exactly as the
  // Test Lab does it: the client is handed the answer and never recomputes it.
  const { target } = resolveTestLabMode({ offline });

  // The orders an Orders `{id}` can be filled from: the same list the Test
  // Lab's "Known order" picker reads, bounded, and only the two fields the
  // picker shows. Guarded as the Test Lab guards it: a store that cannot
  // answer costs only this optional picker, never the whole Explorer.
  const knownOrders = (await listPayments(KNOWN_ORDERS_READ).catch(() => []))
    .filter(isOrder)
    .slice(0, KNOWN_ORDERS_SHOWN)
    .map((order) => ({ id: order.id, status: order.status }));

  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8">
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">API Explorer</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Build and send any of the {CATALOG_INDEX.operations.length} operations
          PayPal publishes for the APIs PayPal Emulator covers. Every call goes
          through PayPal Emulator&apos;s recording proxy, so it lands on API
          Requests with its headers, body and answer.
        </p>
      </div>

      {/* Where the calls land — before any control that makes one. */}
      <TargetIndicator
        target={target}
        proxyUrl={getProxyBaseUrl()}
        testId="explorer-target"
      />

      {/* No sandbox warning */}
      {!offline && !hasCredits && (
        <div className="flex items-start gap-3 rounded-lg border border-amber-900/50 bg-amber-950/30 px-5 py-4">
          <span className="mt-0.5 h-2 w-2 flex-shrink-0 rounded-full bg-amber-400" />
          <div>
            <p className="text-sm font-medium text-amber-300">
              A sandbox is required
            </p>
            <p className="mt-0.5 text-xs text-amber-500">
              Add a sandbox {ADD_SANDBOX_HINT} to send these requests to PayPal,
              or point {MODE_CONTROL_LOCATION} back at the{" "}
              {MODE_LABEL.offline.toLowerCase()}.
            </p>
          </div>
        </div>
      )}

      {/* The client root owns the URL-backed operation selection. The boundary
          keeps useSearchParams's client-render scope local if the route's
          server-side inputs become static later. */}
      <Suspense
        fallback={
          <p className="text-sm text-zinc-400">
            Loading the API Explorer operations…
          </p>
        }
      >
        <ExplorerClient
          index={CATALOG_INDEX}
          target={target}
          knownOrders={knownOrders}
          {...(initialOperationId ? { initialOperationId } : {})}
        />
      </Suspense>
    </div>
  );
}
