import Link from "next/link";
import { Sidebar } from "@/components/layout/sidebar";
import { Header } from "@/components/layout/header";
import {
  getEnvironment,
  hasCredentials,
  getClientId,
  hasSecret,
  hasForwardUrl,
} from "@/lib/env";
import { getAllSyncMeta } from "@/lib/sync-store";
import { getActivityItems } from "@/lib/activity";

// ─── Mock data alert ──────────────────────────────────────────────────────────

type MockState = "no-credentials" | "never-synced" | "synced";

/**
 * Thin alert strip shown on every dashboard page while the developer is
 * looking at sample/mock data.
 *
 * States:
 *   no-credentials — prompt to add Client ID + Secret in Settings
 *   never-synced   — credentials set, prompt to click Sync in the header
 *   synced         — real data loaded, nothing shown
 */
function MockDataAlert({ state }: { state: MockState }) {
  if (state === "synced") return null;

  if (state === "no-credentials") {
    return (
      <div className="flex items-center gap-3 border-b border-amber-900/30 bg-amber-950/20 px-5 py-2.5">
        {/* Warning icon */}
        <svg
          width="13"
          height="13"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden
          className="flex-shrink-0 text-amber-400"
        >
          <path
            d="M8 2L14.5 13H1.5L8 2Z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <path
            d="M8 6v3M8 11v.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
        <p className="text-xs text-amber-300/90">
          <span className="font-semibold">Viewing mock data.</span> Add your{" "}
          <Link
            href="/dashboard/settings"
            className="underline underline-offset-2 transition-colors hover:text-amber-200"
          >
            PayPal Client ID and Secret
          </Link>{" "}
          to connect to the real API, then click{" "}
          <span className="font-mono">Sync</span> in the header to load your
          live data.
        </p>
      </div>
    );
  }

  // state === 'never-synced'
  return (
    <div className="flex items-center gap-3 border-b border-blue-900/30 bg-blue-950/20 px-5 py-2.5">
      {/* Sync icon */}
      <svg
        width="13"
        height="13"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden
        className="flex-shrink-0 text-blue-400"
      >
        <path
          d="M14 8A6 6 0 1 1 8 2"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <path
          d="M8 2l2.5 2.5L8 7"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <p className="text-xs text-blue-300/90">
        <span className="font-semibold">Viewing mock data.</span> Your
        credentials are set — click{" "}
        <span className="font-mono text-blue-300">Sync</span> in the top-right
        to pull your live PayPal transactions, plans, and webhooks.
      </p>
    </div>
  );
}

// ─── Layout ───────────────────────────────────────────────────────────────────

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const environment = getEnvironment();
  const credentialsOk = hasCredentials();

  // Mirror the four CredentialRow items shown on the Settings page
  const credSet = [
    !!getClientId(),
    hasSecret(),
    true /* PAYPAL_ENVIRONMENT always set */,
    hasForwardUrl(),
  ].filter(Boolean).length;
  const credTotal = 4;

  // Only hit the DB if credentials are present — avoids errors on first boot
  const syncMeta = credentialsOk ? await getAllSyncMeta().catch(() => []) : [];
  const neverSynced = syncMeta.every((m) => !m.lastSynced);

  const mockState: MockState = !credentialsOk
    ? "no-credentials"
    : neverSynced
      ? "never-synced"
      : "synced";

  // Build the activity feed server-side so the sidebar shows current data on
  // first paint and after router.refresh(). The client re-fetches the same
  // builder via /api/studio/activity on every `paypal:synced` event.
  const activityItems = await getActivityItems();

  return (
    <div className="flex h-full">
      <Sidebar
        environment={environment}
        credSet={credSet}
        credTotal={credTotal}
        activityItems={activityItems}
      />
      <div className="flex flex-1 flex-col overflow-hidden">
        <Header />
        <MockDataAlert state={mockState} />
        <main className="flex flex-1 flex-col overflow-auto">{children}</main>
      </div>
    </div>
  );
}
