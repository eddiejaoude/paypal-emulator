/**
 * The four data types a sync writes, in the order they are written.
 *
 * A zero-dependency leaf (no `@/` imports, no db, no Next internals) so the two
 * places that cannot share a heavy module can still share ONE list: the MCP
 * tool registry (lib/mcp/tools.ts must stay loadable without a database — see
 * the eslint allowlist) and lib/sync-store.ts (which pulls in lib/db). Adding a
 * fifth type here updates the `SyncDataType` union, the `sync` tool's enum, the
 * seed's sync_meta rows, and the logs table at once — none can drift.
 */
export const SYNC_DATA_TYPES = [
  "transactions",
  "plans",
  "webhook_endpoints",
  "webhook_events",
] as const;

export type SyncDataType = (typeof SYNC_DATA_TYPES)[number];

/**
 * One data type a sync attempted and lost, carrying PayPal's own reason.
 *
 * Lives beside the type union rather than in the action that produces it: a
 * full sync attempts all four types independently, so its result, the copy
 * that reports it and the run it records all pass this shape around, and two
 * of those three are client-side.
 */
export interface SyncTypeFailure {
  type: SyncDataType;
  error: string;
}
