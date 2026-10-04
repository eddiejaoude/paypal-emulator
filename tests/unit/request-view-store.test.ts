/**
 * Saved API Requests views (#354), stored in state.json.
 *
 * Reached through `await import` like every data-dir test here, so the
 * throwaway dir is in place before lib/state-store reads it
 * (tests/support/temp-data-dir.ts).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { MAX_SAVED_VIEWS } from "@/lib/request-filters";

tempDataDir("request-view-store", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

beforeEach(async () => {
  const { setConfig } = await import("@/lib/state-store");
  await setConfig("request_saved_views", "[]");
});

describe("saving a view", () => {
  it("stores the name and the canonical filter, and lists it", async () => {
    const { getSavedRequestViews, saveRequestView } =
      await import("@/lib/request-view-store");
    const outcome = await saveRequestView(
      "  Failed captures  ",
      "endpoint=%2Fcapture&status=failed&page=4",
    );
    expect(outcome.saved).toBe(true);
    const views = await getSavedRequestViews();
    expect(views.map(({ name, query }) => ({ name, query }))).toEqual([
      { name: "Failed captures", query: "status=failed&endpoint=%2Fcapture" },
    ]);
  });

  it("refuses a blank name, a taken name and a query with no filter", async () => {
    const { getSavedRequestViews, saveRequestView } =
      await import("@/lib/request-view-store");
    expect(await saveRequestView("   ", "status=failed")).toMatchObject({
      saved: false,
    });
    expect(await saveRequestView("Everything", "page=2")).toMatchObject({
      saved: false,
    });
    await saveRequestView("Failed", "status=failed");
    expect(await saveRequestView("failed", "target=sandbox")).toMatchObject({
      saved: false,
    });
    expect(await getSavedRequestViews()).toHaveLength(1);
  });

  it("stops at the cap rather than growing without bound", async () => {
    const { getSavedRequestViews, saveRequestView } =
      await import("@/lib/request-view-store");
    for (let i = 0; i < MAX_SAVED_VIEWS; i += 1) {
      await saveRequestView(`View ${i}`, `q=${i}`);
    }
    expect(await saveRequestView("One more", "q=extra")).toMatchObject({
      saved: false,
    });
    expect(await getSavedRequestViews()).toHaveLength(MAX_SAVED_VIEWS);
  });
});

describe("reading and deleting views", () => {
  it("deletes one view by id and leaves the others", async () => {
    const { deleteRequestView, getSavedRequestViews, saveRequestView } =
      await import("@/lib/request-view-store");
    await saveRequestView("A", "status=failed");
    await saveRequestView("B", "target=sandbox");
    const [first] = await getSavedRequestViews();
    await deleteRequestView(first?.id ?? "");
    expect((await getSavedRequestViews()).map((view) => view.name)).toEqual([
      "B",
    ]);
  });

  it("skips a hand-edited entry that is not a view or filters nothing", async () => {
    const { setConfig } = await import("@/lib/state-store");
    const { getSavedRequestViews } = await import("@/lib/request-view-store");
    await setConfig(
      "request_saved_views",
      JSON.stringify([
        { id: "ok", name: "Failed", query: "status=failed&authorization=x" },
        { id: "empty", name: "Nothing", query: "requestBody=%7B%7D" },
        { id: "no-name", name: "", query: "status=failed" },
        "not an object",
      ]),
    );
    expect(await getSavedRequestViews()).toEqual([
      { id: "ok", name: "Failed", query: "status=failed" },
    ]);
  });

  it("shows no views, rather than failing the page, when the stored list is not JSON", async () => {
    const { setConfig } = await import("@/lib/state-store");
    const { getSavedRequestViews } = await import("@/lib/request-view-store");
    await setConfig("request_saved_views", "{not json");
    expect(await getSavedRequestViews()).toEqual([]);
  });
});
