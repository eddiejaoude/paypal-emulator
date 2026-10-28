import { notFound } from "next/navigation";
import { testRoutesEnabled } from "@/lib/e2e-only";
import { ThrowOnRender } from "@/components/dev/throw-on-render";

// The gate reads the process environment, which a prerender would bake in.
export const dynamic = "force-dynamic";

/**
 * Test-only: throws outside the /dashboard segment, so the ROOT boundary
 * (app/error.tsx) is the one that catches it. 404 unless
 * testRoutesEnabled() — see lib/e2e-only.ts. `?on=server` throws on the
 * server instead, for the digest: see app/dashboard/paypal-emulator-throw/page.tsx.
 */
export default async function PayPalEmulatorThrowPage({
  searchParams,
}: {
  searchParams: Promise<{ on?: string | string[] }>;
}) {
  if (!testRoutesEnabled()) notFound();
  if ((await searchParams).on === "server") {
    throw new Error("Forced root server failure: PayPal Emulator test route.");
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-950 p-8">
      <ThrowOnRender label="root" />
    </div>
  );
}
