/**
 * GET /api/health/example-store (#1030): whether the bundled storefront
 * answers, for the sidebar's "not running" line.
 *
 * @route /api/health/example-store
 *
 * Any answer at the store's origin means it is up, a refused or hanging dial
 * means it is not, and the check is refused to anything that did not come
 * from this machine. The network is stubbed: nothing here dials port 2998.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/health/example-store/route";
import { EXAMPLE_STORE_URL } from "@/lib/journey-model";
import { loopbackRequest } from "../support/loopback-request";
import { at } from "../support/at";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function check(): Promise<{ status: number; body: unknown }> {
  const res = await GET(loopbackRequest("/api/health/example-store"));
  return { status: res.status, body: await res.json() };
}

describe("GET /api/health/example-store", () => {
  it("reports the store running when its origin answers, even with a 404", async () => {
    const probe = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("not found", { status: 404 }));

    expect(await check()).toEqual({ status: 200, body: { reachable: true } });
    expect(at(probe.mock.calls, 0)[0]).toBe(EXAMPLE_STORE_URL);
  });

  it("reports the store stopped when the connection is refused", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") }),
    );

    expect(await check()).toEqual({ status: 200, body: { reachable: false } });
  });

  it("gives up on a store that never answers after two seconds", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
    );

    const pending = check();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(await pending).toEqual({ status: 200, body: { reachable: false } });
  });

  it("refuses a tunneled request without dialling anything", async () => {
    const probe = vi.spyOn(globalThis, "fetch");
    const res = await GET(
      new Request("http://localhost:2999/api/health/example-store", {
        headers: { host: "friendly-turtle-runs.trycloudflare.com" },
      }),
    );

    expect(res.status).toBe(403);
    expect(probe).not.toHaveBeenCalled();
  });
});
