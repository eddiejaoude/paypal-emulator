/**
 * The live stream's catch-up on connect (#1067), link by link.
 *
 * A tab's EventSource connects only after its page has rendered and
 * hydrated, so a change announced in that gap reached no tab and the open
 * page never re-read it. The chain that closes the gap:
 *
 *   lib/event-bus.ts   `liveVersion()` moves on every refresh-worthy emit
 *   proxy.ts           stamps it on a dashboard request before rendering
 *   stream route       compares the page's `?since=` on connect and sends
 *                      the refresh frame the tab missed
 *
 * The browser half (the header opening `streamUrl(since)`) is proven end to
 * end in e2e/activity.spec.ts, with the stream held back past an ingest.
 */
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";

import {
  eventBus,
  LIVE_VERSION_HEADER,
  liveVersion,
  REFRESH_UI,
  STUDIO_TRANSFER,
  WEBHOOK_RECEIVED,
} from "@/lib/event-bus";
import { streamUrl } from "@/lib/studio-stream";
import { GET } from "@/app/api/studio/stream/route";
import { proxy } from "@/proxy";
import { loopbackRequest } from "../support/loopback-request";

/** A transfer frame: something to read that is never a refresh. */
const TRANSFER = { kind: "sync", direction: "inbound", outcome: "ok" } as const;
const TRANSFER_FRAME = `event: transfer\ndata: ${JSON.stringify(TRANSFER)}\n\n`;
const REFRESH_FRAME = "data: webhook\n\n";

/**
 * Connect at `path`, read ": connected", then emit a transfer and return
 * every frame up to and including it: whatever the route queued on connect
 * sits in front of the transfer.
 */
async function framesOnConnect(path: string): Promise<string[]> {
  const res = await GET(loopbackRequest(path));
  if (!res.body) throw new Error(`${path} answered with no stream`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  expect(decoder.decode((await reader.read()).value)).toBe(": connected\n\n");

  eventBus.emit(STUDIO_TRANSFER, TRANSFER);
  const frames: string[] = [];
  for (;;) {
    const frame = decoder.decode((await reader.read()).value);
    frames.push(frame);
    if (frame === TRANSFER_FRAME) break;
  }
  await reader.cancel();
  return frames;
}

describe("liveVersion()", () => {
  it.each([
    ["WEBHOOK_RECEIVED", WEBHOOK_RECEIVED],
    ["REFRESH_UI", REFRESH_UI],
  ])("moves on %s, the events that send a refresh frame", (_name, event) => {
    const before = liveVersion();
    eventBus.emit(event);
    expect(liveVersion()).not.toBe(before);
  });

  it("does not move on STUDIO_TRANSFER, which changes nothing a page renders", () => {
    const before = liveVersion();
    eventBus.emit(STUDIO_TRANSFER, TRANSFER);
    expect(liveVersion()).toBe(before);
  });

  it("does not move without an emit: two reads in a row agree", () => {
    expect(liveVersion()).toBe(liveVersion());
  });
});

describe("GET /api/studio/stream catch-up", () => {
  it("sends the missed refresh first when the page's version is stale", async () => {
    const since = liveVersion();
    eventBus.emit(WEBHOOK_RECEIVED); // landed before the tab was listening
    expect(await framesOnConnect(streamUrl(since))).toEqual([
      REFRESH_FRAME,
      TRANSFER_FRAME,
    ]);
  });

  it("sends nothing extra when nothing changed since the page rendered", async () => {
    expect(await framesOnConnect(streamUrl(liveVersion()))).toEqual([
      TRANSFER_FRAME,
    ]);
  });

  it.each([
    ["an empty version (the proxy did not stamp)", ""],
    ["another server process's version", "another-boot.0"],
  ])("treats %s as stale", async (_name, since) => {
    expect(await framesOnConnect(streamUrl(since))).toEqual([
      REFRESH_FRAME,
      TRANSFER_FRAME,
    ]);
  });

  it("sends no catch-up to a request with no `since`, which has no render to compare", async () => {
    eventBus.emit(REFRESH_UI);
    expect(await framesOnConnect("/api/studio/stream")).toEqual([
      TRANSFER_FRAME,
    ]);
  });
});

describe("proxy: the live version on a dashboard request", () => {
  /** What the route will read: Next forwards overridden request headers. */
  const stamped = (res: Response) =>
    res.headers.get(`x-middleware-request-${LIVE_VERSION_HEADER}`);

  const local = (path: string, headers: Record<string, string> = {}) =>
    new NextRequest(`http://localhost:2999${path}`, {
      headers: { host: "localhost:2999", ...headers },
    });

  it.each(["/dashboard", "/dashboard/activity", "/dashboard/payments/ORD-1"])(
    "stamps the current version on %s",
    (path) => {
      expect(stamped(proxy(local(path)))).toBe(liveVersion());
    },
  );

  it("replaces a version the browser sent with its own", () => {
    const res = proxy(
      local("/dashboard/activity", { [LIVE_VERSION_HEADER]: "forged.0" }),
    );
    expect(stamped(res)).toBe(liveVersion());
  });

  it.each(["/", "/dashboards", "/api/studio/stream", "/docs"])(
    "leaves %s unstamped: only the dashboard layout reads it",
    (path) => {
      const res = proxy(local(path));
      expect(res.headers.get("x-middleware-next")).toBe("1");
      expect(stamped(res)).toBeNull();
    },
  );

  it("stamps nothing on a tunnelled dashboard request, which is refused", () => {
    const res = proxy(
      new NextRequest("https://abc.trycloudflare.com/dashboard", {
        headers: { host: "abc.trycloudflare.com" },
      }),
    );
    expect(res.status).toBe(404);
    expect(stamped(res)).toBeNull();
  });
});
