import { notFound } from "next/navigation";
import { testRoutesEnabled } from "@/lib/e2e-only";
import { ThrowOnRender } from "@/components/dev/throw-on-render";

// The gate reads the process environment, which a prerender would bake in.
export const dynamic = "force-dynamic";

/**
 * Test-only: throws inside the /dashboard segment, so app/dashboard/error.tsx
 * catches it — the boundary a locked or corrupt SQLite file lands on. 404
 * unless testRoutesEnabled() — see lib/e2e-only.ts.
 *
 * `?on=server` throws here, in the Server Component, instead of in the
 * browser: under `next start` the boundary then receives Next's generic
 * message and a digest, which is the only state in which the boundary's
 * digest line is on screen (#845). Without it, ThrowOnRender's client-side
 * throw, whose real message is what the recovery test needs.
 */
export default async function DashboardThrowPage({
  searchParams,
}: {
  searchParams: Promise<{ on?: string | string[] }>;
}) {
  if (!testRoutesEnabled()) notFound();
  if ((await searchParams).on === "server") {
    throw new Error(
      "Forced dashboard server failure: PayPal Emulator test route.",
    );
  }

  return (
    <div className="p-8">
      <ThrowOnRender label="dashboard" />
    </div>
  );
}
