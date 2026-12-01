/**
 * `components/dashboard/catalog-apply` — Apply asks first against PayPal's
 * sandbox and stays one click offline (#1193, #529).
 *
 * Plans and products created in a sandbox account cannot be deleted, so a
 * mistaken apply there stays. Offline nothing leaves the machine, and #529
 * recorded that the page's diff and the target-naming label are the
 * confirmation. The Server Action is the one seam mocked.
 */
import { Profiler } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import {
  applyCatalogAction,
  type CatalogApplyActionResult,
} from "@/app/actions/catalog";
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

  it("applies on Yes, apply, reports what landed and puts focus on it, then on In sync", async () => {
    vi.mocked(applyCatalogAction).mockResolvedValueOnce({
      success: true,
      applied: [{ action: "create-product", key: "acme", id: "PROD-1" }],
    });
    const user = userEvent.setup();
    const view = render(
      <CatalogApply
        status="drift"
        mode="sandbox"
        counts={{ create: 1, update: 0 }}
      />,
    );

    await user.keyboard("{Tab}");
    expect(document.activeElement).toBe(apply("Apply to sandbox"));
    await user.keyboard("{Enter}");
    await user.keyboard("{Tab}");
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Yes, apply" }),
    );
    await user.keyboard("{Enter}");

    expect(applyCatalogAction).toHaveBeenCalledOnce();
    const landed = await screen.findByText("Applied 1 change");
    // "Yes, apply" unmounted when it was pressed; focus lands on the result
    // rather than on <body>.
    await waitFor(() => expect(document.activeElement).toBe(landed));

    // The refresh turns the page In sync, which unmounts that line: focus
    // follows to what replaced it.
    view.rerender(
      <CatalogApply
        status="in-sync"
        mode="sandbox"
        counts={{ create: 0, update: 0 }}
      />,
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByText("In sync")),
    );
  });

  it("leaves focus where the developer moved it while the apply ran", async () => {
    const applied = Promise.withResolvers<{ success: true; applied: [] }>();
    vi.mocked(applyCatalogAction).mockReturnValueOnce(applied.promise);
    const user = userEvent.setup();
    render(
      <>
        <CatalogApply
          status="drift"
          mode="sandbox"
          counts={{ create: 1, update: 0 }}
        />
        <button type="button">Elsewhere</button>
      </>,
    );

    await user.click(apply("Apply to sandbox"));
    await user.click(screen.getByRole("button", { name: "Yes, apply" }));
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();
    applied.resolve({ success: true, applied: [] });

    expect(await screen.findByText("Already in sync")).toBeTruthy();
    await waitFor(() =>
      expect(apply("Apply to sandbox").matches(":disabled")).toBe(false),
    );
    expect(document.activeElement).toBe(elsewhere);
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

  it("boundary, an offline apply settles before focus leaves the disabled Apply: puts focus on what landed", async () => {
    const applied = Promise.withResolvers<CatalogApplyActionResult>();
    vi.mocked(applyCatalogAction).mockReturnValueOnce(applied.promise);
    render(
      <CatalogApply
        status="drift"
        mode="offline"
        counts={{ create: 1, update: 0 }}
      />,
    );
    const button = apply("Apply to offline emulator");
    button.focus();
    // fireEvent dispatches synchronously, so nothing here yields to the
    // rendering update where jsdom moves focus off the Apply it disables:
    // the settle finds focus on it, the way Firefox and Safari kept it
    // before whatwg/html#8392, and only its being passed as `own` lets the
    // settle take it.
    fireEvent.click(button);
    expect(button).toHaveProperty("disabled", true);
    expect(document.activeElement).toBe(button);

    // Settled inside `act` rather than polled with `waitFor`. `act` flushes the
    // transition and the restore effect after one `setImmediate`, which Node
    // runs ahead of the timers phase where jsdom's 16.67 ms focus fixup lives.
    // A `waitFor` poll yields to that phase, so the fixup can move focus to
    // the body before the effect reads it, and the case can pass without
    // `own`. Keep the click-to-settle stretch free of awaits: resumed from a
    // `setImmediate` and more than 16.67 ms late, it passes without `own` too.
    await act(async () => {
      applied.resolve({
        success: true,
        applied: [{ action: "create-product", key: "acme", id: "PROD-1" }],
      });
    });

    expect(document.activeElement).toBe(screen.getByText("Applied 1 change"));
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
    // The refusal hands focus back to Apply, enabled again, so the next try
    // is one key away instead of a trip from <body>.
    await waitFor(() =>
      expect(document.activeElement).toBe(apply("Apply to sandbox")),
    );
    expect(apply("Apply to sandbox").matches(":disabled")).toBe(false);
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Keep" })).toBeTruthy();
  });

  it("shows a refusal in the same commit that re-enables Apply (#910)", async () => {
    const refused = Promise.withResolvers<{ success: false; error: string }>();
    vi.mocked(applyCatalogAction).mockReturnValueOnce(refused.promise);
    // What each commit put on screen: whether the refusal shows, and whether
    // Apply is still disabled beside it. A refusal set ahead of the end of
    // pending commits once with both, which is the split #910 removed.
    const commits: { refusal: boolean; disabled: boolean }[] = [];
    const user = userEvent.setup();
    render(
      <Profiler
        id="apply"
        onRender={() => {
          const button = document.body.querySelector("button");
          commits.push({
            refusal: (document.body.textContent ?? "").includes(
              "PayPal refused the plan",
            ),
            disabled: button?.disabled ?? false,
          });
        }}
      >
        <CatalogApply
          status="drift"
          mode="sandbox"
          counts={{ create: 1, update: 0 }}
        />
      </Profiler>,
    );

    await user.click(apply("Apply to sandbox"));
    await user.click(screen.getByRole("button", { name: "Yes, apply" }));
    refused.resolve({
      success: false,
      error: "PayPal refused the plan: INVALID_PARAMETER_VALUE.",
    });

    await waitFor(() =>
      expect(document.activeElement).toBe(apply("Apply to sandbox")),
    );
    expect(commits.some((commit) => commit.refusal)).toBe(true);
    expect(
      commits.filter((commit) => commit.refusal && commit.disabled),
    ).toEqual([]);
  });
});
