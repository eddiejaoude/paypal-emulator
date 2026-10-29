/**
 * PayPal Emulator's event catalogue must name only events PayPal actually sends.
 *
 * The names are typed as string constants, so nothing in the app can catch an
 * invented or retired one: a webhook that never arrives looks exactly like a
 * handler the developer hasn't written yet, and the Handler Coverage report
 * then reports a permanent gap the developer cannot close. That is how
 * BILLING.SUBSCRIPTION.RE-ACTIVATED — a deprecated Billing-Agreements-only
 * event, absent from Subscriptions v1 — sat in the catalogue.
 *
 * The guard is fixtures/paypal-event-names.txt: a checked-in copy of
 * https://developer.paypal.com/api/rest/webhooks/event-names.md, grouped by
 * the doc's sections, with the tables the doc marks deprecated flagged. Every
 * name PayPal Emulator uses must appear in a section that is still current.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { coverageChipLabel, TRACKED_EVENTS } from "@/lib/coverage";
import { WEBHOOK_EVENTS } from "@/types";

const FIXTURE = new URL("./fixtures/paypal-event-names.txt", import.meta.url);

/** Event names per section heading, as printed in PayPal's own list. */
function parseOfficialList(text: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;

  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("## ")) {
      current = [];
      sections.set(line.slice(3).trim(), current);
      continue;
    }
    if (line.startsWith("#")) continue;
    if (!current) throw new Error(`event name before any section: ${line}`);
    current.push(line);
  }
  return sections;
}

const sections = parseOfficialList(readFileSync(FIXTURE, "utf8"));

const everyName = new Set([...sections.values()].flat());
const currentNames = new Set(
  [...sections]
    .filter(([heading]) => !heading.includes("(deprecated)"))
    .flatMap(([, names]) => names),
);

describe("PayPal's official event list (fixture)", () => {
  it("parses into sections of event names", () => {
    // A truncated or reformatted fixture would silently pass every assertion
    // below, so prove it still holds the real thing.
    expect(sections.size).toBeGreaterThan(10);
    expect(everyName.size).toBeGreaterThan(80);
    expect(sections.get("Subscriptions")).toContain(
      "BILLING.SUBSCRIPTION.EXPIRED",
    );
    // The name that started this: current only in the deprecated table.
    expect(everyName).toContain("BILLING.SUBSCRIPTION.RE-ACTIVATED");
    expect(currentNames).not.toContain("BILLING.SUBSCRIPTION.RE-ACTIVATED");
  });

  it("names every event only in SCREAMING.DOT-CASE", () => {
    for (const name of everyName) {
      expect(name, name).toMatch(/^[A-Z][A-Z0-9.-]*[A-Z0-9]$/);
    }
  });
});

describe("WEBHOOK_EVENTS", () => {
  it("only names events PayPal still sends", () => {
    for (const type of Object.values(WEBHOOK_EVENTS)) {
      expect(currentNames, type).toContain(type);
    }
  });

  it("has no duplicate names", () => {
    const values = Object.values(WEBHOOK_EVENTS);
    expect(new Set(values).size).toBe(values.length);
  });
});

describe("TRACKED_EVENTS", () => {
  it("tracks only events PayPal still sends", () => {
    for (const tracked of TRACKED_EVENTS) {
      expect(currentNames, tracked.type).toContain(tracked.type);
    }
  });

  it("covers both spellings of a failed capture", () => {
    // Payments v2 says DECLINED, v1 and marketplaces say DENIED. A handler
    // that knows one and not the other silently fulfils the other's order.
    const types = TRACKED_EVENTS.map((t) => t.type);
    expect(types).toContain("PAYMENT.CAPTURE.DECLINED");
    expect(types).toContain("PAYMENT.CAPTURE.DENIED");
  });

  it("tracks CHECKOUT.ORDER.COMPLETED as simulatable but not critical, beside the critical capture row", () => {
    // PayPal documents it for marketplaces and platforms only, and the
    // capture event stays the money signal (#1267).
    const byType = new Map(TRACKED_EVENTS.map((t) => [t.type, t]));
    expect(byType.get(WEBHOOK_EVENTS.ORDER_COMPLETED)).toMatchObject({
      critical: false,
      simulatable: true,
    });
    expect(byType.get(WEBHOOK_EVENTS.CAPTURE_COMPLETED)?.critical).toBe(true);
  });

  it("explains how every non-simulatable event arrives", () => {
    // The coverage panel shows the hint in place of the Simulate link, so a
    // row that can never leave "Never seen" must say why.
    for (const tracked of TRACKED_EVENTS) {
      if (tracked.simulatable) continue;
      expect(tracked.hint, tracked.type).toBeTruthy();
    }
  });

  it("describes each tracked event exactly once", () => {
    const types = TRACKED_EVENTS.map((t) => t.type);
    expect(new Set(types).size).toBe(types.length);
    for (const tracked of TRACKED_EVENTS) {
      expect(tracked.description, tracked.type).toBeTruthy();
    }
  });

  it("keeps every coverage chip label unique and shorter than its type", () => {
    // The Webhooks page's coverage strip labels its chips with the type minus
    // the PayPal family prefix, which is what lets 20 of them sit above the
    // event feed. Two types sharing a short label would give the developer
    // two chips they cannot tell apart.
    const labels = TRACKED_EVENTS.map((t) => coverageChipLabel(t.type));
    expect(new Set(labels).size).toBe(labels.length);
    for (const tracked of TRACKED_EVENTS) {
      const label = coverageChipLabel(tracked.type);
      expect(label.length, tracked.type).toBeLessThan(tracked.type.length);
      expect(tracked.type.endsWith(label), tracked.type).toBe(true);
    }
  });
});
