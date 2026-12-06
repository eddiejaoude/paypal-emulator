import type { ComponentProps } from "react";
import { withBasePath } from "@/lib/docs-site.mjs";
import { DemoVideoPlayer } from "@/components/ui/demo-video-player";

/**
 * A demo recording on the landing page and in the docs; the player and its
 * two kinds, silent and narrated, are in demo-video-player.tsx.
 *
 * This server half exists for the public docs site (#1434). Next adds the
 * site's base path to links, not to a video `src`, poster or captions file
 * written by hand, and the player runs in the browser, where the base path
 * is unknown. So the paths get it here. An empty `captions` stays empty: it
 * is what makes a demo silent.
 */
export function DemoVideo({
  src,
  poster,
  captions,
  ...rest
}: ComponentProps<typeof DemoVideoPlayer>) {
  return (
    <DemoVideoPlayer
      {...rest}
      src={withBasePath(src)}
      poster={withBasePath(poster)}
      captions={captions ? withBasePath(captions) : captions}
    />
  );
}
