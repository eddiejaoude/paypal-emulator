/**
 * The per-operation replay table (lib/emulator/idempotent-replay.ts), held to
 * two things a reader cannot check by reading it.
 *
 * 1. The bijection. Every POST and PATCH the router serves has a row, and
 *    every row names a route the router serves. A missing row does not fail
 *    loudly — it falls to DEFAULT_REPLAY_RULE, and the operation quietly replays
 *    whatever it answered — so the gap has to be found here or not at all.
 *    One direction is held against the router itself: every row's path is
 *    dispatched, and an answer of "No mock handler" fails. The other is held
 *    against the hand-maintained route list the OpenAPI census reads, which
 *    is a list somebody types rather than anything derived from the router
 *    (tests/support/hand-maintained-routes.ts says so at length), so a route
 *    added to the router and to neither stays unheld.
 *
 * 2. The docs. app/docs/emulator/page.mdx prints a slice of this table, and
 *    app/docs/failure-simulation/page.mdx names the capture's replay status in
 *    prose. Both stated one global rule for every operation until this table
 *    replaced it, and nothing but a reader's memory tied them to the code,
 *    which is what issue #283 item 5 is. The check is deliberately mechanical
 *    and narrow: the cells of that one docs table, and the one sentence that
 *    quotes a status. It does not try to diff prose.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import {
  DEFAULT_REPLAY_RULE,
  REPLAY_RULES,
  replayRuleFor,
  replayReadSegments,
  replayResourceId,
  replayStatusFor,
  type ReplayRule,
} from "@/lib/emulator/idempotent-replay";
import { asObject, type EmulatorResponse } from "@/lib/emulator/wire";
import type * as RouterModule from "@/lib/emulator/handlers/router";
import { HAND_MAINTAINED_ROUTES } from "../support/hand-maintained-routes";

// The dispatch guard below reaches the store, so the file runs against a
// throwaway data dir rather than the developer's own.
tempDataDir("replay-table", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let router: typeof RouterModule;

beforeAll(async () => {
  // Deferred so the temp data dir above is in place before the router can
  // reach a store path, which is the convention every store-backed unit file
  // here follows.
  router = await import("@/lib/emulator/handlers/router");
});

const ROOT = resolve(__dirname, "../..");

function read(file: string): string {
  return readFileSync(resolve(ROOT, file), "utf8");
}

/** The routes a request id can replay at all: POST and PATCH, per the route. */
const IDEMPOTENT_ROUTES = HAND_MAINTAINED_ROUTES.filter(
  (route) => route.method === "POST" || route.method === "PATCH",
);

/**
 * The router's "this path reaches no handler" answer, as a caller meets it:
 * a 404 whose message names no resource (lib/emulator/handlers/router.ts).
 * Every handler 404 names one ("Order ORD-1 not found"), so the two are
 * distinguishable without reading the router's source.
 */
function isRouterMiss(answer: EmulatorResponse): boolean {
  const message = asObject(answer.body).message;
  return (
    answer.status === 404 &&
    typeof message === "string" &&
    message.startsWith("No mock handler")
  );
}

describe("the replay table's bijection with the router", () => {
  it("gives every POST and PATCH route the router serves a row", () => {
    const missing = IDEMPOTENT_ROUTES.filter(
      (route) =>
        replayRuleFor(route.method, route.segments) === DEFAULT_REPLAY_RULE,
    ).map((route) => `${route.method} /${route.segments.join("/")}`);
    // A route with no row still replays — it just replays on PayPal Emulator's default
    // rather than on a decision somebody wrote down.
    expect(missing).toEqual([]);
  });

  it("names a route the router serves in every row, and names it once", () => {
    // The other direction: a row for an operation the emulator does not serve
    // is a rule nobody can reach. So is the second of two rows that overlap,
    // because the resolver stops at the first — which is why a row matching
    // nothing and the count below are checked together.
    const unreachable = REPLAY_RULES.filter(
      (rule) =>
        !IDEMPOTENT_ROUTES.some(
          (route) => replayRuleFor(route.method, route.segments) === rule,
        ),
    ).map((rule) => rule.operation);

    expect(unreachable, "row matches no route the router serves").toEqual([]);
    expect(REPLAY_RULES).toHaveLength(IDEMPOTENT_ROUTES.length);
  });

  it("names a path the router really serves in every row", async () => {
    // The check above asks a list somebody typed; this one asks the router.
    // Dispatching keeps the braced segments literal, so a handler that does
    // run answers RESOURCE_NOT_FOUND for `{id}` instead of doing anything:
    // the sweep creates no order, no payout and no webhook, and the one call
    // that succeeds (the invoice number) mints it in a throwaway data dir.
    const unserved: string[] = [];
    for (const rule of REPLAY_RULES) {
      const answer = await router.handleEmulatorRequest(
        rule.method,
        [...rule.segments],
        {},
      );
      if (isRouterMiss(answer)) unserved.push(rule.operation);
    }
    expect(unserved, "row names a path the router does not serve").toEqual([]);

    // The control. Without it, anything that answered before dispatch — an
    // auth gate that stopped exempting header-less calls, say — would make
    // the sweep above pass while proving nothing.
    expect(
      isRouterMiss(
        await router.handleEmulatorRequest(
          "POST",
          ["v9", "not", "a", "thing"],
          {},
        ),
      ),
    ).toBe(true);
  });

  it("answers a path the router does not serve with the default row", () => {
    expect(replayRuleFor("POST", ["v9", "not", "a", "thing"])).toBe(
      DEFAULT_REPLAY_RULE,
    );
    // The default replays what the operation answered, which for an unserved
    // path is the router's own 404.
    expect(replayStatusFor(DEFAULT_REPLAY_RULE, 404)).toBe(404);
  });

  it("keeps every row's claim well formed", () => {
    for (const rule of REPLAY_RULES) {
      const where = rule.operation;
      // A status a caller could actually receive.
      expect(rule.replayStatus.value, where).toBeGreaterThanOrEqual(200);
      expect(rule.replayStatus.value, where).toBeLessThan(300);
      expect(rule.retentionMs.value, where).toBeGreaterThan(0);
      expect(rule.reason.length, where).toBeGreaterThan(0);
      // An approximation says so in the row, because the docs and this test
      // read the word rather than a comment beside it.
      for (const facet of [
        rule.replayStatus,
        rule.rendering,
        rule.retentionMs,
      ]) {
        if (facet.basis === "approximation") {
          expect(facet.source, where).toContain("approximation");
        } else {
          // A sourced facet quotes a document rather than asserting itself.
          expect(facet.source, where).toMatch(/https?:\/\//);
        }
      }
      // A bodiless row cannot carry a body, and a 204 cannot carry one.
      if (rule.replayStatus.value === 204) {
        expect(rule.rendering.value, where).toBe("none");
      }
      if (rule.rendering.value === "none") {
        expect([202, 204], where).toContain(rule.replayStatus.value);
      }
    }
  });

  it("reads the resource id out of the original body, and falls back when it is not there", () => {
    const create = replayRuleFor("POST", ["v2", "checkout", "orders"]);
    expect(replayResourceId(create, 201, { id: "ORD-1" })).toBe("ORD-1");
    expect(replayReadSegments(create, "ORD-1")).toEqual([
      "v2",
      "checkout",
      "orders",
      "ORD-1",
    ]);
    // A refusal names no resource, so it replays as the refusal it was.
    expect(replayResourceId(create, 422, { name: "UNPROCESSABLE" })).toBeNull();
    // A body without the field, and a frozen row, both fall back.
    expect(replayResourceId(create, 201, { order: "ORD-1" })).toBeNull();
    const qr = replayRuleFor("POST", [
      "v2",
      "invoicing",
      "invoices",
      "INV2-1",
      "generate-qr-code",
    ]);
    expect(replayResourceId(qr, 200, { id: "INV2-1" })).toBeNull();
    expect(replayReadSegments(qr, "INV2-1")).toEqual([]);

    // Not every row's id lives under `id`: the cancelled payout item names
    // itself, and the row reads the field the body actually carries.
    const item = replayRuleFor("POST", [
      "v1",
      "payments",
      "payouts-item",
      "PI-1",
      "cancel",
    ]);
    expect(replayResourceId(item, 200, { payout_item_id: "PI-1" })).toBe(
      "PI-1",
    );
  });
});

// ─── The docs, held to the table ─────────────────────────────────────────────

const EMULATOR_DOC = "app/docs/emulator/page.mdx";
const FAILURE_DOC = "app/docs/failure-simulation/page.mdx";

/** The reason-phrase the docs print beside a status code. */
const STATUS_TEXT: Record<number, string> = {
  200: "OK",
  202: "Accepted",
  204: "No Content",
};

/** How a row's three cells read in the docs table. */
function docCells(rule: ReplayRule): string[] {
  const basis: Record<string, string> = {
    sourced: "documented",
    approximation: "approximation",
  };
  const body: Record<string, string> = {
    "current-state": "current state",
    frozen: "original body",
    none: "no body",
  };
  const status = rule.replayStatus.value;
  const hours = rule.retentionMs.value / (60 * 60 * 1000);
  // In the unit PayPal states it: hours up to its longest published 72, days
  // for the payout's 30 and the refund's 45.
  const window = hours > 72 ? `${hours / 24} days` : `${hours} hours`;
  return [
    `\`${status} ${STATUS_TEXT[status] ?? ""}\`, ${basis[rule.replayStatus.basis]}`,
    `${body[rule.rendering.value]}, ${basis[rule.rendering.basis]}`,
    `${window}, ${basis[rule.retentionMs.basis]}`,
  ];
}

/**
 * The replay table's own section of the emulator page. Scoped, because the
 * page's endpoint table lists the same operations for a different purpose,
 * and parsing both would compare an endpoint's prose against a replay cell.
 */
function replaySection(markdown: string): string {
  const start = markdown.indexOf("### Idempotent replay");
  expect(
    start,
    "the emulator page has no idempotent replay section",
  ).toBeGreaterThan(-1);
  const section = markdown.slice(start);
  const end = section.indexOf("\n## ");
  return end === -1 ? section : section.slice(0, end);
}

/** The operation column of the docs table, row by row, with its other cells. */
function docTableRows(markdown: string): Array<[string, string[]]> {
  return replaySection(markdown)
    .split("\n")
    .filter((line) => /^\| `(POST|PATCH) \//.test(line))
    .map((line) => {
      const cells = line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim());
      const [operation, ...rest] = cells;
      return [(operation ?? "").replaceAll("`", ""), rest];
    });
}

describe("the docs, held to the table", () => {
  it("prints cells the table agrees with, on the emulator page", () => {
    const rows = docTableRows(read(EMULATOR_DOC));
    // A table that stopped being a table would pass vacuously otherwise.
    expect(rows.length).toBeGreaterThanOrEqual(10);

    for (const [operation, cells] of rows) {
      const rule = REPLAY_RULES.find((row) => row.operation === operation);
      expect(rule, `${operation} is not a row of the table`).toBeDefined();
      if (!rule) continue;
      expect(cells, operation).toEqual(docCells(rule));
    }
  });

  it("covers both bases and more than one window, so the page cannot show only the flattering rows", () => {
    const rows = docTableRows(read(EMULATOR_DOC)).flatMap(([operation]) =>
      REPLAY_RULES.filter((row) => row.operation === operation),
    );
    expect(rows.some((row) => row.replayStatus.basis === "sourced")).toBe(true);
    expect(rows.some((row) => row.replayStatus.basis === "approximation")).toBe(
      true,
    );
    expect(
      new Set(rows.map((row) => row.retentionMs.value)).size,
    ).toBeGreaterThan(2);
    // The 3-hour vault window is the one that is SHORTER than PayPal Emulator's
    // default, so a page that dropped it would hide the surprising case.
    expect(rows.map((row) => row.retentionMs.value)).toContain(
      3 * 60 * 60 * 1000,
    );
  });

  it("counts the table correctly when it says how much of it is approximation", () => {
    // The page prints three numbers about the table. They are the claim most
    // likely to rot silently: rows get added, the honesty stays stale.
    const sourcedThroughout = REPLAY_RULES.filter(
      (row) =>
        row.replayStatus.basis === "sourced" &&
        row.rendering.basis === "sourced" &&
        row.retentionMs.basis === "sourced",
    ).length;
    const approximatedStatus = REPLAY_RULES.filter(
      (row) => row.replayStatus.basis === "approximation",
    ).length;

    const page = read(EMULATOR_DOC);
    expect(page).toContain(`${REPLAY_RULES.length} rows, one per served`);
    expect(page).toContain(
      `${approximatedStatus} of the ${REPLAY_RULES.length} rows answer a status PayPal never documents`,
    );
    expect(page).toContain(`only ${sourcedThroughout} rows are sourced`);
  });

  it("quotes the capture's replay status correctly on the failure-simulation page", () => {
    const capture = replayRuleFor("POST", [
      "v2",
      "checkout",
      "orders",
      "ORD-1",
      "capture",
    ]);
    const status = capture.replayStatus.value;
    expect(read(FAILURE_DOC)).toContain(
      `replays the capture as ${status} ${STATUS_TEXT[status]}`,
    );
  });
});
