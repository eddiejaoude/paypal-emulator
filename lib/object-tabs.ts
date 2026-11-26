import type { UrlTab } from "@/components/ui/url-tabs";
import { firstParam } from "@/lib/search-params";

/**
 * The tabs an object page offers, in one place so every page names them the
 * same and reads `?tab=` the same way: the subscription page (#1218), then
 * the payment, invoice, payout and customer pages (#1223).
 *
 * The ids are public URL surface (`?tab=json` is what the object inspector
 * redirects to), and Overview is always the default: an absent, unknown or
 * repeated-and-unknown `?tab=` lands on it, so every link that predates the
 * tabs opens the page it always opened.
 */

export type ObjectTabId = "overview" | "json" | "logs" | "events";

export const OBJECT_TAB_LABELS: Record<ObjectTabId, string> = {
  overview: "Overview",
  json: "Resource JSON (as your app receives it)",
  logs: "Logs",
  events: "Events",
};

/** Every tab, for a page whose resource PayPal can return. */
export const RESOURCE_TABS = [
  "overview",
  "json",
  "logs",
  "events",
] as const satisfies readonly ObjectTabId[];

/**
 * The tab `?tab=` names, when this page has it; Overview (the first tab)
 * otherwise. The first value of a repeated parameter wins (firstParam).
 */
export function selectedTab<Id extends ObjectTabId>(
  raw: string | string[] | undefined,
  tabs: readonly [Id, ...Id[]],
): Id {
  const requested = firstParam(raw);
  return tabs.find((tab) => tab === requested) ?? tabs[0];
}

/**
 * The links UrlTabs renders, from the page's own address: Overview is the
 * bare URL, so the address a list row opens is the address of the default
 * tab.
 */
export function tabLinks<Id extends ObjectTabId>(
  href: string,
  tabs: readonly Id[],
): UrlTab<Id>[] {
  return tabs.map((id) => ({
    id,
    label: OBJECT_TAB_LABELS[id],
    href: id === "overview" ? href : `${href}?tab=${id}`,
  }));
}
