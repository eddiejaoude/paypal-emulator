/**
 * The Health page's "Recent webhook deliveries" check on a forward nothing
 * answered (#1181).
 *
 * A newcomer fires a webhook before their app is running: the forward gets
 * no answer at all. That is not the handler rejecting it, so the check warns,
 * names the forward target's host and links to the target, and only an HTTP
 * answer that is not 2xx fails it. Asserted through getHealthChecks, the
 * function the page and the sidebar badge read.
 */
import { describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { FORWARD_TARGET_HREF } from "@/lib/mode-copy";
import type { HealthCheck } from "@/types";

tempDataDir("health-recent-deliveries", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The offline branch measures the emulator with a real token request; answer
// it here so nothing leaves the process.
vi.spyOn(globalThis, "fetch").mockImplementation(
  async () => new Response("{}", { status: 200 }),
);

// Deferred: the stores read the data dir tempDataDir() just pointed at.
const { getHealthChecks } = await import("@/lib/paypal");
const { addAttempt, addEvent } = await import("@/lib/webhook-store");
const { FORWARD_URL_KEY, setConfig } = await import("@/lib/state-store");

let clock = 0;

/** One real delivery, then each attempt as the forward path records it. */
async function deliver(
  id: string,
  statuses: readonly (number | null)[],
): Promise<void> {
  clock += 1;
  const at = new Date(Date.UTC(2026, 9, 1, 12, 0, clock)).toISOString();
  await addEvent({
    id,
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: at,
    forwarded: false,
    attempts: [],
    headers: {},
    rawBody: JSON.stringify({
      id: `WH-EVT-${id}`,
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: { id: `CAP-${id}` },
    }),
    origin: "local",
  });
  for (const status of statuses) {
    await addAttempt(id, {
      timestamp: at,
      targetUrl: "http://localhost:3001/api/webhooks/paypal",
      status,
      latencyMs: 5,
      ...(status === null
        ? { error: "connect ECONNREFUSED 127.0.0.1:3001" }
        : {}),
      trigger: "delivery",
    });
  }
}

async function deliveriesCheck(): Promise<HealthCheck> {
  const check = (await getHealthChecks()).find(
    (c) => c.id === "webhook-delivery",
  );
  if (!check) throw new Error("no webhook-delivery check");
  return check;
}

describe("the recent webhook deliveries check", () => {
  it("warns rather than fails when nothing answered, with no target to name", async () => {
    await deliver("WH-MOCK-1", [null]);

    const check = await deliveriesCheck();

    expect(check.status).toBe("warn");
    expect(check.detail).toBe(
      "1 of 1 forwarded events got no answer from your forward target. Nothing answered at the forward target: start your app, then retry the delivery.",
    );
    expect(check.detail).not.toContain("rejected by your handler");
    expect(check.fixUrl).toBe(FORWARD_TARGET_HREF);
    expect(check.description).toContain("got no answer");
    expect(check.description).not.toContain("rejected by your handler");
  });

  it("names the forward target's host once one is set", async () => {
    await setConfig(
      FORWARD_URL_KEY,
      "http://localhost:3001/api/webhooks/paypal",
    );
    await deliver("WH-MOCK-2", [500, null]);

    const check = await deliveriesCheck();

    // The 500 was answered, then the retry got nothing: no answer wins.
    expect(check.status).toBe("warn");
    expect(check.detail).toContain(
      "2 of 2 forwarded events got no answer from localhost:3001.",
    );
    expect(check.detail).not.toContain("rejected by your handler");
  });

  it("names what the handler accepted beside what got no answer", async () => {
    await deliver("WH-MOCK-4", [200]);

    const check = await deliveriesCheck();

    // Something did answer, so "nothing answered" would be false, and the
    // Overview card over the same rows reads 100% of 1 answered.
    expect(check.status).toBe("warn");
    expect(check.detail).toBe(
      "2 of 3 forwarded events got no answer from localhost:3001 · your handler accepted the other 1. Start your app, then retry the unanswered deliveries.",
    );
    expect(check.detail).not.toContain("Nothing answered");
    expect(check.fixUrl).toBe(FORWARD_TARGET_HREF);
  });

  it("fails once the handler answers with a rejection, and names both", async () => {
    await deliver("WH-MOCK-3", [null, 500]);

    const check = await deliveriesCheck();

    expect(check.status).toBe("fail");
    expect(check.detail).toBe(
      "1 rejected by your handler · 2 got no answer · 50% of answered deliveries accepted",
    );
    expect(check.fixUrl).toBe("/dashboard/webhooks");
  });
});
