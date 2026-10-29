/**
 * The three surfaces that report whether the active sandbox app's credentials
 * work — the header chip, the rail's badge and the Settings profile card — and
 * the one table all three read.
 *
 * Two bugs live behind this file.
 *
 * The first is the data one: `lastTestedAt` / `lastTestOk` were written only
 * by the insert inside `saveCredentialProfile`, which always set them together
 * as `{ ok: true, <now> }`. So a timestamp implied success, the "failed"
 * branches were unreachable, and a secret rotated at PayPal after the save
 * kept a green "verified" while every real call 401'd. `recordCredentialTest`
 * now records both outcomes, which makes `lastTestOk: false` WITH a
 * `lastTestedAt` a state the UI actually meets.
 *
 * The second is the one this file mainly exists for. Sharing a component was
 * not enough: the rail derived its badge from `lastTestOk` alone and knew only
 * `verified | unverified | none`, so with a REFUSED profile active the header
 * said ✗ in red and the rail said `sandbox ?` in amber at the same instant,
 * under a tooltip telling the developer to run the test that had just failed.
 * Every assertion below therefore reads its expected glyph, word, label and
 * colour out of VERIFICATION_PRESENTATION rather than retyping it: a surface
 * that goes back to deriving its own answer disagrees with the table and fails
 * here, whichever way round the drift happens.
 *
 * The Settings status card (the Test credentials result) is a Server Component
 * and is proved end to end in e2e/setup.spec.ts, against a real rotated-secret
 * exchange.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { CredentialsSection } from "@/components/dashboard/settings-credentials";
import { SandboxSwitcher } from "@/components/layout/header/sandbox-switcher";
import { Sidebar } from "@/components/layout/sidebar";
import { ToastProvider } from "@/components/ui/toast";
import { NavDrawerProvider } from "@/components/layout/nav-drawer";
import { NavigationProgressProvider } from "@/components/layout/navigation-progress";
import {
  profileVerification,
  VERIFICATION_PRESENTATION,
  VERIFICATION_TONE,
  type ProfileVerification,
} from "@/components/dashboard/credential-profile-identity";
import type { CredentialProfileSummary } from "@/lib/credential-profiles";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/settings",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/app/actions/credentials", () => ({
  removeCredentialProfile: vi.fn(),
  saveCredentialProfile: vi.fn(),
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
    <CredentialsSection profiles={[summary]} exchanges={[]} mode="sandbox" />,
  );
  return screen
    .getByTestId("credential-profiles")
    .querySelector<HTMLElement>('[data-profile-id="marketplace"]')!;
}

/**
 * The rail, inside the two providers the dashboard layout mounts around it:
 * the toast host its environment toggle reports through, and the drawer
 * context the mobile copy of the panel shares with the header's menu button.
 * Both throw rather than degrade, which is the contract those hooks want.
 *
 * The state is passed the way `app/dashboard/layout.tsx` passes it — straight
 * out of `profileVerification` — so a test cannot accidentally assert a state
 * the layout can no longer produce.
 */
function renderSidebar(summary: CredentialProfileSummary | null) {
  render(
    <ToastProvider>
      <NavDrawerProvider>
        <NavigationProgressProvider>
          <Sidebar
            environment="sandbox"
            credentialState={profileVerification(summary)}
            activeProfileLabel={summary?.label ?? null}
            healthContextKey={`sandbox:${summary?.id ?? "none"}:${summary?.lastTestedAt ?? "never"}`}
          />
        </NavigationProgressProvider>
      </NavDrawerProvider>
    </ToastProvider>,
  );
  // One rail per viewport: the desktop aside and the drawer copy render the
  // same panel, so the badge exists twice and both must say the same thing.
  return screen
    .getAllByRole("link", { name: /^Settings/ })
    .map((link) => within(link).getByText(/^(sandbox |no sandbox)/));
}

/**
 * The header chip face, which is the switcher's own trigger button. Inside a
 * toast host: a switch that fails after the menu has closed reports there
 * rather than into a menu nobody is looking at, so the switcher asks for one.
 */
function renderChip(summary: CredentialProfileSummary | null) {
  render(
    <ToastProvider>
      <SandboxSwitcher
        profiles={summary ? [summary] : []}
        offline={false}
        offlinePinned={false}
      />
    </ToastProvider>,
  );
  return screen.getByRole("button", { name: /^Sandbox app:/ });
}

/** One profile per state, plus the state the table calls `none`. */
const CASES: {
  state: ProfileVerification;
  summary: CredentialProfileSummary;
  /** What the identity block's `Verified` row says in words. */
  rowText: string;
}[] = [
  {
    state: "verified",
    summary: profile({ lastTestedAt: TESTED_AT, lastTestOk: true }),
    rowText: "yes",
  },
  {
    state: "never",
    summary: profile({ lastTestedAt: null, lastTestOk: false }),
    rowText: "never",
  },
  {
    state: "failed",
    summary: profile({ lastTestedAt: TESTED_AT, lastTestOk: false }),
    rowText: "failed",
  },
];

/** Every glyph and word the table knows, to prove a surface shows only one. */
const ALL_STATES = Object.keys(VERIFICATION_PRESENTATION) as (
  ProfileVerification | "none"
)[];

describe("profileVerification is the only reader of the two test fields", () => {
  it.each(CASES)("maps $state from lastTestedAt and lastTestOk", (c) => {
    expect(profileVerification(c.summary)).toBe(c.state);
  });

  it("answers none for no active profile at all", () => {
    // The layout no longer counts profiles: nothing stored and nothing ACTIVE
    // are one badge, decided here so neither caller has a null branch.
    expect(profileVerification(null)).toBe("none");
    expect(profileVerification(undefined)).toBe("none");
  });
});

describe("the rail badge reads the shared table", () => {
  it.each(CASES)("shows the $state label and colour", (c) => {
    const badges = renderSidebar(c.summary);
    const { badgeLabel, badgeClass } = VERIFICATION_PRESENTATION[c.state];

    expect(badges.length).toBeGreaterThan(0);
    for (const badge of badges) {
      expect(badge.textContent).toBe(badgeLabel);
      // The class string, not a colour word: the rail used to keep its own
      // CREDENTIAL_BADGE_CLASS map, and this is what caught the copy.
      expect(badge.className).toContain(badgeClass);
    }

    // And no other state's label is on screen at the same time.
    for (const other of ALL_STATES.filter((s) => s !== c.state)) {
      expect(
        screen.queryAllByText(VERIFICATION_PRESENTATION[other].badgeLabel),
      ).toHaveLength(0);
    }
  });

  it.each(CASES)(
    "names the $state profile and its state in the tooltip",
    (c) => {
      const badges = renderSidebar(c.summary);
      const title = badges[0]!.closest("a")!.getAttribute("title")!;

      expect(title).toContain('"Marketplace"');
      expect(title).toContain(VERIFICATION_PRESENTATION[c.state].word);
    },
  );

  it("never calls a refused profile unverified", () => {
    // The exact sentence the rail used to show for a profile PayPal had
    // REFUSED: it was tested, so "never verified" was a lie, and "run Test
    // credentials" was advice to repeat the test that had just failed.
    const badges = renderSidebar(
      profile({ lastTestedAt: TESTED_AT, lastTestOk: false }),
    );
    const title = badges[0]!.closest("a")!.getAttribute("title")!;

    expect(title).not.toContain("never verified");
    expect(title).toContain("refused by PayPal");
    expect(badges[0]!.textContent).toBe("sandbox ✗");
  });

  it("stays neutral with nothing stored", () => {
    const badges = renderSidebar(null);
    expect(badges[0]!.textContent).toBe("no sandbox");
    expect(badges[0]!.className).toContain(
      VERIFICATION_PRESENTATION.none.badgeClass,
    );
  });
});

describe("the header chip reads the shared table", () => {
  it.each(CASES)("marks $state with the table's glyph and word", (c) => {
    const chip = renderChip(c.summary);
    const { glyph, word } = VERIFICATION_PRESENTATION[c.state];

    expect(chip.textContent).toContain(glyph);
    expect(chip.getAttribute("aria-label")).toContain(word);

    // Nothing from another row of the table leaks in. This is what fails if
    // the chip goes back to a local `lastTestOk ? "✓" : "?"`.
    for (const other of ALL_STATES.filter((s) => s !== c.state)) {
      const otherPresentation = VERIFICATION_PRESENTATION[other];
      if (otherPresentation.glyph) {
        expect(chip.textContent).not.toContain(otherPresentation.glyph);
      }
      expect(chip.getAttribute("aria-label")).not.toContain(
        otherPresentation.word,
      );
    }
  });
});

describe("the Settings card reads the shared table", () => {
  it.each(CASES)("states $state in words and in the table's tone", (c) => {
    const row = renderRow(c.summary);
    const verified = [...row.querySelectorAll("dd")].find((dd) =>
      dd.textContent?.startsWith(c.rowText),
    );

    expect(verified).toBeDefined();
    expect(verified!.className).toContain(VERIFICATION_TONE[c.state]);
    for (const other of CASES.filter((o) => o.state !== c.state)) {
      expect(verified!.className).not.toContain(VERIFICATION_TONE[other.state]);
    }

    // The app the pair belongs to is still named: a refused exchange carries
    // no `app_id`, and dropping it would lose the one identity that says
    // WHICH app just stopped authenticating.
    expect(row.textContent).toContain("APP-80W284485P519543T");
  });

  it("says failed with the date, not yes and not never", () => {
    const row = renderRow(
      profile({ lastTestedAt: TESTED_AT, lastTestOk: false }),
    );

    expect(row.textContent).toContain("failed");
    expect(row.textContent).not.toContain("yes");
    expect(row.textContent).not.toContain("never");
  });
});

describe("all three surfaces agree about one profile", () => {
  it.each(CASES)(
    "the chip, the rail and the card tell the same $state story",
    (c) => {
      const { glyph, word, badgeLabel } = VERIFICATION_PRESENTATION[c.state];

      const chip = renderChip(c.summary);
      expect(chip.textContent).toContain(glyph);
      expect(chip.getAttribute("aria-label")).toContain(word);

      const badges = renderSidebar(c.summary);
      expect(badges[0]!.textContent).toBe(badgeLabel);
      // The badge's glyph IS the chip's glyph — same character, same table.
      if (glyph) expect(badgeLabel).toContain(glyph);
      expect(badges[0]!.closest("a")!.getAttribute("title")).toContain(word);

      const row = renderRow(c.summary);
      expect(row.textContent).toContain(c.rowText);
    },
  );
});

describe("every truncating identity value can still be read", () => {
  it("carries a title on the masked id, the app id, the account email and the note", () => {
    // The first three are `truncate` and the menu row is 320px: a 52-character
    // sandbox account email was cut in the menu AND in the Settings card, so
    // the value could not be read anywhere in the product. The note is capped
    // at two lines for the same reason plus one more — uncapped it made one
    // menu row twice the height of its neighbour.
    const summary = profile({
      accountEmail: "sb-47ktz1099263847@business.example.com",
      notes: "Subscriptions only. ".repeat(10).trim(),
      lastTestedAt: TESTED_AT,
      lastTestOk: true,
    });
    const row = renderRow(summary);

    expect(
      row.querySelector(`[title="${summary.maskedClientId}"]`),
    ).not.toBeNull();
    expect(row.querySelector(`[title="${summary.appId}"]`)).not.toBeNull();
    expect(
      row.querySelector(`[title="${summary.accountEmail}"]`),
    ).not.toBeNull();
    const note = row.querySelector(`[title="${summary.notes}"]`);
    expect(note).not.toBeNull();
    // Capped, not merely titled: without the clamp the title is decoration on
    // a value that was already fully visible, and the row height is the bug.
    expect(note!.className).toContain("line-clamp-2");
  });
});
