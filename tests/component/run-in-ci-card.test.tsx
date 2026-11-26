/**
 * `components/dashboard/workflows/run-in-ci-card` (#1254): the hand-off from
 * a saved workflow to the developer's own CI. A headless workflow gets a CI
 * step carrying its own id; one `headlessRefusal` refuses gets the refusal
 * in the same words and nothing to copy, because the run route would answer
 * 422 to any snippet.
 */
import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  RunInCiCard,
  ciRunSnippet,
} from "@/components/dashboard/workflows/run-in-ci-card";

const ID = "wf-0123456789ab";
const REFUSAL =
  "Step 2 (Buyer approves) waits for a buyer to approve in a browser, so " +
  "this workflow cannot run headlessly. Run it from the Workflows page, " +
  "where the run pauses for the approval.";

function card(): HTMLElement {
  return screen.getByRole("region", { name: "Run in CI" });
}

describe("RunInCiCard", () => {
  it("gives a headless workflow a CI step that runs this workflow and fails unless it passed", () => {
    render(<RunInCiCard workflowId={ID} refusal={null} />);

    const snippet = ciRunSnippet(ID);
    expect(snippet).toContain(
      "http://127.0.0.1:2999/api/paypal-emulator/workflows/run",
    );
    expect(snippet).toContain(`-d '{"workflowId":"${ID}"}'`);
    expect(snippet).toMatch(/\| jq -e '\., \.status == "passed"'$/);
    expect(card().textContent).toContain(`"workflowId":"${ID}"`);
    // curl and jq are the only command-line tools the card names.
    expect(card().textContent).not.toMatch(/\bnpm\b|workflows:run/);
    expect(card().textContent).toContain(`workflows/${ID}.json`);
    // The guide's script copies flows/<id>.json in and runs the ids it names.
    expect(card().textContent).toContain(`flows/${ID}.json`);
    expect(card().textContent).toContain(`add ${ID} to WORKFLOWS`);
    expect(card().textContent).not.toContain("cannot run in CI");
    expect(
      within(card()).getByRole("link", { name: "Read the Run in CI guide" }),
    ).toHaveProperty("pathname", "/docs/guides/run-in-ci");
  });

  it("refuses a workflow with a buyer approval step in the refusal's own words, with nothing to copy", () => {
    render(<RunInCiCard workflowId={ID} refusal={REFUSAL} />);

    expect(card().textContent).toContain("This workflow cannot run in CI.");
    expect(card().textContent).toContain(REFUSAL);
    expect(card().textContent).not.toContain("curl");
    expect(card().textContent).not.toContain(ID);
    expect(within(card()).queryAllByRole("button")).toHaveLength(0);
    // The guide still explains what a CI job can run.
    expect(
      within(card()).getByRole("link", { name: "Read the Run in CI guide" }),
    ).toBeDefined();
  });

  it("copies the CI step and says so in the button's name", async () => {
    const user = userEvent.setup();
    render(<RunInCiCard workflowId={ID} refusal={null} />);

    const copy = within(card()).getByRole("button", { name: "Copy CI step" });
    await user.click(copy);

    expect(await navigator.clipboard.readText()).toBe(ciRunSnippet(ID));
    expect(await within(card()).findByRole("button", { name: "Copied" })).toBe(
      copy,
    );
  });
});
