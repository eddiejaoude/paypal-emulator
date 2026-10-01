/**
 * The chip paint for a recorded call's HTTP method and target, shared by the
 * API Requests table and the recurring-error inbox (#355) so a POST to the
 * sandbox looks the same on both. A plain module rather than part of
 * requests-client.tsx: that file is a client module, and a server component
 * importing a value from one gets a client reference, not the value.
 */

export const METHOD_STYLES: Record<string, string> = {
  GET: "bg-zinc-800 text-zinc-300",
  POST: "bg-blue-950 text-blue-400",
  PUT: "bg-amber-950 text-amber-400",
  PATCH: "bg-amber-950 text-amber-400",
  DELETE: "bg-red-950 text-red-400",
};

export const TARGET_STYLES: Record<string, string> = {
  emulator: "border-violet-900/50 bg-violet-950/40 text-violet-400",
  sandbox: "border-green-900/50 bg-green-950/40 text-green-400",
  // A request answered from a recorded cassette rather than a real one
  // (#44). Teal, so a replayed exchange never reads as one that just
  // happened against PayPal.
  cassette: "border-teal-900/50 bg-teal-950/40 text-teal-300",
};
