import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  COMMAND_ACTION_DEFS,
  SIMULATABLE_EVENT_TYPES,
  commandActionsForMode,
  type StudioMode,
} from "@/lib/command-actions";
import { TRACKED_EVENTS } from "@/lib/coverage";

/**
 * The command palette's Action registry (#95).
 *
 * Two guarantees this file holds, both of which a future edit would otherwise
 * break silently:
 *
 *   1. Every registry entry names a REAL Server Action. The registry maps a
 *      label to an action name; if that action is renamed or deleted, the
 *      palette would fire nothing. This is the same @action-style source check
 *      the e2e coverage gate uses (tests/unit/action-coverage.test.ts), turned
 *      on the registry: the set of action names it references must be a subset
 *      of the exported Server Actions.
 *
 *   2. The mode gate offers the right verbs. Journeys fabricate history, so
 *      they are offline-only; sync and poll-mode need a live PayPal, so they
 *      are online-only. A drift in either would put a verb in front of the
 *      developer that the Server Action then refuses.
 *
 * Plus: SIMULATABLE_EVENT_TYPES is a client-safe mirror of lib/coverage's
 * server-only catalogue, so it is checked against the source of truth here.
 */

// ── Server-action exports, scanned the same way action-coverage does ─────────

const ACTION_DIRS = ["app/actions"];
const ACTION_FILES = ["app/dashboard/settings/actions.ts"];
const EXPORTED_FN = /^export\s+(?:async\s+)?function\s+(\w+)\s*[(<]/gm;

function serverActionNames(): Set<string> {
  const names = new Set<string>();
  const files = [
    ...ACTION_DIRS.flatMap((dir) =>
      readdirSync(dir)
        .filter((f) => f.endsWith(".ts"))
        .map((f) => join(dir, f)),
    ),
    ...ACTION_FILES,
  ];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    // Only "use server" modules: every export in one is a callable endpoint.
    if (!/^\s*["']use server["'];/m.test(source)) continue;
    for (const match of source.matchAll(EXPORTED_FN)) names.add(match[1]);
  }
  return names;
}

const MODES: readonly StudioMode[] = ["offline", "sandbox", "live"];

describe("command action registry", () => {
  it("is non-trivial", () => {
    // A registry that collapsed to nothing would make every check below pass
    // vacuously. Fixed verbs + one per simulatable event + one per journey.
    expect(COMMAND_ACTION_DEFS.length).toBeGreaterThan(20);
  });

  it("only names real Server Actions", () => {
    const actions = serverActionNames();
    // Guard against a broken scan making the subset check vacuous.
    expect(actions.has("syncAll")).toBe(true);
    expect(actions.has("startTunnel")).toBe(true);

    const missing = COMMAND_ACTION_DEFS.map((d) => d.action)
      .filter((name) => !actions.has(name))
      .sort();
    expect(missing).toEqual([]);
  });

  it("gives every entry a unique id", () => {
    const ids = COMMAND_ACTION_DEFS.map((d) => d.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("offers every entry in at least one mode", () => {
    for (const def of COMMAND_ACTION_DEFS) {
      expect(def.modes.length).toBeGreaterThan(0);
      for (const mode of def.modes) expect(MODES).toContain(mode);
    }
  });
});

describe("commandActionsForMode gating", () => {
  it("offers journeys offline but never online", () => {
    const journeyId = (mode: StudioMode) =>
      commandActionsForMode(mode).some((d) => d.action === "runJourneyAction");
    expect(journeyId("offline")).toBe(true);
    expect(journeyId("sandbox")).toBe(false);
    expect(journeyId("live")).toBe(false);
  });

  it("offers sync and poll-mode online but never offline", () => {
    const has = (mode: StudioMode, action: string) =>
      commandActionsForMode(mode).some((d) => d.action === action);
    for (const action of ["syncAll", "startPollingAction"]) {
      expect(has("offline", action)).toBe(false);
      expect(has("sandbox", action)).toBe(true);
      expect(has("live", action)).toBe(true);
    }
  });

  it("offers 'Switch to Sandbox' only offline, and 'Switch to offline' only online", () => {
    const ids = (mode: StudioMode) =>
      commandActionsForMode(mode).map((d) => d.id);
    expect(ids("offline")).toContain("mode-sandbox");
    expect(ids("offline")).not.toContain("mode-offline");
    expect(ids("sandbox")).toContain("mode-offline");
    expect(ids("sandbox")).not.toContain("mode-sandbox");
  });

  it("offers the tunnel and a fire-event in every mode", () => {
    for (const mode of MODES) {
      const defs = commandActionsForMode(mode);
      expect(defs.some((d) => d.action === "startTunnel")).toBe(true);
      expect(defs.some((d) => d.action === "sandboxFireMockWebhook")).toBe(
        true,
      );
    }
  });
});

describe("SIMULATABLE_EVENT_TYPES mirror", () => {
  it("matches lib/coverage's simulatable catalogue exactly", () => {
    const canonical = TRACKED_EVENTS.filter((e) => e.simulatable)
      .map((e) => e.type)
      .sort();
    expect([...SIMULATABLE_EVENT_TYPES].sort()).toEqual(canonical);
  });

  it("gives one fire-event command per simulatable type", () => {
    const fired = COMMAND_ACTION_DEFS.filter(
      (d) => d.action === "sandboxFireMockWebhook",
    )
      .map((d) => (d.params?.kind === "fireEvent" ? d.params.eventType : ""))
      .sort();
    expect(fired).toEqual([...SIMULATABLE_EVENT_TYPES].sort());
  });
});
