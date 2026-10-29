import { notFound } from "next/navigation";
import { testRoutesEnabled } from "@/lib/e2e-only";
import { getEvent } from "@/lib/webhook-store";

// The gate reads the process environment, which a prerender would bake in.
export const dynamic = "force-dynamic";

/**
 * Test-only: the regression the Content Security Policy exists to survive
 * (#870). Every real surface renders a stored webhook body as text, so React
 * escapes it; this page renders one stored delivery's raw body as MARKUP,
 * the way a future `dangerouslySetInnerHTML` would. Whatever the payload
 * carries is in the server-rendered HTML, where the parser would run an
 * inline `<script>` or an `onerror` handler unless the policy stops it.
 * e2e/csp.spec.ts stores a payload carrying both and asserts neither runs.
 *
 * 404 unless testRoutesEnabled() (lib/e2e-only.ts), and gated in proxy.ts
 * as well, like the throw routes, so a production build without
 * PAYPAL_EMULATOR_E2E has no such page.
 */
export default async function PayPalEmulatorCspProbePage({
  searchParams,
}: {
  searchParams: Promise<{ event?: string | string[] }>;
}) {
  if (!testRoutesEnabled()) notFound();
  const { event } = await searchParams;
  if (typeof event !== "string") notFound();
  const stored = await getEvent(event);
  if (!stored) notFound();

  return (
    <main className="p-8">
      <h1 className="text-lg font-semibold">Stored payload, unescaped</h1>
      <div
        data-testid="unescaped-payload"
        dangerouslySetInnerHTML={{ __html: stored.rawBody }}
      />
    </main>
  );
}
