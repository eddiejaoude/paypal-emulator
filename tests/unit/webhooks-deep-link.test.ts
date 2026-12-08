/**
 * The Webhooks page's `?event=` read (#923).
 *
 * The page reads a deep-linked event with everything else it reads, so a
 * failure of that one read must not become the page's failure: before the
 * read moved to the server, the drawer fetched the event and turned a throw
 * into "This event could not be loaded" with the feed still on screen. A
 * repeated `?event=` arrives as an array, which a SQL bind rejects, so the
 * page keeps one value. What the page hands the client is read off the
 * element it returns, which is where the drawer's seed comes from.
 */
import { describe, expect, it, vi } from "vitest";
import type { ComponentProps, ReactElement } from "react";
import type * as WebhookActions from "@/app/actions/webhook";
import { getWebhookEventDetail } from "@/app/actions/webhook";
import WebhooksPage from "@/app/dashboard/webhooks/page";
import type { WebhooksClient } from "@/components/dashboard/webhooks";
import { SAMPLE_EVENTS } from "@/lib/sample-ids";
import { tempDataDir } from "../support/temp-data-dir";
import { printed } from "../support/printed";

tempDataDir("webhooks-deep-link", {
  environment: "offline",
  credentials: false,
});

// The real read, wrapped so one test can make it throw.
vi.mock("@/app/actions/webhook", async (importOriginal) => {
  const actual = await importOriginal<typeof WebhookActions>();
  return {
    ...actual,
    getWebhookEventDetail: vi.fn(actual.getWebhookEventDetail),
  };
});

type EventParam = string | string[] | undefined;

/** The props the page hands the client root for `?event=<event>`. */
async function renderPage(
  event: EventParam,
): Promise<ComponentProps<typeof WebhooksClient>> {
  const element = (await WebhooksPage({
    searchParams: Promise.resolve({ event }),
  })) as ReactElement<ComponentProps<typeof WebhooksClient>>;
  return element.props;
}

const detail = vi.mocked(getWebhookEventDetail);
const SEEDED = SAMPLE_EVENTS.captureCompleted;

describe("the ?event= deep link", () => {
  it.each<{ name: string; event: EventParam }>([
    { name: "one id", event: SEEDED },
    {
      name: "a repeated parameter, first value wins",
      event: [SEEDED, "WH-NOT-STORED"],
    },
    { name: "surrounding whitespace", event: `  ${SEEDED} ` },
  ])("hands the drawer the stored event for $name", async ({ event }) => {
    const props = await renderPage(event);

    expect(props.initialEventId).toBe(SEEDED);
    expect(props.initialEvent?.id).toBe(SEEDED);
  });

  it("hands the drawer null for an id that names no event", async () => {
    const props = await renderPage("WH-NOT-STORED");

    expect(props.initialEventId).toBe("WH-NOT-STORED");
    expect(props.initialEvent).toBeNull();
  });

  it.each<{ name: string; event: EventParam }>([
    { name: "no parameter", event: undefined },
    { name: "an empty value", event: "" },
    { name: "a blank value", event: "   " },
    { name: "an empty first repeated value", event: ["", SEEDED] },
  ])("opens no drawer and reads nothing for $name", async ({ event }) => {
    detail.mockClear();
    const props = await renderPage(event);

    expect(props.initialEventId).toBeNull();
    expect(props.initialEvent).toBeUndefined();
    expect(detail).not.toHaveBeenCalled();
  });

  it("renders the page with the drawer's could-not-load state when the read throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    detail.mockRejectedValueOnce(new Error("SQLITE_BUSY: database is locked"));
    try {
      const props = await renderPage(SEEDED);

      // The feed still renders, and the drawer opens on `null`, which it
      // shows as "This event could not be loaded".
      expect(props.events.length).toBeGreaterThan(0);
      expect(props.initialEventId).toBe(SEEDED);
      expect(props.initialEvent).toBeNull();
      expect(warn).toHaveBeenCalledOnce();
      const call = warn.mock.calls[0] ?? [];
      expect(printed(call)).toContain(SEEDED);
      expect(call.at(-1)).toBeInstanceOf(Error);
    } finally {
      warn.mockRestore();
    }
  });
});
