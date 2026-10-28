import "server-only";

import { randomUUID } from "node:crypto";
import { getConfig, setConfig } from "@/lib/state-store";
import {
  canonicalViewQuery,
  MAX_SAVED_VIEWS,
  MAX_VIEW_NAME,
  type RequestView,
} from "@/lib/request-filters";

/**
 * The API Requests page's saved views (#354), kept in state.json beside the
 * other shared settings rather than in a per-environment database: a view is
 * a question ("failed sandbox captures"), not data, so it should still be
 * there after switching between the emulator and a sandbox app.
 *
 * What is stored is a name and a canonical filter query and nothing else.
 * The query is rebuilt through the page's own parser on the way in AND on the
 * way out, so a hand-edited state.json cannot smuggle a key the page does not
 * know into a link, and no body, header or credential is ever part of one.
 */

const SAVED_VIEWS_KEY = "request_saved_views";

/**
 * The stored views, oldest first. An entry that is not a view, or whose query
 * no longer means any filter, is skipped: it would render as a link to the
 * unfiltered page under a name promising otherwise.
 */
export async function getSavedRequestViews(): Promise<RequestView[]> {
  const raw = await getConfig(SAVED_VIEWS_KEY, "[]");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    console.warn(
      "[paypal-emulator] request views: state.json holds saved views that are not JSON, so none are shown.",
      cause,
    );
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry: unknown): RequestView[] => {
    if (!entry || typeof entry !== "object") return [];
    const { id, name, query } = entry as Record<string, unknown>;
    if (typeof id !== "string" || typeof name !== "string") return [];
    if (typeof query !== "string") return [];
    const canonical = canonicalViewQuery(query);
    const trimmed = name.trim().slice(0, MAX_VIEW_NAME);
    if (!id || !trimmed || !canonical) return [];
    return [{ id, name: trimmed, query: canonical }];
  });
}

export type SaveViewOutcome =
  { saved: true; view: RequestView } | { saved: false; reason: string };

/**
 * Save the filters in `query` under `name`. Refused, with the sentence the
 * form shows, when the name is blank, taken, or the list is full, and when
 * the query applies no filter: a view of the whole log is the page itself.
 */
export async function saveRequestView(
  name: string,
  query: string,
): Promise<SaveViewOutcome> {
  const trimmed = name.trim();
  if (!trimmed) {
    return { saved: false, reason: "Name the view before saving it." };
  }
  if (trimmed.length > MAX_VIEW_NAME) {
    return {
      saved: false,
      reason: `Use a name of ${MAX_VIEW_NAME} characters or fewer.`,
    };
  }
  const canonical = canonicalViewQuery(query);
  if (!canonical) {
    return {
      saved: false,
      reason: "Apply at least one filter, then save the view.",
    };
  }
  const views = await getSavedRequestViews();
  const lower = trimmed.toLowerCase();
  if (views.some((view) => view.name.toLowerCase() === lower)) {
    return {
      saved: false,
      reason: `A view named "${trimmed}" already exists. Pick another name or delete that view first.`,
    };
  }
  if (views.length >= MAX_SAVED_VIEWS) {
    return {
      saved: false,
      reason: `PayPal Emulator keeps ${MAX_SAVED_VIEWS} saved views. Delete one to save another.`,
    };
  }
  const view: RequestView = {
    id: randomUUID(),
    name: trimmed,
    query: canonical,
  };
  await setConfig(SAVED_VIEWS_KEY, JSON.stringify([...views, view]));
  return { saved: true, view };
}

/** Delete one saved view. Deleting one that is already gone is not an error. */
export async function deleteRequestView(id: string): Promise<void> {
  const views = await getSavedRequestViews();
  await setConfig(
    SAVED_VIEWS_KEY,
    JSON.stringify(views.filter((view) => view.id !== id)),
  );
}
