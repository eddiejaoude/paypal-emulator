/**
 * `useCommandShortcut` — the ⌘K chord that opens the command palette, and the
 * signal the e2e suite waits for before pressing it (#135).
 *
 * The chord is a window keydown listener, so it is only testable with a DOM:
 * hence the component project. What it must get right is the promise its
 * snapshot makes — a trigger that has not mounted reports `false`, and a
 * trigger reporting `true` answers the keystroke — because that promise is the
 * whole reason e2e can press ⌘K once instead of retrying until it lands. It
 * also has to claim the chord from the browser (⌘K is the address bar) and let
 * go of it on unmount.
 */
import { describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import { fireEvent, render, screen } from "@testing-library/react";
import { useCommandShortcut } from "@/lib/use-command-shortcut";

/** The header's search trigger, reduced to the part under test. */
function Trigger({ onFire }: { onFire: () => void }) {
  const live = useCommandShortcut(onFire);
  return (
    <button type="button" data-hydrated={live ? "true" : "false"}>
      Search…
    </button>
  );
}

const trigger = () => screen.getByRole("button", { name: "Search…" });

/** ⌘K as the browser reports it, on `window` where the chord listens. */
const pressChord = (init: KeyboardEventInit) =>
  fireEvent.keyDown(window, { key: "k", ...init });

describe("useCommandShortcut", () => {
  it("reports the chord is not live in the server-rendered markup", () => {
    // The attribute exists so that a server-rendered trigger can say "not
    // yet". If this ever rendered "true", the e2e wait would be satisfied by
    // HTML that has no listener behind it — the flake it was written to end.
    expect(renderToString(<Trigger onFire={vi.fn()} />)).toContain(
      'data-hydrated="false"',
    );
  });

  it("answers ⌘K once it reports itself live", () => {
    const onFire = vi.fn();
    render(<Trigger onFire={onFire} />);

    expect(trigger().getAttribute("data-hydrated")).toBe("true");
    pressChord({ metaKey: true });

    expect(onFire).toHaveBeenCalledOnce();
  });

  it("answers Ctrl+K, for the machines without a ⌘", () => {
    const onFire = vi.fn();
    render(<Trigger onFire={onFire} />);

    pressChord({ ctrlKey: true });

    expect(onFire).toHaveBeenCalledOnce();
  });

  it("takes the keystroke off the browser", () => {
    render(<Trigger onFire={vi.fn()} />);

    // fireEvent returns false when the handler called preventDefault: without
    // it Chrome's own ⌘K (search the address bar) runs alongside the palette.
    expect(pressChord({ metaKey: true })).toBe(false);
  });

  it("leaves every other keystroke alone", () => {
    const onFire = vi.fn();
    render(<Trigger onFire={onFire} />);

    pressChord({}); // a bare "k" — someone is typing
    fireEvent.keyDown(window, { key: "j", metaKey: true });

    expect(onFire).not.toHaveBeenCalled();
  });

  it("gives the chord back when the trigger unmounts", () => {
    const onFire = vi.fn();
    const { unmount } = render(<Trigger onFire={onFire} />);

    unmount();
    pressChord({ metaKey: true });

    expect(onFire).not.toHaveBeenCalled();
  });
});
