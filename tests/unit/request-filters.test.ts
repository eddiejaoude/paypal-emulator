/**
 * The API Requests filter as it travels through a URL (#354): what the page
 * accepts from a query string, what it writes back, and what a saved view
 * may hold.
 */
import { describe, expect, it } from "vitest";
import {
  activeFilters,
  apiLogFilterHref,
  apiLogFilterQuery,
  BUILT_IN_VIEWS,
  canonicalViewQuery,
  disclosedFilterCount,
  isIdOnlyFilter,
  ORIGIN_FILTERS,
  parseApiLogFilter,
  withoutIdFilters,
} from "@/lib/request-filters";
import { MAX_PARAM_VALUE } from "@/lib/search-params";

/** One Health page window, as the Health page links with it. */
const WINDOW = {
  from: "2026-10-01T09:00:00.000Z",
  to: "2026-10-01T10:00:00.000Z",
};

describe("reading a filter from the URL", () => {
  it("keeps the values it recognises and drops the rest", () => {
    expect(
      parseApiLogFilter({
        method: "post",
        status: "failed",
        target: "sandbox",
        since: "1h",
        endpoint: " /capture ",
      }),
    ).toEqual({
      method: "POST",
      status: "failed",
      target: "sandbox",
      since: "1h",
      endpoint: "/capture",
    });
    // A method the proxy never records, a status group, target and window
    // that do not exist: each would otherwise filter on a value no row has.
    expect(
      parseApiLogFilter({
        method: "TRACE",
        status: "418",
        target: "live",
        since: "1y",
      }),
    ).toEqual({});
  });

  it("treats a blank or whitespace value as no filter at all", () => {
    expect(
      parseApiLogFilter({ q: "", requestId: "   ", resource: undefined }),
    ).toEqual({});
  });

  it("answers a repeated parameter with its first value", () => {
    expect(parseApiLogFilter({ resource: ["ORDER-A", "ORDER-B"] })).toEqual({
      resource: "ORDER-A",
    });
  });

  it("caps an oversized value rather than passing it to a query", () => {
    const long = "x".repeat(MAX_PARAM_VALUE + 50);
    expect(parseApiLogFilter({ q: long }).q).toHaveLength(MAX_PARAM_VALUE);
  });

  it("ignores a resource kind that arrives without a resource id", () => {
    expect(parseApiLogFilter({ kind: "order" })).toEqual({});
    expect(parseApiLogFilter({ resource: "5O190127", kind: "order" })).toEqual({
      resource: "5O190127",
      kind: "order",
    });
    expect(
      parseApiLogFilter({ resource: "5O190127", kind: "not-a-kind" }),
    ).toEqual({ resource: "5O190127" });
  });

  it("keeps a workflow's recorded call id as an exact filter", () => {
    expect(parseApiLogFilter({ log: "req-1-abc" })).toEqual({
      log: "req-1-abc",
    });
  });

  it("keeps an error group handle only in the inbox's shape", () => {
    expect(parseApiLogFilter({ errorGroup: "0123456789abcdef" })).toEqual({
      errorGroup: "0123456789abcdef",
    });
    expect(parseApiLogFilter({ errorGroup: "ORDER-1" })).toEqual({});
  });

  it("keeps a Health count only with its whole window, and only an API one", () => {
    expect(parseApiLogFilter({ health: "api:not-found", ...WINDOW })).toEqual({
      health: "api:not-found",
      ...WINDOW,
    });
    // A count without its window, a window that runs backwards, an outcome
    // the API metric does not have, and a webhook count, which is the
    // Webhooks page's to answer: each is dropped whole, never in part.
    for (const params of [
      { health: "api:not-found", from: WINDOW.from },
      { health: "api:not-found", from: WINDOW.to, to: WINDOW.from },
      { health: "api:teapot", ...WINDOW },
      { health: "handler:5xx", ...WINDOW },
      { from: WINDOW.from, to: WINDOW.to },
    ]) {
      expect(parseApiLogFilter(params)).toEqual({});
    }
  });

  it("keeps every sender the Sent by filter offers, as written", () => {
    for (const origin of ORIGIN_FILTERS) {
      expect(parseApiLogFilter({ origin }), origin).toEqual({ origin });
    }
    expect(ORIGIN_FILTERS).toContain("app");
    expect(ORIGIN_FILTERS).toContain("mcp");
  });

  it.each([
    ["unlisted, which names no sender anyone can pick", "unlisted"],
    ["a sender in the wrong case", "Explorer"],
    ["an empty value", ""],
    ["a word that is no sender", "nobody"],
  ])("drops a Sent by value that is %s", (_, origin) => {
    expect(parseApiLogFilter({ origin })).toEqual({});
  });
});

describe("writing a filter back to the URL", () => {
  it("writes one canonical order, whatever order the keys were given in", () => {
    const a = parseApiLogFilter({ since: "1h", status: "failed", q: "cap" });
    const b = parseApiLogFilter({ q: "cap", status: "failed", since: "1h" });
    expect(apiLogFilterQuery(a)).toBe("q=cap&status=failed&since=1h");
    expect(apiLogFilterQuery(b)).toBe(apiLogFilterQuery(a));
  });

  it("links to the bare page when nothing is filtered", () => {
    expect(apiLogFilterHref({})).toBe("/dashboard/requests");
  });

  it("writes the sender straight after the target", () => {
    expect(
      apiLogFilterQuery({
        since: "1h",
        endpoint: "/capture",
        origin: "app",
        target: "sandbox",
        status: "failed",
      }),
    ).toBe(
      "status=failed&target=sandbox&origin=app&endpoint=%2Fcapture&since=1h",
    );
  });

  it("round-trips through the parser unchanged", () => {
    const filter = parseApiLogFilter({
      q: "a&b=c d",
      errorCode: "INSTRUMENT_DECLINED",
      resource: "5O190127",
      kind: "order",
      log: "req-1-abc",
    });
    const params = Object.fromEntries(
      new URLSearchParams(apiLogFilterQuery(filter)),
    );
    expect(parseApiLogFilter(params)).toEqual(filter);
  });
});

describe("the active filter chips", () => {
  it("removes one filter per chip and keeps every other", () => {
    const chips = activeFilters({ status: "failed", target: "sandbox" });
    expect(chips.map((chip) => [chip.label, chip.value])).toEqual([
      ["Status", "Failed (any error)"],
      ["Target", "sandbox"],
    ]);
    expect(chips[0]?.removeHref).toBe("/dashboard/requests?target=sandbox");
    expect(chips[1]?.removeHref).toBe("/dashboard/requests?status=failed");
  });

  it("names the sender on its chip, and removing it keeps the other filters", () => {
    const app = activeFilters({ status: "failed", origin: "app" });
    expect(app.map((chip) => [chip.label, chip.value])).toEqual([
      ["Status", "Failed (any error)"],
      ["Sent by", "Your app"],
    ]);
    expect(app[0]?.removeHref).toBe("/dashboard/requests?origin=app");
    expect(app[1]?.removeHref).toBe("/dashboard/requests?status=failed");
    expect(
      activeFilters({ origin: "explorer" }).map((chip) => [
        chip.label,
        chip.value,
      ]),
    ).toEqual([["Sent by", "API Explorer"]]);
  });

  it("leaves the id lookup to its own header, and keeps it on every remove link", () => {
    const chips = activeFilters({
      resource: "5O190127",
      kind: "order",
      method: "POST",
    });
    expect(chips.map((chip) => chip.key)).toEqual(["method"]);
    expect(chips[0]?.removeHref).toBe(
      "/dashboard/requests?resource=5O190127&kind=order",
    );
  });

  it("shows a request id beside a resource as a chip, so the header names one id", () => {
    const chips = activeFilters({
      resource: "5O190127",
      kind: "order",
      requestId: "R-1",
    });
    expect(chips.map((chip) => [chip.label, chip.value])).toEqual([
      ["PayPal-Request-Id", "R-1"],
    ]);
    expect(chips[0]?.removeHref).toBe(
      "/dashboard/requests?resource=5O190127&kind=order",
    );
  });

  it("describes an error group in the header alone, and as a chip beside an id", () => {
    expect(activeFilters({ errorGroup: "0123456789abcdef" })).toEqual([]);
    expect(isIdOnlyFilter({ errorGroup: "0123456789abcdef" })).toBe(true);
    const chips = activeFilters({
      requestId: "R-1",
      errorGroup: "0123456789abcdef",
    });
    expect(chips.map((chip) => [chip.label, chip.value])).toEqual([
      ["Error group", "0123456789abcdef"],
    ]);
    expect(chips[0]?.removeHref).toBe("/dashboard/requests?requestId=R-1");
  });

  it("names an error group chip by its failure when the page knows it", () => {
    const chips = activeFilters(
      { requestId: "R-1", errorGroup: "0123456789abcdef", status: "failed" },
      { errorGroup: "Not found. GET /v2/checkout/orders/{id}" },
    );
    expect(chips.map((chip) => [chip.label, chip.value])).toEqual([
      ["Status", "Failed (any error)"],
      ["Error group", "Not found. GET /v2/checkout/orders/{id}"],
    ]);
  });

  it("describes a Health count in the header alone, and as one chip beside an id", () => {
    const count = { health: "api:not-found", ...WINDOW } as const;
    expect(activeFilters(count)).toEqual([]);
    expect(isIdOnlyFilter(count)).toBe(true);
    const chips = activeFilters({ requestId: "R-1", ...count });
    expect(chips.map((chip) => [chip.label, chip.value])).toEqual([
      [
        "Health count",
        "Not found, 2026-10-01 10:00 to 2026-10-01 11:00 (Europe/London)",
      ],
    ]);
    // Its window leaves with it: a window without its count is no filter.
    expect(chips[0]?.removeHref).toBe("/dashboard/requests?requestId=R-1");
    expect(withoutIdFilters({ ...count, status: "failed" })).toEqual({
      status: "failed",
    });
  });

  it("drops the header's id, kind included, and keeps every other filter", () => {
    expect(
      withoutIdFilters({
        resource: "5O190127",
        kind: "order",
        status: "failed",
      }),
    ).toEqual({ status: "failed" });
    expect(
      withoutIdFilters({
        resource: "5O190127",
        kind: "order",
        requestId: "R-1",
      }),
    ).toEqual({ requestId: "R-1" });
  });
});

describe("which filters are an id lookup", () => {
  it("is an id lookup only when one id and nothing else is filtered", () => {
    expect(isIdOnlyFilter({ resource: "X", kind: "order" })).toBe(true);
    expect(isIdOnlyFilter({ resource: "X" })).toBe(true);
    expect(isIdOnlyFilter({ requestId: "R" })).toBe(true);
    expect(isIdOnlyFilter({ resource: "X", requestId: "R" })).toBe(false);
    expect(isIdOnlyFilter({ resource: "X", status: "failed" })).toBe(false);
    expect(isIdOnlyFilter({})).toBe(false);
  });
});

describe("which filters open the Filters disclosure", () => {
  it("counts nothing unfiltered or for the search alone, which has its own row", () => {
    expect(disclosedFilterCount({})).toBe(0);
    expect(disclosedFilterCount({ q: "capture" })).toBe(0);
  });

  it("counts each field inside the disclosure that holds a value", () => {
    expect(disclosedFilterCount({ status: "failed", target: "sandbox" })).toBe(
      2,
    );
    expect(
      disclosedFilterCount({ q: "capture", status: "failed", since: "1h" }),
    ).toBe(2);
  });

  it("counts a resource id, its field, but not the kind riding beside it", () => {
    expect(disclosedFilterCount({ resource: "X", kind: "order" })).toBe(1);
  });

  it("counts nothing for the ids another page links with as hidden inputs", () => {
    expect(disclosedFilterCount({ log: "req-1" })).toBe(0);
    expect(disclosedFilterCount({ errorGroup: "0000000000000000" })).toBe(0);
    expect(disclosedFilterCount({ health: "api:all", ...WINDOW })).toBe(0);
  });

  it("counts the sender, a field inside the disclosure", () => {
    expect(disclosedFilterCount({ origin: "app" })).toBe(1);
    expect(disclosedFilterCount({ origin: "mcp", status: "failed" })).toBe(2);
  });
});

describe("what a saved view may hold", () => {
  it("keeps only filter keys, so no body or header can be stored in one", () => {
    expect(
      canonicalViewQuery(
        "status=failed&requestBody=%7B%22card%22%3A1%7D&authorization=Bearer+x&page=3",
      ),
    ).toBe("status=failed");
  });

  it("is empty when the query applies no filter", () => {
    expect(canonicalViewQuery("page=2&unknown=1")).toBe("");
  });

  it("keeps the sender a view was saved with", () => {
    expect(canonicalViewQuery("origin=workflow&page=2")).toBe(
      "origin=workflow",
    );
    expect(canonicalViewQuery("origin=unlisted")).toBe("");
  });

  it("ships My app only and Agent calls as views that survive a re-read", () => {
    const views = new Map(BUILT_IN_VIEWS.map((view) => [view.name, view]));
    expect(views.get("My app only")?.query).toBe("origin=app");
    expect(views.get("Agent calls")?.query).toBe("origin=mcp");
    for (const view of BUILT_IN_VIEWS) {
      expect(canonicalViewQuery(view.query), view.name).toBe(view.query);
    }
  });
});
