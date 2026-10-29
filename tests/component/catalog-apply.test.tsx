/**
 * `components/dashboard/catalog-apply` — Apply asks first against PayPal's
 * sandbox and stays one click offline (#1193, #529).
 *
 * Plans and products created in a sandbox account cannot be deleted, so a
 * mistaken apply there stays. Offline nothing leaves the machine, and #529
 * recorded that the page's diff and the target-naming label are the
 * confirmation. The Server Action is the one seam mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { applyCatalogAction } from "@/app/actions/catalog";
import { CatalogApply } from "@/components/dashboard/catalog-apply";

vi.mock("@/app/actions/catalog", () => ({
  applyCatalogAction: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(applyCatalogAction).mockResolvedValue({
    success: true,
    applied: [],
  });
});

const apply = (name: RegExp | string) => screen.getByRole("button", { name });

describe("Catalog Apply", () => {
  it.each([
    [{ create: 1, update: 0 }, "Apply 1 change to your PayPal sandbox?"],
    [{ create: 2, update: 1 }, "Apply 3 changes to your PayPal sandbox?"],
    [{ create: 0, update: 1 }, "Apply 1 change to your PayPal sandbox?"],
  ])("asks first in sandbox mode, counting %o", async (counts, opening) => {
    const user = userEvent.setup();
    render(<CatalogApply status="drift" mode="sandbox" counts={counts} />);

    await user.click(apply("Apply to sandbox"));

    const question = screen.getByRole("alert");
    expect(question.textContent).toBe(
      `${opening} Plans and products created there cannot be deleted.`,
    );
    const keep = screen.getByRole("button", { name: "Keep" });
    expect(document.activeElement).toBe(keep);
    for (const name of ["Keep", "Yes, apply"]) {
      expect(
        screen.getByRole("button", { name }).getAttribute("aria-describedby"),
      ).toBe(question.id);
    }
    expect(applyCatalogAction).not.toHaveBeenCalled();
  });

  it.each([
    [
      "Keep",
      (user: UserEvent) =>
        user.click(screen.getByRole("button", { name: "Keep" })),
    ],
    ["Escape", (user: UserEvent) => user.keyboard("{Escape}")],
  ])(
    "backs out on %s with nothing applied and focus back on Apply",
    async (_, backOut) => {
      const user = userEvent.setup();
      render(
        <CatalogApply
          status="never-applied"
          mode="sandbox"
          counts={{ create: 4, update: 0 }}
        />,
      );

      apply("Apply to sandbox").focus();
      await user.keyboard("{Enter}");
      await backOut(user);

      expect(screen.queryByRole("alert")).toBeNull();
      expect(document.activeElement).toBe(apply("Apply to sandbox"));
      expect(applyCatalogAction).not.toHaveBeenCalled();
    },
  );

  it("applies on Yes, apply and reports what landed", async () => {
    vi.mocked(applyCatalogAction).mockResolvedValueOnce({
      success: true,
      applied: [{ action: "create-product", key: "acme", id: "PROD-1" }],
    });
    const user = userEvent.setup();
    render(
      <CatalogApply
        status="drift"
        mode="sandbox"
        counts={{ create: 1, update: 0 }}
      />,
    );

    await user.click(apply("Apply to sandbox"));
    await user.click(screen.getByRole("button", { name: "Yes, apply" }));

    expect(applyCatalogAction).toHaveBeenCalledOnce();
    expect(await screen.findByText("Applied 1 change")).toBeTruthy();
  });

  it("applies on one click offline, with no question", async () => {
    const user = userEvent.setup();
    render(
      <CatalogApply
        status="drift"
        mode="offline"
        counts={{ create: 2, update: 0 }}
      />,
    );

    await user.click(apply("Apply to offline emulator"));

    expect(applyCatalogAction).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Keep" })).toBeNull();
    await waitFor(() =>
      expect(screen.getByText("Already in sync")).toBeTruthy(),
    );
  });

  it("shows the refusal inline after a confirmed apply fails, and can ask again", async () => {
    vi.mocked(applyCatalogAction).mockResolvedValueOnce({
      success: false,
      error: "PayPal refused the plan: INVALID_PARAMETER_VALUE.",
    });
    const user = userEvent.setup();
    render(
      <CatalogApply
        status="drift"
        mode="sandbox"
        counts={{ create: 1, update: 0 }}
      />,
    );

    await user.click(apply("Apply to sandbox"));
    await user.click(screen.getByRole("button", { name: "Yes, apply" }));

    expect(
      await screen.findByText(
        "PayPal refused the plan: INVALID_PARAMETER_VALUE.",
      ),
    ).toBeTruthy();
    await waitFor(() =>
      expect(apply("Apply to sandbox").matches(":disabled")).toBe(false),
    );
    await user.click(apply("Apply to sandbox"));
    expect(screen.getByRole("button", { name: "Keep" })).toBeTruthy();
  });
});
