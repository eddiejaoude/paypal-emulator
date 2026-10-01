import { isExplorerMethod, type ExplorerMethod } from "@/lib/explorer/types";

/**
 * The chip paint for a recorded call's HTTP method and target, shared by the
 * API Requests table, the recurring-error inbox (#355), the contract compare
 * view and the API Explorer (#546) so a POST looks the same on all of them. A
 * plain module rather than part of requests-client.tsx: that file is a client
 * module, and a server component importing a value from one gets a client
 * reference, not the value.
 *
 * Keyed by every method the proxy forwards, so the Explorer, whose method is
 * always one of them, indexes it directly.
 */
export const METHOD_STYLES: Record<ExplorerMethod, string> = {
  GET: "bg-zinc-800 text-zinc-300",
  POST: "bg-blue-950 text-blue-400",
  PUT: "bg-amber-950 text-amber-400",
  PATCH: "bg-amber-950 text-amber-400",
  DELETE: "bg-red-950 text-red-400",
};

/**
 * The paint for a recorded call, whose method is whatever the log stored. One
 * outside the table gets GET's neutral paint rather than no paint at all.
 *
 * A function rather than the inline `?? fallback` that `TARGET_STYLES` takes
 * beside it, because `METHOD_STYLES` is keyed by `ExplorerMethod` and refuses
 * a `string` index, which is what keeps the Explorer's table exhaustive.
 */
export function methodStyle(method: string): string {
  return isExplorerMethod(method) ? METHOD_STYLES[method] : METHOD_STYLES.GET;
}

export const TARGET_STYLES: Record<string, string> = {
  emulator: "border-violet-900/50 bg-violet-950/40 text-violet-400",
  sandbox: "border-green-900/50 bg-green-950/40 text-green-400",
  // A request answered from a recorded cassette rather than a real one
  // (#44). Teal, so a replayed exchange never reads as one that just
  // happened against PayPal.
  cassette: "border-teal-900/50 bg-teal-950/40 text-teal-300",
};
