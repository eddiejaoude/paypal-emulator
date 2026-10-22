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

function forwardingTo(target: string): string {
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
  const label = within(container).getByText("Forwarding to");
  return label.nextElementSibling?.textContent ?? "";
}

describe("TunnelDetails forwarding target", () => {
  it("names the default target and the webhook route", () => {
    expect(forwardingTo("http://127.0.0.1:2999")).toBe(
      "http://127.0.0.1:2999/api/webhooks/paypal",
    );
  });

  it("names a target on another port, never the 2999 default", () => {
    const shown = forwardingTo("http://127.0.0.1:3999");
    expect(shown).toBe("http://127.0.0.1:3999/api/webhooks/paypal");
    expect(shown).not.toContain("2999");
  });
});
