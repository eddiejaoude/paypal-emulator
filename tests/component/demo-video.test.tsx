import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { DemoVideo } from "@/components/ui/demo-video";

/**
 * The demo video's motion contract (#1428): it starts on its own only for a
 * reader who has not asked for reduced motion, and it always offers the
 * controls that pause it and the caption that says what it shows.
 */

function prefersReducedMotion(reduce: boolean) {
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: reduce && query === "(prefers-reduced-motion: reduce)",
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList,
  );
}

function renderVideo() {
  const play = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockResolvedValue(undefined);
  render(
    <DemoVideo
      src="/videos/demo.mp4"
      poster="/videos/demo-poster.jpg"
      width={1280}
      height={800}
      label="Offline checkout demo"
      description="A store checks out against PayPal Emulator."
    />,
  );
  return play;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("DemoVideo", () => {
  it("plays on its own when the reader has no motion preference", () => {
    prefersReducedMotion(false);
    expect(renderVideo()).toHaveBeenCalledTimes(1);
  });

  it("stays on its poster when the reader asked for reduced motion", () => {
    prefersReducedMotion(true);
    expect(renderVideo()).not.toHaveBeenCalled();
  });

  it("always offers controls and describes itself with its caption", () => {
    prefersReducedMotion(true);
    renderVideo();
    const video = document.querySelector("video")!;
    expect(video.controls).toBe(true);
    expect(video.getAttribute("aria-label")).toBe("Offline checkout demo");
    expect(
      screen.getByText("A store checks out against PayPal Emulator.").id,
    ).toBe(video.getAttribute("aria-describedby"));
  });
});
