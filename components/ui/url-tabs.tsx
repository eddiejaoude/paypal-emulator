"use client";

import { ButtonLink } from "@/components/ui/button";
import { onTabKeyDown } from "@/components/ui/tab-keys";

/** One tab: its id in `?tab=`, its label, and the URL that selects it. */
export interface UrlTab<Id extends string> {
  id: Id;
  label: string;
  /** The page with this tab selected, every other query parameter kept. */
  href: string;
}

interface Props<Id extends string> {
  /** The tablist's accessible name, e.g. "Settings sections". */
  label: string;
  /** Prefix for the tab and panel element ids, unique on the page. */
  idPrefix: string;
  tabs: readonly UrlTab<Id>[];
  /** The tab `?tab=` resolved to. */
  selected: Id;
  /** The selected tab's content, rendered on the server. */
  children: React.ReactNode;
  /** Classes for the panel, which holds `children`. */
  panelClassName?: string;
}

/**
 * A tablist whose selection lives in the URL, and the one panel that is
 * mounted: the Settings page (#274) and the subscription page (#1218), and
 * the object inspector after them (#1223).
 *
 * The tabs are links, not buttons: `?tab=` is the single source of truth, so
 * switching tabs is a navigation. Anything else would leave the URL
 * disagreeing with the screen the moment a Server Action on the panel
 * revalidated the page, and a reload would land on the default tab. Links
 * also give middle-click, the back button and "copy link address" for free.
 *
 * WAI-ARIA tabs with selection following focus (tab-keys.ts): arrows move
 * between the tabs, Home and End jump to the ends, Space activates, only the
 * selected tab is in the tab order, and only it points at a panel, because
 * only its panel is mounted.
 */
export function UrlTabs<Id extends string>({
  label,
  idPrefix,
  tabs,
  selected,
  children,
  panelClassName,
}: Props<Id>) {
  const tabDomId = (id: Id) => `${idPrefix}-tab-${id}`;
  const panelDomId = (id: Id) => `${idPrefix}-panel-${id}`;

  return (
    <>
      <div
        role="tablist"
        aria-label={label}
        onKeyDown={onTabKeyDown}
        // `p-1.5`, not the `p-1` the wizard's tablists use: the focus ring is
        // 2px with a 2px offset, and 4px of padding clipped the leftmost
        // tab's ring against the container border.
        //
        // `w-fit` from `sm:` up, two columns below it. The Settings strip set
        // the rule: `flex-1` spread its four short labels across 283px boxes
        // each at 1440, which read as a bar of buttons rather than a tab
        // strip and made the selected pill a large low-contrast rectangle.
        // Any strip keeps it for the same reason, whatever its tab count or
        // label length (the subscription page has two tabs, one of them 38
        // characters); below `sm:` the grid keeps the full width, where
        // there is none to spare.
        className="grid grid-cols-2 gap-1 rounded-lg border border-zinc-800 bg-zinc-900 p-1.5 sm:flex sm:w-fit"
      >
        {tabs.map((t) => (
          <ButtonLink
            key={t.id}
            href={t.href}
            variant="ghost"
            size="none"
            role="tab"
            id={tabDomId(t.id)}
            aria-selected={t.id === selected}
            aria-controls={t.id === selected ? panelDomId(t.id) : undefined}
            tabIndex={t.id === selected ? 0 : -1}
            // A tab's selected paint is state, not a button weight, so it
            // stays here rather than in the variant.
            //
            // The border is the selected cue, borrowed from the "Client
            // flavor" sub-tabs in connect-wizard.tsx: `bg-zinc-800` alone is
            // 1.19:1 against the tablist's own `bg-zinc-900`, and is that
            // container's border colour too, so the pill read as part of the
            // frame. `border-zinc-600` measures 2.29:1 against it and adds an
            // edge rather than another shade of grey.
            //
            // Hover is scoped to the UNSELECTED tabs. The ghost variant's
            // `hover:text-zinc-200` landed on all of them regardless of
            // state, so hovering an unselected tab brought it to within
            // 1.22:1 of the selected label while hovering the SELECTED tab
            // made it dimmer than at rest (#fafafa -> #e4e4e7).
            className={`rounded-md border px-3 py-2 text-center text-xs font-medium ${
              t.id === selected
                ? "border-zinc-600 bg-zinc-800 text-zinc-50 hover:text-zinc-50"
                : "border-transparent hover:text-zinc-300"
            }`}
          >
            {t.label}
          </ButtonLink>
        ))}
      </div>

      <div
        role="tabpanel"
        id={panelDomId(selected)}
        aria-labelledby={tabDomId(selected)}
        className={panelClassName}
      >
        {children}
      </div>
    </>
  );
}
