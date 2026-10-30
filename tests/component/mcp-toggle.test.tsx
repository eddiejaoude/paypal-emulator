/**
 * `components/layout/header/mcp-toggle`: the toolbar chip under
 * PAYPAL_EMULATOR_MCP=1 (#1185).
 *
 * Pinned, the endpoint is on whatever the toolbar stores, so the popover
 * states the pin as visible text where the disable button would be, and
 * the chip keeps its name ("MCP on") and its place in the keyboard order.
 * Unpinned, the disable button is there and is the toggle it always was.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { McpToggle } from "@/components/layout/header/mcp-toggle";
import { MCP_PIN_HINT } from "@/lib/mode-copy";

const { toggleMcp } = vi.hoisted(() => ({ toggleMcp: vi.fn() }));
vi.mock("@/app/actions/mcp", () => ({ toggleMcp }));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("McpToggle", () => {
  it("pinned: the open popover shows the pin hint and no disable button", async () => {
    render(<McpToggle initialEnabled pinned />);

    const chip = screen.getByRole("button", { name: "MCP on", pressed: true });
    await userEvent.click(chip);

    expect(screen.getByText(MCP_PIN_HINT)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Disable MCP endpoint" }),
    ).toBeNull();
    // The connect command is still offered: the endpoint answers.
    expect(
      screen.getByText(/claude mcp add --transport http paypal-emulator /),
    ).toBeTruthy();
    expect(toggleMcp).not.toHaveBeenCalled();
  });

  it("pinned: the chip is reached and opened from the keyboard, under the same name", async () => {
    render(<McpToggle initialEnabled pinned />);

    await userEvent.tab();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "MCP on", pressed: true }),
    );
    await userEvent.keyboard("{Enter}");
    expect(screen.getByText(MCP_PIN_HINT)).toBeTruthy();
  });

  it("boundary unpinned: the disable button is offered and the hint is not", async () => {
    toggleMcp.mockResolvedValueOnce(false);
    render(<McpToggle initialEnabled pinned={false} />);

    await userEvent.click(
      screen.getByRole("button", { name: "MCP on", pressed: true }),
    );
    expect(screen.queryByText(MCP_PIN_HINT)).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: "Disable MCP endpoint" }),
    );

    expect(toggleMcp).toHaveBeenCalledWith(false);
    expect(
      await screen.findByRole("button", { name: "MCP off", pressed: false }),
    ).toBeTruthy();
  });
});
