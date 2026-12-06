"use client";

import { useEffect, useId, useRef } from "react";

/**
 * A short, silent demo recording (#1428), on the landing page and in the docs.
 *
 * It starts on its own only for a visitor who has not asked for reduced
 * motion; everyone else gets the poster frame and presses play. The controls
 * are always there, so a playing loop can be paused (WCAG 2.2.2), and the
 * caption is the text alternative a video with no audio track needs
 * (WCAG 1.2.1): it says what the recording shows.
 *
 * Muted and inline because a browser only lets a muted, inline video start
 * without a gesture. `width` and `height` are the file's own, so the box is
 * reserved before the poster loads.
 */
export function DemoVideo({
  src,
  poster,
  width,
  height,
  label,
  description,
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
  className?: string;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const descriptionId = useId();

  useEffect(() => {
    const video = ref.current;
    if (!video || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      return;
    }
    // A browser can still refuse (a data saver, an autoplay policy). Nothing
    // is lost when it does: the poster and the play button are what a
    // reduced-motion visitor gets anyway.
    video.play().catch(() => undefined);
  }, []);

  return (
    <figure className={className}>
      <video
        ref={ref}
        src={src}
        poster={poster}
        width={width}
        height={height}
        controls
        muted
        loop
        playsInline
        preload="metadata"
        aria-label={label}
        aria-describedby={descriptionId}
        className="h-auto w-full rounded-xl border border-zinc-800 bg-zinc-950"
      />
      <figcaption
        id={descriptionId}
        className="mt-3 text-sm leading-relaxed text-zinc-400"
      >
        {description}
      </figcaption>
    </figure>
  );
}
