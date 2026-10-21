import {
  IconPayments,
  IconSubscriptions,
  IconWebhooks,
} from "@/components/ui/icons";
import type { ActivityKind, ActivityStatus } from "@/types";
import type { ReactNode } from "react";

/**
 * The glyph and the colour an activity feed row reads with (#146).
 *
 * Two maps, both keyed on the closed unions in types/index.ts — the same
 * pattern as the rail's `NAV_ICONS: Record<NavKey, ReactNode>`: a new item
 * kind or status is then a type error here rather than a blank square on
 * screen.
 *
 * It lives beside the sidebar rather than inside it because the Activity page
 * renders the same rows, and the whole point of one feed builder is that the
 * two surfaces cannot disagree — including about what a webhook looks like.
 * No "use client": these are static SVGs, so the server-rendered page pays
 * nothing for them.
 */

/** One glyph per feed source. Reused from the rail's own nav icons. */
export const ACTIVITY_ICONS: Record<ActivityKind, ReactNode> = {
  payment: <IconPayments size={14} />,
  webhook: <IconWebhooks size={14} />,
  subscriber: <IconSubscriptions size={14} />,
};

/**
 * The status colour, applied to the glyph through `currentColor` — the dot's
 * palette, on the glyph that replaced it.
 */
export const ACTIVITY_STATUS_COLOUR: Record<ActivityStatus, string> = {
  ok: "text-green-400",
  pending: "text-amber-400",
  failed: "text-red-400",
  blocked: "text-orange-400",
  neutral: "text-zinc-500",
};

/**
 * The status half of what the icon says out loud ("webhook, failed"). The
 * kind half is the `ActivityKind` value itself, which already reads as a
 * word. The Activity page's groups print the same word beside the icon, so
 * the outcome a screen reader hears is the one a sighted reader sees.
 */
export const ACTIVITY_STATUS_NAME: Record<ActivityStatus, string> = {
  ok: "completed",
  pending: "pending",
  failed: "failed",
  blocked: "blocked",
  neutral: "closed",
};

/**
 * A feed row's type icon, coloured by how the item went.
 *
 * The icon REPLACES the colour dot rather than joining it: the rail is 14rem
 * and both lines of a row already truncate, so a second glyph would cost
 * ~22px of about 120px of text room. One glyph in the dot's slot says what
 * happened and how it went in the width the dot already occupied — and adds
 * a non-colour channel for the type, which a coloured dot never had.
 *
 * The wrapper carries the accessible name, so status stops being colour-only
 * too: the SVGs themselves are `aria-hidden`.
 */
export function ActivityIcon({
  kind,
  status,
}: {
  kind: ActivityKind;
  status: ActivityStatus;
}) {
  return (
    <span
      role="img"
      aria-label={`${kind}, ${ACTIVITY_STATUS_NAME[status]}`}
      className={`flex h-4 w-4 flex-shrink-0 items-center justify-center ${ACTIVITY_STATUS_COLOUR[status]}`}
    >
      {ACTIVITY_ICONS[kind]}
    </span>
  );
}
