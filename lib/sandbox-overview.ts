import "server-only";

import {
  listProfileSummaries,
  type CredentialProfileSummary,
} from "@/lib/credential-profiles";
import { envDbExists, withDbEnv } from "@/lib/db";
import { countApiLogs } from "@/lib/api-log-store";
import {
  countSubscribers,
  getAllSyncMeta,
  getSyncedPayments,
  getSyncedPlans,
  getSyncedWebhookEndpoints,
  getSyncRuns,
  type SyncMeta,
} from "@/lib/sync-store";
import { countEvents } from "@/lib/webhook-store";

export interface SandboxLocalCounts {
  transactions: number;
  plans: number;
  webhookEndpoints: number;
  subscribers: number;
  receivedDeliveries: number;
  apiRequests: number;
}

export interface SandboxLocalSummary {
  profile: CredentialProfileSummary;
  hasSynced: boolean;
  syncMeta: SyncMeta[];
  lastFailedSync: { at: string; error: string } | null;
  counts: SandboxLocalCounts;
}

const EMPTY_COUNTS: SandboxLocalCounts = {
  transactions: 0,
  plans: 0,
  webhookEndpoints: 0,
  subscribers: 0,
  receivedDeliveries: 0,
  apiRequests: 0,
};

/**
 * Read every profile's existing file without opening a never-used one. The
 * existence probe is deliberately outside withDbEnv because getDb creates and
 * bootstraps the file on first use.
 */
export async function listSandboxLocalSummaries(): Promise<
  SandboxLocalSummary[]
> {
  const profiles = await listProfileSummaries();
  return Promise.all(
    profiles.map(async (profile) => {
      if (!envDbExists({ sandbox: profile.id })) {
        return {
          profile,
          hasSynced: false,
          syncMeta: [],
          lastFailedSync: null,
          counts: EMPTY_COUNTS,
        };
      }

      return withDbEnv({ sandbox: profile.id }, async () => {
        const [
          syncMeta,
          runs,
          payments,
          plans,
          webhookEndpoints,
          subscribers,
          receivedDeliveries,
          apiRequests,
        ] = await Promise.all([
          getAllSyncMeta(),
          getSyncRuns(50),
          getSyncedPayments(),
          getSyncedPlans(),
          getSyncedWebhookEndpoints(),
          countSubscribers(),
          countEvents(),
          countApiLogs(),
        ]);
        const failed = runs.find((run) => !run.success);
        return {
          profile,
          hasSynced: syncMeta.some((meta) => meta.lastSynced !== null),
          syncMeta,
          lastFailedSync:
            failed?.error === null || failed === undefined
              ? null
              : { at: failed.startedAt, error: failed.error },
          counts: {
            transactions: payments.filter(
              (payment) =>
                payment.kind === "transaction" &&
                payment.source === "reporting",
            ).length,
            plans: plans.length,
            webhookEndpoints: webhookEndpoints.length,
            subscribers,
            receivedDeliveries,
            apiRequests,
          },
        };
      });
    }),
  );
}
