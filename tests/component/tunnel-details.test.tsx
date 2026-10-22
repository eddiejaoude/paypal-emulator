/**
 * `TunnelDetails` (components/layout/header/tunnel-popovers.tsx): the
 * "Forwarding to" line names the origin the tunnel actually dials.
 *
 * The line used to be the literal `localhost:2999`, true only while the
 * tunnel's own target (lib/tunnel.ts) happened to be the same port. It now
 * renders the target the server passes down, so it cannot name a port the
 * tunnel is not forwarding to (#1020).
 */
import { describe, expect, it } from "vitest";
import { render, within } from "@testing-library/react";
import { TunnelDetails } from "@/components/layout/header/tunnel-popovers";

function renderDetails(target: string) {
  const { container } = render(
    <TunnelDetails
      url="https://e2e-sample.trycloudflare.com"
      target={target}
      webhookId={null}
      webhookError={null}
      syncError={null}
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
