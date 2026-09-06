"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { ButtonLink } from "@/components/ui/button";
import { onTabKeyDown } from "@/components/ui/tab-keys";
import {
  SECTION_TAB,
  SETTINGS_TABS,
  type SettingsTabId,
} from "@/app/dashboard/settings/tabs";

const tabDomId = (id: SettingsTabId) => `settings-tab-${id}`;
const panelDomId = (id: SettingsTabId) => `settings-panel-${id}`;

/**
 * `?tab=` first, then whatever else was on the URL — a filter or a deep-link
 * parameter another feature adds has to survive a tab switch.
 */
const tabHref = (id: SettingsTabId, query: string) =>
  `/dashboard/settings?tab=${id}${query ? `&${query}` : ""}`;

interface Props {
  /** The tab `?tab=` resolved to. */
  selected: SettingsTabId;
  /** Whether the URL actually carried a `tab` parameter. */
  explicit: boolean;
  /** The page's other query parameters, already serialised without `tab`. */
  query: string;
  /** The selected tab's sections, rendered on the server. */
  children: React.ReactNode;
}

/**
 * The Settings page's tablist, and the one panel that is mounted.
 *
 * The tabs are links, not buttons: `?tab=` is the single source of truth
 * (app/dashboard/settings/tabs.ts says why), so switching tabs has to be a
 * navigation. Anything else would leave the URL disagreeing with the screen
 * the moment a Server Action on one of these sections revalidated the page.
 * Links also give middle-click, the back button and "copy link address" for
 * free.
 */
export function SettingsTabs({ selected, explicit, query, children }: Props) {
  const router = useRouter();

  useEffect(() => {
    // The hash fallback. `/dashboard/settings#chaos` — an old bookmark, and
    // the href the header's chaos chip shipped with before this page had
    // tabs — never sends its hash to the server, so the page would resolve
    // to the default tab and hide the very section the link named.
    //
    // Two steps, because the anchor cannot be scrolled to until its panel is
    // mounted: navigate to the owning tab, then scroll once the section is
    // actually in the document. A URL that names a tab has already decided,
    // so it is left alone.
    const anchor = decodeURIComponent(window.location.hash.slice(1));
    if (!anchor) return;
    const owner = SECTION_TAB[anchor];
    if (!owner) return;
    if (owner === selected) {
      document.getElementById(anchor)?.scrollIntoView();
      return;
    }
    if (explicit) return;
    router.replace(`${tabHref(owner, query)}#${anchor}`, { scroll: false });
  }, [selected, explicit, query, router]);

  return (
    <>
      <div
        role="tablist"
        aria-label="Settings sections"
        onKeyDown={onTabKeyDown}
        className="grid grid-cols-2 gap-1 rounded-lg border border-zinc-800 bg-zinc-900 p-1 sm:flex"
      >
        {SETTINGS_TABS.map((t) => (
          <ButtonLink
            key={t.id}
            href={tabHref(t.id, query)}
            variant="ghost"
            size="none"
            role="tab"
            id={tabDomId(t.id)}
            aria-selected={t.id === selected}
            // Only the selected tab's panel is mounted, so only the selected
            // tab can honestly point at one.
            aria-controls={t.id === selected ? panelDomId(t.id) : undefined}
            tabIndex={t.id === selected ? 0 : -1}
            // A tab's selected paint is state, not a button weight, so it
            // stays here rather than in the variant.
            className={`flex-1 rounded-md px-3 py-2 text-center text-xs font-medium ${
              t.id === selected ? "bg-zinc-800 text-zinc-50" : ""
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
        className="flex flex-col gap-6"
      >
        {children}
      </div>
    </>
  );
}
