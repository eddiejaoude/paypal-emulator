"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { ButtonLink } from "@/components/ui/button";
import { onTabKeyDown } from "@/components/ui/tab-keys";
import {
  SETTINGS_TABS,
  tabForAnchor,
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
  /** Whether the URL's `tab` parameter named a real tab. */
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
    <>
      <div
        role="tablist"
        aria-label="Settings sections"
        onKeyDown={onTabKeyDown}
        // `p-1.5`, not the `p-1` the wizard's tablists use: the focus ring is
        // 2px with a 2px offset, and 4px of padding clipped the leftmost
        // tab's ring against the container border.
        //
        // `w-fit` from `sm:` up. `flex-1` spread four 7-to-15-character
        // labels across 283px boxes each at 1440, which reads as a bar of
        // four buttons rather than a tab strip — and made the selected pill a
        // large low-contrast rectangle. Below `sm:` the 2x2 grid keeps the
        // full width, where there is none to spare.
        className="grid grid-cols-2 gap-1 rounded-lg border border-zinc-800 bg-zinc-900 p-1.5 sm:flex sm:w-fit"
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
            //
            // The border is the selected cue, borrowed from the "Client
            // flavour" sub-tabs in connect-wizard.tsx: `bg-zinc-800` alone is
            // 1.19:1 against the tablist's own `bg-zinc-900` — and is that
            // container's border colour too, so the pill read as part of the
            // frame. `border-zinc-600` measures 2.29:1 against it and adds an
            // edge rather than another shade of grey.
            //
            // Hover is scoped to the UNSELECTED tabs. The ghost variant's
            // `hover:text-zinc-200` landed on all four regardless of state,
            // so hovering an unselected tab brought it to within 1.22:1 of
            // the selected label while hovering the SELECTED tab made it
            // dimmer than at rest (#fafafa -> #e4e4e7).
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
        className="flex flex-col gap-6"
      >
        {children}
      </div>
    </>
  );
}
