/**
 * The relay popovers (components/layout/header): what `TunnelDetails` and
 * `PollingDetails` tell a reader about the relay they are looking at.
 *
 * The "Forwarding to" line used to be the literal `localhost:2999`, true only
 * while the tunnel's own target (lib/tunnel.ts) happened to be the same port.
 * It now renders the target the server passes down, so it cannot name a port
 * the tunnel is not forwarding to (#1020).
 *
 * An auto-sync that failed on PayPal's side (no answer, or a 5xx) links
 * PayPal's sandbox status page after the failure sentence, in both popovers,
 * and one that failed for any other reason does not (#1033).
 */
import { describe, expect, it } from "vitest";
import { render, within } from "@testing-library/react";
import { TunnelDetails } from "@/components/layout/header/tunnel-popovers";
import { PollingDetails } from "@/components/layout/header/poll-popovers";
import type { PollerState } from "@/lib/poller";

function renderDetails(
  target: string,
  sync: { syncError: string | null; syncStatusLink: boolean } = {
    syncError: null,
    syncStatusLink: false,
  },
) {
  const { container } = render(
    <TunnelDetails
      url="https://e2e-sample.trycloudflare.com"
      target={target}
      webhookId={null}
      webhookError={null}
      syncError={sync.syncError}
      syncStatusLink={sync.syncStatusLink}
      isPending={false}
      onClose={() => {}}
      onStop={() => {}}
    />,
  );
  return within(container);
}

/** A running relay with nothing to report about its own polling. */
const POLLING: PollerState = {
  active: true,
  intervalMs: 30_000,
  lastPollAt: null,
  lastError: null,
  consecutiveFailures: 0,
  backoffMs: 0,
  eventsSeen: 0,
  eventsForwarded: 0,
};

function renderPolling(sync: {
  syncError: string | null;
  syncStatusLink: boolean;
}) {
  const { container } = render(
    <PollingDetails
      polling={POLLING}
      syncError={sync.syncError}
      syncStatusLink={sync.syncStatusLink}
      isPending={false}
      onClose={() => {}}
      onStop={() => {}}
    />,
  );
  return within(container);
}

describe("TunnelDetails forwarding target", () => {
  it.each([
    ["http://127.0.0.1:2999", "http://127.0.0.1:3999"],
    ["http://127.0.0.1:3999", "http://127.0.0.1:2999"],
  ])(
    "names the target it is given (%s), never another port (%s)",
    (target, other) => {
      const view = renderDetails(target);
      expect(view.getByText(`${target}/api/webhooks/paypal`)).toBeTruthy();
      expect(view.queryByText(`${other}/api/webhooks/paypal`)).toBeNull();
    },
  );
});

describe("the auto-sync failure links PayPal's sandbox status page (#1033)", () => {
  const STATUS_LINK = "PayPal sandbox status (opens in a new tab)";
  const TIMEOUT =
    "PayPal GET /v1/billing/plans failed (network): The operation was aborted due to timeout";
  const views = {
    tunnel: (sync: { syncError: string | null; syncStatusLink: boolean }) =>
      renderDetails("http://127.0.0.1:2999", sync),
    polling: renderPolling,
  };

  it.each(Object.entries(views))(
    "%s: after the failure sentence, in a new tab, when PayPal's side failed",
    (_, view) => {
      const popover = view({ syncError: TIMEOUT, syncStatusLink: true });

      const sentence = popover.getByText(/^Auto-sync failed:/);
      const link = within(sentence).getByRole("link", { name: STATUS_LINK });
      expect(link.getAttribute("href")).toBe(
        "https://www.paypal-status.com/product/sandbox",
      );
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    },
  );

  it.each(Object.entries(views))(
    "%s boundary: no link for a failure that is not PayPal's side, such as the Transaction Search 403",
    (_, view) => {
      const popover = view({
        syncError:
          "PayPal refused Transaction Search for this app (403), so Studio could not read its transactions",
        syncStatusLink: false,
      });

      expect(popover.getByText(/^Auto-sync failed:/)).toBeTruthy();
      expect(popover.queryByRole("link", { name: STATUS_LINK })).toBeNull();
    },
  );

  it.each(Object.entries(views))(
    "%s boundary: no sentence and no link when the auto-sync landed",
    (_, view) => {
      const popover = view({ syncError: null, syncStatusLink: false });

      expect(popover.queryByText(/^Auto-sync failed:/)).toBeNull();
      expect(popover.queryByRole("link", { name: STATUS_LINK })).toBeNull();
    },
  );
});
