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

function renderVideo(captions?: string) {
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
      captions={captions}
    />,
  );
  return play;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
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

  // A narrated explainer (#1436) talks: it waits to be pressed, plays with
  // sound, ends instead of looping, and marks its captions track as the
  // default. jsdom neither fetches nor parses a track, so that the captions
  // load and show is e2e/landing.spec.ts's claim, not this one's.
  it("never starts, loops or preloads a narrated video, and marks its captions default", () => {
    prefersReducedMotion(false);
    expect(renderVideo("/videos/demo.vtt")).not.toHaveBeenCalled();
    const video = document.querySelector("video")!;
    expect(video.muted).toBe(false);
    expect(video.loop).toBe(false);
    expect(video.controls).toBe(true);
    expect(video.preload).toBe("none");
    const track = video.querySelector("track")!;
    expect(track.kind).toBe("captions");
    expect(track.getAttribute("src")).toBe("/videos/demo.vtt");
    expect(track.default).toBe(true);
  });

  it("treats an empty captions path as a silent demo, never a voice with no captions", () => {
    prefersReducedMotion(true);
    renderVideo("");
    const video = document.querySelector("video")!;
    expect(video.muted).toBe(true);
    expect(video.querySelector("track")).toBeNull();
  });

  it("keeps a silent demo muted and looping", () => {
    prefersReducedMotion(true);
    renderVideo();
    const video = document.querySelector("video")!;
    expect(video.muted).toBe(true);
    expect(video.loop).toBe(true);
    expect(video.querySelector("track")).toBeNull();
  });
});

// On the public docs site (#1434) the files live under the site's base path,
// and the player runs in the browser, which cannot know it.
describe("DemoVideo on the docs site", () => {
  const BASE_SITE = "https://eddiejaoude.github.io/paypal-emulator/";

  it("serves the video, poster and captions from under the base path", () => {
    vi.stubEnv("PAYPAL_EMULATOR_DOCS_SITE_URL", BASE_SITE);
    prefersReducedMotion(true);
    renderVideo("/videos/demo.vtt");
    const video = document.querySelector("video")!;
    expect(video.getAttribute("src")).toBe("/paypal-emulator/videos/demo.mp4");
    expect(video.getAttribute("poster")).toBe(
      "/paypal-emulator/videos/demo-poster.jpg",
    );
    expect(video.querySelector("track")!.getAttribute("src")).toBe(
      "/paypal-emulator/videos/demo.vtt",
    );
  });

  it("keeps an empty captions path empty, so the demo stays silent", () => {
    vi.stubEnv("PAYPAL_EMULATOR_DOCS_SITE_URL", BASE_SITE);
    prefersReducedMotion(true);
    renderVideo("");
    const video = document.querySelector("video")!;
    expect(video.muted).toBe(true);
    expect(video.querySelector("track")).toBeNull();
  });
});
