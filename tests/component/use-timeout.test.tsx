/**
 * `lib/use-timeout` — the one-shot timer behind every "Saved ✓" / "Reset
 * complete" / retry banner that reverts itself (#187).
 *
 * Five call sites used to schedule those reverts with a bare `setTimeout`, so
 * navigating away mid-banner left a timer running that fired `setState` on an
 * unmounted tree. The contract is therefore about lifetime, not timing: the
 * callback runs on time, a second schedule supersedes the first (a repeated
 * save must not be reverted twice), and nothing runs after unmount. Only a
 * real mount/unmount can show the last one, hence the component project.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { render } from "@testing-library/react";
import { useTimeout, type ScheduleTimeout } from "@/lib/use-timeout";

/**
 * A component that hands its scheduler out, so a test can schedule from
 * outside exactly as a click handler does from inside.
 */
function Host({ onReady }: { onReady: (schedule: ScheduleTimeout) => void }) {
  const schedule = useTimeout();
  onReady(schedule);
  return <p>host</p>;
}
/** Mount `Host` and return its scheduler plus a way to unmount it. */
function mountHost(): { schedule: ScheduleTimeout; unmount: () => void } {
  // A holder rather than a bare `let`: the assignment happens inside the
  // render callback, and TypeScript only keeps the null check meaningful for
  // a property.
  const held: { schedule: ScheduleTimeout | null } = { schedule: null };
  const { unmount } = render(
    <Host
      onReady={(schedule) => {
        held.schedule = schedule;
      }}
    />,
  );
  if (held.schedule === null) throw new Error("Host never rendered");
  return { schedule: held.schedule, unmount };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useTimeout", () => {
  it("runs the callback once the delay has elapsed", () => {
    const { schedule } = mountHost();
    const revert = vi.fn();

    act(() => schedule(revert, 3000));
    act(() => void vi.advanceTimersByTime(2999));
    expect(revert).not.toHaveBeenCalled();

    act(() => void vi.advanceTimersByTime(1));
    expect(revert).toHaveBeenCalledOnce();
  });

  it("supersedes a pending run rather than queueing a second one", () => {
    const { schedule } = mountHost();
    const first = vi.fn();
    const second = vi.fn();

    act(() => schedule(first, 3000));
    act(() => void vi.advanceTimersByTime(1000));
    // A second save while the first banner is still up: only the later
    // revert may fire, and it starts its full delay again.
    act(() => schedule(second, 3000));
    act(() => void vi.advanceTimersByTime(2500));

    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();

    act(() => void vi.advanceTimersByTime(500));
    expect(second).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
  });

  it("cancels the pending run when the component unmounts", () => {
    const { schedule, unmount } = mountHost();
    const revert = vi.fn();

    act(() => schedule(revert, 3000));
    unmount();
    act(() => void vi.advanceTimersByTime(10_000));

    // This is the bug the hook exists for: the bare setTimeout fired here,
    // against a tree React had already thrown away.
    expect(revert).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps working after a completed run, and leaves no timer behind", () => {
    const { schedule } = mountHost();
    const first = vi.fn();
    const second = vi.fn();

    act(() => schedule(first, 3000));
    act(() => void vi.advanceTimersByTime(3000));
    expect(vi.getTimerCount()).toBe(0);

    act(() => schedule(second, 4000));
    act(() => void vi.advanceTimersByTime(4000));

    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  });

  it("gives every instance its own timer, so two banners cannot cancel each other", () => {
    const resend = vi.fn();
    const reverify = vi.fn();
    const held: { pair: [ScheduleTimeout, ScheduleTimeout] | null } = {
      pair: null,
    };

    // The payload drawer's shape: two independent confirmations in one
    // component, each with its own timer.
    function TwoBanners({
      onReady,
    }: {
      onReady: (pair: [ScheduleTimeout, ScheduleTimeout]) => void;
    }) {
      const scheduleResend = useTimeout();
      const scheduleReverify = useTimeout();
      onReady([scheduleResend, scheduleReverify]);
      return <p>drawer</p>;
    }

    render(
      <TwoBanners
        onReady={(pair) => {
          held.pair = pair;
        }}
      />,
    );
    if (held.pair === null) throw new Error("TwoBanners never rendered");
    const [scheduleResend, scheduleReverify] = held.pair;

    // A retry followed by a re-verify: the second must not cancel the first.
    act(() => scheduleResend(resend, 3000));
    act(() => scheduleReverify(reverify, 4000));
    act(() => void vi.advanceTimersByTime(4000));

    expect(resend).toHaveBeenCalledOnce();
    expect(reverify).toHaveBeenCalledOnce();
  });
});
