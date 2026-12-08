/**
 * `components/ui/copy-button` — the two paths a real browser takes that the
 * happy path never does.
 *
 * PayPal Emulator is routinely opened on `http://<lan-ip>:2999` (a phone testing a
 * checkout, a VM), and an insecure origin has no `navigator.clipboard` at
 * all: the whole object is missing, so the button falls back to a selected
 * throwaway textarea plus `execCommand("copy")`. When that is refused too,
 * the label becomes an instruction — select and copy by hand. Both branches
 * are documented in the component's own comments and neither was ever
 * exercised (#73 §2.7).
 *
 * Note the ordering in every test: `userEvent.setup()` installs its own
 * clipboard stub on the window, so the clipboard a test means to test is
 * installed AFTER it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  COPY_FAILED_LABEL,
  CopyButton,
  copyLabel,
} from "@/components/ui/copy-button";

const originalClipboard = Object.getOwnPropertyDescriptor(
  window.navigator,
  "clipboard",
);

/** jsdom has no clipboard, so each test installs exactly the browser it means. */
function setClipboard(value: Clipboard | undefined) {
  Object.defineProperty(window.navigator, "clipboard", {
    value,
    configurable: true,
    writable: true,
  });
}

/** A secure-origin clipboard that accepts (or rejects) writeText. */
function clipboardThat(behaviour: "accepts" | "rejects") {
  const writeText = vi.fn(() =>
    behaviour === "accepts"
      ? Promise.resolve()
      : Promise.reject(new Error("NotAllowedError: document is not focused")),
  );
  setClipboard({ writeText } as unknown as Clipboard);
  return writeText;
}

/** The `document.execCommand` an old browser exposes, answering `answer`. */
function execCommandThat(answer: boolean) {
  const execCommand = vi.fn(() => answer);
  Object.defineProperty(document, "execCommand", {
    value: execCommand,
    configurable: true,
    writable: true,
  });
  return execCommand;
}

const button = () => screen.getByRole("button");

/**
 * What the button says once a click's copy has settled. The handler sets the
 * outcome after awaiting the clipboard, outside the click's act, so React
 * commits it from a Scheduler task, and on a loaded machine that task can
 * run after the zero-delay timer that ends `user.click` (#1511). So wait for
 * the label to leave the idle one, and hand back the first outcome it shows:
 * a wrong outcome fails rather than being waited past.
 */
function outcome(idle: string): Promise<string> {
  return waitFor(() => {
    const label = button().textContent ?? "";
    expect(label).not.toBe(idle);
    return label;
  });
}

/** Click and let the copy promise settle — the handler is async. */
async function clickCopy() {
  await act(async () => {
    fireEvent.click(button());
  });
}

afterEach(() => {
  if (originalClipboard) {
    Object.defineProperty(window.navigator, "clipboard", originalClipboard);
  }
  vi.useRealTimers();
});

describe("CopyButton", () => {
  it("writes through the async clipboard and confirms", async () => {
    const user = userEvent.setup();
    const writeText = clipboardThat("accepts");
    render(<CopyButton text="PAY-123" label="Copy ID" />);

    await user.click(button());

    expect(writeText).toHaveBeenCalledWith("PAY-123");
    expect(await outcome("Copy ID")).toContain("Copied");
  });

  it("falls back to execCommand on an insecure origin, where navigator.clipboard does not exist", async () => {
    const user = userEvent.setup();
    // No clipboard object at all — the LAN-IP case the component was written
    // for. Touching `.writeText` here would throw a TypeError.
    setClipboard(undefined);
    const execCommand = execCommandThat(true);
    render(<CopyButton text="PAY-456" label="Copy ID" />);

    await user.click(button());

    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(await outcome("Copy ID")).toContain("Copied");
    // The textarea it copied from is a means, not a leftover.
    expect(document.querySelector("textarea")).toBeNull();
  });

  it("falls back to execCommand when the async clipboard rejects", async () => {
    const user = userEvent.setup();
    const writeText = clipboardThat("rejects");
    const execCommand = execCommandThat(true);
    render(<CopyButton text="PAY-789" label="Copy ID" />);

    await user.click(button());

    expect(writeText).toHaveBeenCalledOnce();
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(await outcome("Copy ID")).toContain("Copied");
  });

  it("tells the user how to copy by hand when every route refuses", async () => {
    const user = userEvent.setup();
    setClipboard(undefined);
    const execCommand = execCommandThat(false);
    render(<CopyButton text="PAY-000" label="Copy ID" />);

    await user.click(button());

    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(await outcome("Copy ID")).toContain(COPY_FAILED_LABEL);
    // The outcome is announced, not just recoloured.
    expect(button().getAttribute("aria-live")).toBe("polite");
    expect(document.querySelector("textarea")).toBeNull();
  });

  it("leaves the failure notice up four times longer than a confirmation", async () => {
    setClipboard(undefined);
    execCommandThat(false);
    vi.useFakeTimers();
    render(<CopyButton text="PAY-000" label="Copy ID" />);

    await clickCopy();
    expect(button().textContent).toContain(COPY_FAILED_LABEL);

    // A confirmation would already be gone by now; an instruction is not.
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(button().textContent).toContain(COPY_FAILED_LABEL);

    await act(() => vi.advanceTimersByTimeAsync(4_500));
    expect(button().textContent).toContain("Copy ID");
  });

  it("returns to its idle label after a confirmation", async () => {
    clipboardThat("accepts");
    vi.useFakeTimers();
    render(<CopyButton text="PAY-123" label="Copy ID" />);

    await clickCopy();
    expect(button().textContent).toContain("Copied");

    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(button().textContent).toContain("Copy ID");
  });

  it("reports success with the shared copied state", async () => {
    const user = userEvent.setup();
    clipboardThat("accepts");
    render(<CopyButton text="PAY-123" label="Copy ID" />);

    await user.click(button());

    expect(await outcome("Copy ID")).toContain("Copied");
    expect(button().getAttribute("aria-live")).toBe("polite");
    expect(button().className).toContain("text-green-300");
  });

  it("restarts the reset window on a second press instead of inheriting the first", async () => {
    clipboardThat("accepts");
    vi.useFakeTimers();
    render(<CopyButton text="PAY-123" label="Copy ID" />);

    await clickCopy();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    await clickCopy();

    // The first press's 1.5s timer is now due. If it had not been cleared it
    // would flip the label back to idle while the second "Copied" is showing.
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(button().textContent).toContain("Copied");

    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(button().textContent).toContain("Copy ID");
  });
});

describe("copyLabel", () => {
  it("names the outcome once there is one, and the caller's label until then", () => {
    expect(copyLabel("idle", "Copy curl")).toBe("Copy curl");
    expect(copyLabel("copied", "Copy curl")).toBe("Copied");
    expect(copyLabel("failed", "Copy curl")).toBe(COPY_FAILED_LABEL);
  });
});
