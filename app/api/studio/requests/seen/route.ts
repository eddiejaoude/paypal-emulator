import { NextResponse } from "next/server";
import { markRequestsSeen } from "@/lib/api-log-store";
import { forbiddenOrigin } from "@/lib/request-origin";

/**
 * POST /api/studio/requests/seen — move the API Requests watermark to now.
 *
 * The sibling of /api/studio/activity/seen, and deliberately its own key:
 * the two rails badges count different feeds, so opening one page must not
 * swallow what arrived for the other. Called by the API Requests page on
 * mount, and again on every `paypal:synced` while that page is open and
 * visible, because exchanges recorded while the developer is looking at the
 * table are not unseen.
 *
 * A route handler rather than work inside the page's render: marking as seen
 * is a WRITE caused by a visit, and a Server Component render must not have
 * side effects. It also clears the rail's badge without a router.refresh()
 * round trip — the client dispatches `paypal:requests-seen` and the rail
 * re-reads the feed answer it already listens for.
 *
 * Origin-gated like every other unauthenticated mutating surface: CORS does
 * not stop a cross-origin `fetch(..., { mode: "no-cors" })` from ARRIVING, so
 * without this a page the developer happened to visit could clear their badge
 * (#174).
 */
export async function POST(req: Request): Promise<Response> {
  const forbidden = forbiddenOrigin(req, "API requests feed");
  if (forbidden) return forbidden;

  try {
    await markRequestsSeen();
    return NextResponse.json({ ok: true });
  } catch {
    // A watermark that could not be written is a stale badge, not a broken
    // page: the caller has already rendered the recorded requests.
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
