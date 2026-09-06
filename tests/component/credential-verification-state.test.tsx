/**
 * The two client surfaces that render a profile's verification state, and the
 * combination that used to be impossible: `lastTestOk: false` WITH a
 * `lastTestedAt`.
 *
 * `lastTestedAt` / `lastTestOk` were written only by the insert inside
 * `saveCredentialProfile`, which always set them together as
 * `{ ok: true, <now> }`. So a timestamp implied success, the "failed" branch
 * on the profile row and the "Failed" branch on the Settings status card were
 * unreachable, and a secret rotated at PayPal after the save kept a green
 * "verified" while every real call 401'd. `recordCredentialTest` now records
 * both outcomes, which makes those branches live code.
 *
 * The sidebar badge is asserted in the same file deliberately: it answers the
 * same question from the same two fields, one screen away, and a green rail
 * beside a red card is the version of this bug a developer would trust the
 * wrong half of. The Settings status card is a Server Component and is proved
 * end to end in e2e/setup.spec.ts, against a real rotated-secret exchange.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { CredentialsSection } from "@/components/dashboard/settings-credentials";
import { Sidebar } from "@/components/layout/sidebar";
import { ToastProvider } from "@/components/ui/toast";
import { NavDrawerProvider } from "@/components/layout/nav-drawer";
import type { CredentialState } from "@/components/layout/sidebar";
import type { CredentialProfileSummary } from "@/lib/credential-profiles";

/**
 * The rail, inside the two providers the dashboard layout mounts around it:
 * the toast host its environment toggle reports through, and the drawer
 * context the mobile copy of the panel shares with the header's menu button.
 * Both throw rather than degrade, which is the contract those hooks want.
 */
function renderSidebar(credentialState: CredentialState) {
  render(
    <ToastProvider>
      <NavDrawerProvider>
        <Sidebar
          environment="sandbox"
          credentialState={credentialState}
          activeProfileLabel="Marketplace"
        />
      </NavDrawerProvider>
    </ToastProvider>,
  );
}

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/settings",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/app/actions/credentials", () => ({
  dismissLegacyImport: vi.fn(),
  removeCredentialProfile: vi.fn(),
  switchCredentialProfile: vi.fn(),
  testCredentials: vi.fn(),
}));
vi.mock("@/app/actions/sync", () => ({
  loadMockData: vi.fn(),
  switchToSandbox: vi.fn(),
}));

const TESTED_AT = "2026-09-06T12:34:56.000Z";

/** A stored sandbox app, in the shape the UI actually receives. */
function profile(
  overrides: Partial<CredentialProfileSummary> = {},
): CredentialProfileSummary {
  return {
    id: "marketplace",
    label: "Marketplace",
    maskedClientId: "AeXamp••••••••7890",
    active: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    appId: "APP-80W284485P519543T",
    lastTestedAt: null,
    lastTestOk: false,
    notes: null,
    accountEmail: null,
    ...overrides,
  };
}

/** The Settings profile row for the one active profile. */
function renderRow(summary: CredentialProfileSummary) {
  render(
    <CredentialsSection
      profiles={[summary]}
      exchanges={[]}
      legacyImportPending={false}
      mode="sandbox"
    />,
  );
  return screen
    .getByTestId("credential-profiles")
    .querySelector<HTMLElement>('[data-profile-id="marketplace"]')!;
}

describe("a profile whose secret stopped working", () => {
  it("reads failed, with the date, once a refused test has been recorded", () => {
    const row = renderRow(
      profile({ lastTestedAt: TESTED_AT, lastTestOk: false }),
    );

    // The branch nothing could reach before: a timestamp no longer implies
    // success, so the row states the failure rather than the freshness.
    expect(row.textContent).toContain("failed");
    expect(row.textContent).not.toContain("yes");
    expect(row.textContent).not.toContain("never");

    // Red, not green — and not the amber "never" wears either. Since the row
    // renders the shared identity block (#274 phase 4) the three states get
    // three tones, because a refused pair and an untested one are not the
    // same news: one cannot serve a call, the other simply has not been asked.
    const verified = [...row.querySelectorAll("dd")].find((dd) =>
      dd.textContent?.startsWith("failed"),
    );
    expect(verified?.className).toContain("text-red-400");
    expect(verified?.className).not.toContain("text-green-400");
    expect(verified?.className).not.toContain("text-amber-400");

    // The app the pair belongs to is still named: a refused exchange carries
    // no `app_id`, and dropping it would lose the one identity that says
    // WHICH app just stopped authenticating.
    expect(row.textContent).toContain("APP-80W284485P519543T");
  });

  it("is distinguishable from one that has simply never been tested", () => {
    const row = renderRow(profile({ lastTestedAt: null, lastTestOk: false }));

    // "never" is the legacy-import state, and it means something different:
    // unproven, not proven-bad. Collapsing the two is what a single
    // `lastTestOk` boolean would do.
    expect(row.textContent).toContain("never");
    expect(row.textContent).not.toContain("failed");
    // Amber: unproven, and visibly not the red a refusal earns.
    const verified = [...row.querySelectorAll("dd")].find(
      (dd) => dd.textContent === "never",
    );
    expect(verified?.className).toContain("text-amber-400");
  });

  it("still reads yes when the last test succeeded", () => {
    const row = renderRow(
      profile({ lastTestedAt: TESTED_AT, lastTestOk: true }),
    );

    expect(row.textContent).toContain("yes");
    expect(row.textContent).not.toContain("failed");
    const verified = [...row.querySelectorAll("dd")].find((dd) =>
      dd.textContent?.startsWith("yes"),
    );
    expect(verified?.className).toContain("text-green-400");
  });
});

describe("the sidebar badge agrees with the row", () => {
  it("shows sandbox ? and says to run the test when the profile is not verified", () => {
    renderSidebar("unverified");

    // One badge per rendered rail; the drawer copy mounts the same panel.
    const badges = screen.getAllByText("sandbox ?");
    expect(badges.length).toBeGreaterThan(0);
    expect(screen.queryByText("sandbox ✓")).toBeNull();

    // The tooltip names the profile and the fix, and the fix is a place that
    // exists in this phase — not the header "+" that arrives in Phase 4.
    const link = badges[0]!.closest("a");
    expect(link?.getAttribute("title")).toBe(
      'Authenticating as "Marketplace", never verified. Run Test credentials in Settings.',
    );
  });

  it("shows sandbox ✓ only when the active profile really is verified", () => {
    renderSidebar("verified");

    expect(screen.getAllByText("sandbox ✓").length).toBeGreaterThan(0);
    expect(screen.queryByText("sandbox ?")).toBeNull();
  });
});
