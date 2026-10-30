/**
 * What an id the developer pastes may look like, and the two links built
 * from one: the object inspector (`/dashboard/inspect/<id>`) and an API
 * Explorer operation opened with the id in its path (#1223).
 *
 * One pattern for every surface that takes a pasted id: the command
 * palette's fallthrough, the inspect route and the Explorer's `?id=`. Each
 * id PayPal hands out (an order, capture, subscription, invoice, payout,
 * dispute or webhook event id) is letters, digits, `-` and `_`, so a value
 * with anything else, a `/` or `..` above all, is refused before any store
 * is asked about it. 128 is twice the longest id the request log stores
 * (lib/request-correlation.ts caps that at 64), so no real id is refused
 * for its length.
 *
 * Pure and dependency-free: the palette and the Explorer are client
 * components, and the route is a server one.
 */

export const INSPECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Whether a value is shaped like an id the inspector will look up. */
export function isInspectableId(value: string): boolean {
  return INSPECT_ID_PATTERN.test(value);
}

/** The object inspector for one id. */
export function inspectHref(id: string): string {
  return `/dashboard/inspect/${encodeURIComponent(id)}`;
}

/** The query parameter the API Explorer fills an operation's path id from. */
export const EXPLORER_ID_PARAM = "id";

/**
 * The API Explorer with `operationId` open and `id` in its one path
 * parameter. Only the id travels: a body or a header can carry customer
 * data, so neither is ever put in a URL (app/dashboard/explorer/page.tsx).
 */
export function explorerOperationHref(operationId: string, id: string): string {
  const query = new URLSearchParams({
    op: operationId,
    [EXPLORER_ID_PARAM]: id,
  });
  return `/dashboard/explorer?${query}`;
}
