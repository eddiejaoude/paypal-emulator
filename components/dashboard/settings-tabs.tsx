"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { UrlTabs } from "@/components/ui/url-tabs";
import {
  SETTINGS_TABS,
  tabForAnchor,
  type SettingsTabId,
} from "@/app/dashboard/settings/tabs";

/**
 * `?tab=` first, then whatever else was on the URL — a filter or a deep-link
 * parameter another feature adds has to survive a tab switch.
 */
const tabHref = (id: SettingsTabId, query: string) =>
  `/dashboard/settings?tab=${id}${query ? `&${query}` : ""}`;

interface Props {
  /** The tab `?tab=` resolved to. */
  selected: SettingsTabId;
  /** Whether the URL's `tab` parameter named a real tab. */
  explicit: boolean;
  /** The page's other query parameters, already serialised without `tab`. */
  query: string;
  /** The selected tab's sections, rendered on the server. */
  children: React.ReactNode;
}

/**
 * The Settings page's tablist (components/ui/url-tabs.tsx), and the one panel
 * that is mounted.
 *
 * `?tab=` is the single source of truth (app/dashboard/settings/tabs.ts says
 * why), which UrlTabs keeps by making each tab a link. What this adds is the
 * old `#anchor` bookmark, which the server never sees.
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
    // actually in the document. That second step is also why a cold
    // `#chaos` paints Sandbox for a beat before Testing replaces it — the
    // server cannot see the fragment, so the correction can only happen
    // here. A URL that named a real tab has already decided, so it is left
    // alone; one whose `?tab=` matched nothing decided nothing, and the
    // anchor still gets its say.
    //
    // The fragment is compared RAW. `decodeURIComponent` threw URIError on
    // `#%`, and a throw in an effect reaches app/dashboard/error.tsx — so a
    // mistyped fragment replaced the whole page with "went wrong loading
    // this page". Anchors are ASCII ids; there is nothing to decode.
    const anchor = window.location.hash.slice(1);
    if (!anchor) return;
    // Validated against the tab list inside tabForAnchor: a plain-object
    // lookup answered `#constructor` with Object.prototype.constructor and
    // put `?tab=function Object() { [native code] }` in the address bar.
    const owner = tabForAnchor(anchor);
    if (!owner) return;
    if (owner === selected) {
      document.getElementById(anchor)?.scrollIntoView();
      return;
    }
    if (explicit) return;
    router.replace(`${tabHref(owner, query)}#${anchor}`, { scroll: false });
  }, [selected, explicit, query, router]);

  return (
    <UrlTabs
      label="Settings sections"
      idPrefix="settings"
      tabs={SETTINGS_TABS.map((t) => ({
        id: t.id,
        label: t.label,
        href: tabHref(t.id, query),
      }))}
      selected={selected}
      panelClassName="flex flex-col gap-6"
    >
      {children}
    </UrlTabs>
  );
}
