"use client";

import { useEffect, useId, useRef } from "react";

/**
 * The player behind DemoVideo (components/ui/demo-video.tsx), which renders
 * it with its file URLs already carrying the docs site's base path. A demo
 * recording on the landing page and in the docs (#1428, #1436), in one of
 * two kinds.
 *
 * Silent (no `captions`): a short loop. It starts on its own only for a
 * visitor who has not asked for reduced motion; everyone else gets the poster
 * frame and presses play. The controls are always there, so a playing loop
 * can be paused (WCAG 2.2.2), and the caption under it is the text
 * alternative a video with no audio track needs (WCAG 1.2.1). Muted and
 * inline because a browser only lets a muted, inline video start without a
 * gesture.
 *
 * Narrated (`captions` set to a path): an explainer with a voiceover. It
 * never starts on its own and never loops: a voice that talks over the page
 * uninvited, or starts again when it ends, is worse than a poster. It plays
 * with sound when pressed, and its WebVTT captions are the default track
 * (WCAG 1.2.2), so the narration reaches a reader who cannot or will not turn
 * the sound on. Chrome shows a default track at once; WebKit leaves it to
 * the reader's own caption setting, which this does not override, so the
 * description under the player says the captions are in the player rather
 * than that they are on. Until it is pressed it fetches only its poster and its
 * captions file: an explainer is a few megabytes that most visitors never
 * play, and `preload="metadata"` let the browser buffer a varying share of it
 * on every page view.
 *
 * `width` and `height` are the file's own, so the box is reserved before the
 * poster loads.
 */
export function DemoVideoPlayer({
  src,
  poster,
  width,
  height,
  label,
  description,
  captions,
  className = "",
}: {
  src: string;
  poster: string;
  width: number;
  height: number;
  /** The player's accessible name, e.g. "Offline checkout demo". */
  label: string;
  /** Shown under the video: what it shows, in one or two sentences. */
  description: string;
  /** A narrated video's English WebVTT captions, e.g. "/videos/x.vtt". */
  captions?: string;
  className?: string;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const descriptionId = useId();
  // One test for "narrated", so an empty path gives a silent demo rather
  // than a voice with no captions track.
  const narrated = Boolean(captions);

  useEffect(() => {
    const video = ref.current;
    if (
      narrated ||
      !video ||
      matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      return;
    }
    // A browser can still refuse (a data saver, an autoplay policy). Nothing
    // is lost when it does: the poster and the play button are what a
    // reduced-motion visitor gets anyway.
    video.play().catch(() => undefined);
  }, [narrated]);

  return (
    <figure className={className}>
      <video
        ref={ref}
        src={src}
        poster={poster}
        width={width}
        height={height}
        controls
        muted={!narrated}
        loop={!narrated}
        playsInline
        preload={narrated ? "none" : "metadata"}
        aria-label={label}
        aria-describedby={descriptionId}
        className="h-auto w-full rounded-xl border border-zinc-800 bg-zinc-950"
      >
        {narrated && (
          <track
            kind="captions"
            src={captions}
            srcLang="en"
            label="English"
            default
          />
        )}
      </video>
      <figcaption
        id={descriptionId}
        className="mt-3 text-sm leading-relaxed text-zinc-400"
      >
        {description}
      </figcaption>
    </figure>
  );
}
