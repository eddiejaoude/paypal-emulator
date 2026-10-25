/**
 * `components/dashboard/workflows/add-to-workflow` (#361): the picker reads
 * the saved workflows from GET /api/paypal-emulator/workflows when it opens, rather
 * than being handed them by every render of the page around it.
 *
 * The seam is `fetch`, since turning that one answer into the choices is the
 * form's whole job before a submit. What a developer observes: nothing can be
 * submitted while the list is loading, the newest saved workflow is the
 * default once it arrives, and a list that cannot be read still leaves a new
 * workflow to start, with the reason said.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { AddToWorkflow } from "@/components/dashboard/workflows/add-to-workflow";

// The form imports the Server Action module, which pulls in next/headers.
vi.mock("@/app/actions/workflow", () => ({
  addStepToWorkflow: vi.fn(),
}));

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const picker = () => screen.getByLabelText<HTMLSelectElement>("Workflow");
const submit = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: "Add as a step" });

function renderForm() {
  render(<AddToWorkflow source={{ kind: "recorded", logId: "req-1-a" }} />);
}

describe("AddToWorkflow", () => {
  it("waits for the saved workflows, then picks the newest", async () => {
    let answer: (res: Response) => void = () => {};
    fetchMock.mockReturnValue(
      new Promise<Response>((resolve) => {
        answer = resolve;
      }),
    );
    renderForm();

    expect(fetchMock).toHaveBeenCalledWith("/api/paypal-emulator/workflows");
    expect(picker().disabled).toBe(true);
    expect(screen.getByRole("option").textContent).toBe(
      "Loading saved workflows…",
    );
    expect(submit().disabled).toBe(true);

    answer(
      Response.json([
        { id: "wf-000000000002", name: "Checkout" },
        { id: "wf-000000000001", name: "Refunds" },
      ]),
    );

    await screen.findByRole("option", { name: "Refunds" });
    expect(picker().disabled).toBe(false);
    expect(picker().value).toBe("wf-000000000002");
    expect(
      screen.getAllByRole("option").map((option) => option.textContent),
    ).toEqual(["Checkout", "Refunds", "New workflow"]);
    expect(screen.queryByLabelText("New workflow name")).toBeNull();
    expect(submit().disabled).toBe(false);
  });

  it("offers a new workflow and says why when the list cannot be read", async () => {
    fetchMock.mockResolvedValue(new Response("", { status: 500 }));
    renderForm();

    expect((await screen.findByRole("alert")).textContent).toMatch(
      /^PayPal Emulator could not list your saved workflows/,
    );
    expect(picker().value).toBe("new");
    expect(screen.getByLabelText("New workflow name")).toBeTruthy();
  });
});
