import type { Metadata } from "next";
import { SandboxComparison } from "@/components/dashboard/sandbox-comparison";
import { navLabel } from "@/components/layout/nav-items";
import { ButtonLink } from "@/components/ui/button";
import { ADD_SANDBOX_APP_HREF } from "@/lib/first-session";
import { listSandboxLocalSummaries } from "@/lib/sandbox-overview";

export const metadata: Metadata = { title: navLabel("sandboxes") };
export const dynamic = "force-dynamic";

export default async function SandboxesPage() {
  const summaries = await listSandboxLocalSummaries();

  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8">
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Sandboxes</h1>
        <p className="mt-1 max-w-3xl text-sm text-zinc-400">
          Compare each local sandbox snapshot with PayPal without switching the
          active dashboard. Check reads PayPal and writes nothing. Sync fetches
          again, then updates only the named sandbox.
        </p>
      </div>

      {summaries.length === 0 ? (
        <section className="rounded-lg border border-zinc-800 bg-zinc-900 p-6">
          <h2 className="text-base font-semibold text-zinc-100">
            Add a sandbox to compare
          </h2>
          <p className="mt-2 text-sm text-zinc-400">
            Store a PayPal sandbox app first. The local emulator is not a
            sandbox account and is excluded from this page.
          </p>
          <ButtonLink
            href={ADD_SANDBOX_APP_HREF}
            variant="primary"
            className="mt-4"
          >
            Add a sandbox
          </ButtonLink>
        </section>
      ) : (
        <SandboxComparison summaries={summaries} />
      )}
    </div>
  );
}
