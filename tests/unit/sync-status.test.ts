/**
 * The header chip's sync status (#183) — the age → colour decision in
 * lib/sync-status.ts.
 *
 * The e2e suite can never reach most of it: every server wipes its data
 * directory on boot, so `lastSynced` is either null or seconds old, and only
 * the `never` and `recent` verdicts were ever observed. The interesting cases
 * are the ones a real developer's machine produces after a weekend —
 * stale (over an hour), abandoned (over a day), and the partial sync where one
 * data type has never been fetched while the rest are fresh.
 *
 * Two seams: `getAllSyncMeta`/`getConfig` are replaced so a test can name an
 * age directly, and `storedProfileCount`/`getMode` so it can say how many
 * sandbox profiles are saved without a state file on disk. Time is frozen so
 * the boundaries are exact rather than "about an hour".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SYNC_DAYS } from "@/lib/dashboard-metrics";
import {
  DEFAULT_RESUME_SYNC_DUE_MS,
  SYNC_DATA_TYPES,
} from "@/lib/sync-data-types";
import type { SyncMeta } from "@/lib/sync-store";
import { buildSyncStatus, resumeSyncDueMs } from "@/lib/sync-status";
import { at } from "../support/at";
import type * as PayPalApi from "@/lib/paypal-api";

/** The store's answers, per test. */
const h = vi.hoisted(() => ({
  meta: [] as SyncMeta[],
  syncDays: null as string | null,
  storeFails: { value: false },
  profileCount: 0,
  mode: "offline" as "offline" | "sandbox",
  reportingScopeRefused: false as boolean | Error,
}));

// The two reads sync-status makes outside the sync store. Mocked rather than
// backed by a temp data dir because every test sets both answers directly.
// A temp data dir would also serve since #285: lib/state-store resolves the
// data dir per use, so the hoisted static import does not freeze it.
vi.mock("@/lib/state-store", () => ({
  storedProfileCount: (): number => h.profileCount,
  sandboxSnapshotActive: (): boolean => false,
}));
vi.mock("@/lib/env", () => ({
  getMode: async (): Promise<"offline" | "sandbox"> => h.mode,
}));

vi.mock("@/lib/sync-store", () => ({
  getAllSyncMeta: async (): Promise<SyncMeta[]> => {
    // What a first boot really does: the tables do not exist yet.
    if (h.storeFails.value) throw new Error("no such table: sync_meta");
    return h.meta;
  },
  getConfig: async (_key: string, fallback: string): Promise<string> =>
    h.syncDays ?? fallback,
}));

// The token cache's answer (#1024): process state the cache tests own
// (reporting-scope-refusal.test.ts). Here only its passage onto the status.
// Spread, because lib/dashboard-metrics reads the module's constants.
vi.mock("@/lib/paypal-api", async (importOriginal) => ({
  ...(await importOriginal<typeof PayPalApi>()),
  activeReportingScopeRefused: async (): Promise<boolean> => {
    if (h.reportingScopeRefused instanceof Error) {
      throw h.reportingScopeRefused;
    }
    return h.reportingScopeRefused;
  },
}));

/** Clock the ages below are measured from — frozen so the edges are exact. */
const NOW = new Date("2026-03-01T12:00:00.000Z");
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** `sync_meta` rows where every data type was last synced `age` ms ago. */
function allAged(age: number | null): SyncMeta[] {
  return SYNC_DATA_TYPES.map((dataType) => ({
    dataType,
    lastSynced:
      age === null ? null : new Date(NOW.getTime() - age).toISOString(),
    recordCount: age === null ? 0 : 3,
  }));
}

/** The same rows, with the first data type's age overridden. */
function firstAged(age: number | null, rest: number | null): SyncMeta[] {
  const rows = allAged(rest);
  const first = at(rows, 0);
  return [
    {
      ...first,
      lastSynced:
        age === null ? null : new Date(NOW.getTime() - age).toISOString(),
      recordCount: age === null ? 0 : first.recordCount,
    },
    ...rows.slice(1),
  ];
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  h.meta = allAged(MINUTE);
  h.syncDays = null;
  h.profileCount = 0;
  h.mode = "offline";
  h.storeFails.value = false;
  h.reportingScopeRefused = false;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the global status", () => {
  it.each<[string, SyncMeta[], "never" | "stale" | "recent"]>([
    // Green: everything fetched inside the last hour.
    ["a sync a minute ago", allAged(MINUTE), "recent"],
    ["a sync 59 minutes ago", allAged(59 * MINUTE), "recent"],
    // The threshold is "older than an hour", so an hour exactly is still green.
    ["a sync exactly an hour ago", allAged(HOUR), "recent"],
    // Amber: past the hour, still within the day.
    ["a sync 61 minutes ago", allAged(HOUR + MINUTE), "stale"],
    ["a sync 23 hours ago", allAged(23 * HOUR), "stale"],
    ["a sync exactly a day ago", allAged(24 * HOUR), "stale"],
    // Red: past a day, which counts the same as never having synced.
    ["a sync 25 hours ago", allAged(25 * HOUR), "never"],
    ["a sync a week ago", allAged(7 * 24 * HOUR), "never"],
    ["no sync at all", allAged(null), "never"],
  ])("reads %s as %s", (_label, meta, expected) => {
    h.meta = meta;
    return expect(buildSyncStatus()).resolves.toMatchObject({
      globalStatus: expected,
    });
  });

  it.each<[string, SyncMeta[]]>([
    // A partial sync is amber, never green and never red: some of the data on
    // the page is current and some of it is not, which is exactly what the
    // developer needs to be told.
    ["one type never synced", firstAged(null, MINUTE)],
    ["one type older than a day", firstAged(25 * HOUR, MINUTE)],
    ["one type older than an hour", firstAged(2 * HOUR, MINUTE)],
    ["one type fresh, the rest abandoned", firstAged(MINUTE, 25 * HOUR)],
    ["one type fresh, the rest never synced", firstAged(MINUTE, null)],
  ])("reads %s as a partial sync", async (_label, meta) => {
    h.meta = meta;
    await expect(buildSyncStatus()).resolves.toMatchObject({
      globalStatus: "stale",
    });
  });

  it("reads an empty metadata list as never synced", async () => {
    // No rows means no type has been seen — `neverCount === total` with both
    // at zero, which must not fall through to "recent".
    h.meta = [];
    await expect(buildSyncStatus()).resolves.toMatchObject({
      globalStatus: "never",
      meta: [],
    });
  });

  it("passes the store's rows through untouched", async () => {
    h.meta = allAged(MINUTE);
    const status = await buildSyncStatus();
    expect(status.meta).toEqual(h.meta);
  });
});

describe("the sync window", () => {
  it.each<[string | null, number]>([
    ["30", 30],
    ["1", 1],
    // Junk and out-of-range values used to reach the chip as "last NaN days";
    // the status reports the window the sync will actually use.
    ["0", DEFAULT_SYNC_DAYS],
    ["-5", DEFAULT_SYNC_DAYS],
    ["not a number", DEFAULT_SYNC_DAYS],
    ["", DEFAULT_SYNC_DAYS],
    [null, DEFAULT_SYNC_DAYS],
  ])(
    "reports a stored sync_days of %s as %i days",
    async (stored, expected) => {
      h.syncDays = stored;
      await expect(buildSyncStatus()).resolves.toMatchObject({
        syncDays: expected,
      });
    },
  );
});

describe("whether a sandbox profile is saved", () => {
  it("is false when PayPal Emulator has no stored profile", async () => {
    await expect(buildSyncStatus()).resolves.toMatchObject({
      hasProfiles: false,
    });
  });

  it("is true as soon as one profile is stored", async () => {
    h.profileCount = 1;
    h.mode = "sandbox";

    const status = await buildSyncStatus();

    expect(status.hasProfiles).toBe(true);
    expect(status.mode).toBe("sandbox");
  });

  it("carries no credential material of its own", async () => {
    // The chip is rendered on the client. Phase 2 dropped the client-id
    // fingerprint the status used to carry; nothing derived from a credential
    // may take its place.
    h.profileCount = 2;

    // `hasProfiles` and `offlinePinned` are facts about the ENVIRONMENT, not
    // about a credential — the chip's action is derived from the pair.
    expect(Object.keys(await buildSyncStatus()).sort()).toEqual([
      "globalStatus",
      "hasProfiles",
      "meta",
      "mode",
      "offlinePinned",
      // A fact about the active app's TOKEN, never the token itself (#1024).
      "reportingScopeRefused",
      "resumeDueMs",
      "snapshot",
      "syncDays",
    ]);
  });
});

describe("a reporting read refused for want of its scope (#1024)", () => {
  it("hides the offer, and only the offer, when the credentials read throws", async () => {
    // The flag reads the stored credentials. A failure there must not
    // collapse the status into the never-synced defaults below.
    h.mode = "sandbox";
    h.profileCount = 1;
    h.meta = allAged(MINUTE);
    h.reportingScopeRefused = new Error("state.json unreadable");

    const status = await buildSyncStatus();

    expect(status.reportingScopeRefused).toBe(false);
    expect(status.mode).toBe("sandbox");
    expect(status.hasProfiles).toBe(true);
    expect(status.meta).toEqual(h.meta);
    expect(status.globalStatus).toBe("recent");
  });
});

describe("a database that has no tables yet", () => {
  it("answers with the never-synced defaults instead of throwing", async () => {
    // The header chip has to render on a machine that has never synced.
    h.storeFails.value = true;
    await expect(buildSyncStatus()).resolves.toEqual({
      meta: [],
      globalStatus: "never",
      syncDays: DEFAULT_SYNC_DAYS,
      mode: "offline",
      hasProfiles: false,
      offlinePinned: false,
      resumeDueMs: DEFAULT_RESUME_SYNC_DUE_MS,
      snapshot: false,
      reportingScopeRefused: false,
    });
  });
});

describe("a type PayPal answered with zero rows (#334)", () => {
  it("is as fresh as any other answer: the chip ages it by time alone", async () => {
    // setSyncMeta stamps an empty answer like a full one, and the chip's
    // verdict has to agree with that, or an account with no plans reads as
    // stale forever and every returning tab re-syncs it.
    h.meta = allAged(5 * MINUTE).map((m) => ({ ...m, recordCount: 0 }));
    expect((await buildSyncStatus()).globalStatus).toBe("recent");
  });
});

describe("the resume due time", () => {
  const cases: Array<[string, string | undefined, number]> = [
    ["unset → the default", undefined, DEFAULT_RESUME_SYNC_DUE_MS],
    ["a whole number of ms", "1500", 1500],
    ["zero, meaning every resume", "0", 0],
    ["negative → ignored", "-5", DEFAULT_RESUME_SYNC_DUE_MS],
    ["a fraction → ignored", "1.5", DEFAULT_RESUME_SYNC_DUE_MS],
    ["not a number → ignored", "soon", DEFAULT_RESUME_SYNC_DUE_MS],
    ["empty → the default", "", DEFAULT_RESUME_SYNC_DUE_MS],
  ];
  afterEach(() => {
    delete process.env.PAYPAL_EMULATOR_RESUME_SYNC_DUE_MS;
  });
  it.each(cases)("%s", (_name, raw, expected) => {
    if (raw === undefined)
      delete process.env.PAYPAL_EMULATOR_RESUME_SYNC_DUE_MS;
    else process.env.PAYPAL_EMULATOR_RESUME_SYNC_DUE_MS = raw;
    expect(resumeSyncDueMs()).toBe(expected);
  });
});
