import { NextResponse } from "next/server";
import { markActivitySeen } from "@/lib/activity-store";
import { forbiddenLocalControl } from "@/lib/request-origin";

/**
 * POST /api/paypal-emulator/activity/seen — move the activity watermark to now.
 *
 * Called by the Activity page on mount, and again on every `paypal:synced`
 * while that page is open and visible: the feed counts activity the developer
 * initiated themselves, so a badge saying "3 new" about rows they are looking
 * at would be nonsense (#146).
 *
 * A route handler rather than work inside the page's render: marking as seen
 * is a WRITE caused by a visit, and a Server Component render must not have
 * side effects. It also clears the rail's badge without a router.refresh()
 * round trip — the client dispatches `paypal:activity-seen` and the rail
 * re-reads the feed it already listens for.
 *
 * Behind both local gates (`forbiddenLocalControl`): CORS does not stop a
 * cross-origin `fetch(..., { mode: "no-cors" })` from ARRIVING, so without
 * the Origin half a page the developer happened to visit could clear their
 * badge (#174), and without the Host half this write would rest on proxy.ts
 * alone to stay off the tunnel (#858).
 */
export async function POST(req: Request): Promise<Response> {
  const forbidden = forbiddenLocalControl(req, "activity feed");
  if (forbidden) return forbidden;

  try {
    await markActivitySeen();
    return NextResponse.json({ ok: true });
  } catch {
    // A watermark that could not be written is a stale badge, not a broken
    // page: the caller has already rendered the feed.
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
