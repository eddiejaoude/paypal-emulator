import { notFound } from "next/navigation";
import { testRoutesEnabled } from "@/lib/e2e-only";
import { ThrowOnRender } from "@/components/dev/throw-on-render";

// The gate reads the process environment, which a prerender would bake in.
export const dynamic = "force-dynamic";

/**
 * Test-only: throws inside the /dashboard segment, so app/dashboard/error.tsx
 * catches it — the boundary a locked or corrupt SQLite file lands on. 404
 * unless testRoutesEnabled() — see lib/e2e-only.ts.
 */
export default async function DashboardThrowPage() {
  if (!testRoutesEnabled()) notFound();

  return (
    <div className="p-8">
      <ThrowOnRender label="dashboard" />
    </div>
  );
}
