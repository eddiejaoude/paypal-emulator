/**
 * Where saved workflows and their runs live (lib/workflow-store.ts, #361).
 *
 * Definitions are files every mode shares; runs are rows in the mode's own
 * database. The file half is exercised against a real temporary data
 * directory, because what matters there is what is on disk: an unreadable
 * file is named rather than hidden, and a path is never trusted from the id.
 */
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type * as Store from "@/lib/workflow-store";
import { checkoutExampleWorkflow } from "@/lib/workflow";
import { TRACKED_EVENT_TYPES } from "@/lib/webhook-subscriptions";
import { createRun, type WorkflowRun } from "@/lib/workflow-runner";
import { tempDataDir } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";

const dir = tempDataDir("workflow-store", { environment: "offline" });

let store: typeof Store;

// Deferred, the tempDataDir pattern (tests/support/temp-data-dir.ts): the
// store reaches lib/db, which must first read the data dir set above.
beforeAll(async () => {
  store = await import("@/lib/workflow-store");
});

function stored(id: string, updatedAt: string) {
  return {
    ...checkoutExampleWorkflow(),
    id,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt,
  };
}

function run(id: string, workflowId: string, startedAt: string): WorkflowRun {
  return createRun({
    id,
    workflowId,
    definition: checkoutExampleWorkflow(),
    target: "emulator",
    startedAt,
    builtIns: {
      returnUrl: "http://localhost/r",
      cancelUrl: "http://localhost/c",
    },
  });
}

describe("workflow definitions on disk", () => {
  it("mints ids the store accepts and refuses anything path-shaped", () => {
    const id = store.newWorkflowId();
    expect(store.isWorkflowId(id)).toBe(true);
    for (const bad of [
      "../state",
      "wf-../../x",
      "wf-ABCDEF123456",
      "wf-123",
      "",
    ]) {
      expect(store.isWorkflowId(bad), bad).toBe(false);
    }
    expect(store.getWorkflow("../state")).toEqual({ kind: "absent" });
  });

  it("writes, reads back, and lists newest edit first", () => {
    store.writeWorkflow(stored("wf-aaaaaaaaaaaa", "2026-09-02T00:00:00.000Z"));
    store.writeWorkflow(stored("wf-bbbbbbbbbbbb", "2026-09-03T00:00:00.000Z"));

    const read = store.getWorkflow("wf-aaaaaaaaaaaa");
    expect(read).toEqual({
      kind: "workflow",
      workflow: stored("wf-aaaaaaaaaaaa", "2026-09-02T00:00:00.000Z"),
    });
    expect(store.listWorkflows().workflows.map((w) => w.id)).toEqual([
      "wf-bbbbbbbbbbbb",
      "wf-aaaaaaaaaaaa",
    ]);
    // The file on disk is the declarative format itself.
    const file = JSON.parse(
      readFileSync(join(dir, "workflows", "wf-aaaaaaaaaaaa.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(file.format).toBe("paypal-emulator-workflow");
    expect(store.countWorkflows()).toBe(2);
  });

  it("names a file it cannot read instead of dropping it, and ignores foreign names", () => {
    const workflows = join(dir, "workflows");
    mkdirSync(workflows, { recursive: true });
    writeFileSync(join(workflows, "wf-cccccccccccc.json"), "{ not json");
    writeFileSync(
      join(workflows, "wf-dddddddddddd.json"),
      JSON.stringify({
        format: "paypal-emulator-workflow",
        version: 1,
        name: "x",
        steps: "no",
      }),
    );
    writeFileSync(join(workflows, "notes.json"), "{}");

    const listing = store.listWorkflows();
    expect(listing.unreadable).toEqual([
      {
        id: "wf-cccccccccccc",
        reason: "The file is not valid JSON. Fix or delete it.",
      },
      {
        id: "wf-dddddddddddd",
        reason: expect.stringMatching(
          /^The file is not a valid workflow: steps must be/,
        ),
      },
    ]);
    expect(listing.workflows.map((w) => w.id)).not.toContain("notes");
    expect(store.getWorkflow("wf-cccccccccccc").kind).toBe("unreadable");
  });

  it("lists for the Add to workflow picker only what adding to would accept", async () => {
    // A definition is readable or not depending on the event types PayPal Emulator
    // tracks, so the picker's route must parse with them, the way
    // addStepToWorkflow does, or it offers a workflow adding to refuses.
    const text = JSON.stringify({
      ...checkoutExampleWorkflow(),
      name: "Untracked event",
      createdAt: "2026-09-03T00:00:00.000Z",
      updatedAt: "2026-09-03T00:00:00.000Z",
    }).replace("PAYMENT.CAPTURE.COMPLETED", "PAYMENT.NOT.TRACKED");
    writeFileSync(join(dir, "workflows", "wf-eeeeeeeeeeee.json"), text);
    expect(store.listWorkflows().workflows.map((w) => w.id)).toContain(
      "wf-eeeeeeeeeeee",
    );

    // Deferred like the store above: the route reaches lib/db, which must
    // first read the temporary data dir.
    const { GET } = await import("@/app/api/paypal-emulator/workflows/route");
    const choices = (await GET(
      loopbackRequest("/api/paypal-emulator/workflows"),
    ).json()) as Array<{ id: string; name: string }>;
    expect(choices.map((c) => c.id)).not.toContain("wf-eeeeeeeeeeee");
    expect(choices.length).toBeGreaterThan(0);
    expect(choices).toEqual(
      store
        .listWorkflows({ eventTypes: TRACKED_EVENT_TYPES })
        .workflows.map(({ id, name }) => ({ id, name })),
    );
  });

  it("refuses to write under an id it did not mint", () => {
    expect(() =>
      store.writeWorkflow(stored("../escape", "2026-09-02T00:00:00.000Z")),
    ).toThrow(/not a workflow id/);
  });

  /**
   * Each of read, write and delete refuses the id itself, at the file call
   * (#1483), rather than trusting every caller to have checked it. A valid
   * workflow sits one level up as `escape.json`, where every id below
   * resolves when joined unchecked, so a read that got through would return
   * it, a write would replace it and a delete would remove it.
   */
  it.each([
    ["a parent step", "../escape"],
    ["a slash after a valid id", "wf-aaaaaaaaaaaa/../../escape"],
    ["an absolute path", join(dir, "escape")],
  ])(
    "refuses %s at read, write and delete and leaves the file outside alone",
    async (_boundary, id) => {
      const outside = join(dir, "escape.json");
      const original = JSON.stringify(
        stored("wf-ffffffffffff", "2026-09-04T00:00:00.000Z"),
      );
      writeFileSync(outside, original);
      const before = readdirSync(dir).sort();

      expect(store.getWorkflow(id)).toEqual({ kind: "absent" });
      expect(() =>
        store.writeWorkflow(stored(id, "2026-09-05T00:00:00.000Z")),
      ).toThrow(/not a workflow id/);
      expect(await store.deleteWorkflow(id)).toBe(false);

      expect(readFileSync(outside, "utf8")).toBe(original);
      expect(readdirSync(dir).sort()).toEqual(before);
    },
  );
});

describe("workflow runs", () => {
  it("saves, updates and reads a run whole", async () => {
    const first = run(
      "wr-000000000001",
      "wf-aaaaaaaaaaaa",
      "2026-09-10T00:00:00.000Z",
    );
    await store.saveRun(first);
    first.status = "paused";
    first.updatedAt = "2026-09-10T00:00:05.000Z";
    await store.saveRun(first);

    expect(await store.getRun("wr-000000000001")).toEqual(first);
    expect(await store.getRun("wr-ffffffffffff")).toBeUndefined();
    expect(await store.listRuns("wf-aaaaaaaaaaaa")).toEqual([
      {
        id: "wr-000000000001",
        workflowId: "wf-aaaaaaaaaaaa",
        status: "paused",
        startedAt: "2026-09-10T00:00:00.000Z",
        updatedAt: "2026-09-10T00:00:05.000Z",
      },
    ]);
  });

  it("keeps the newest runs per workflow and no more", async () => {
    const total = store.MAX_RUNS_PER_WORKFLOW + 3;
    for (let i = 0; i < total; i += 1) {
      await store.saveRun(
        run(
          `wr-1000000000${String(i).padStart(2, "0")}`,
          "wf-bbbbbbbbbbbb",
          `2026-09-11T00:00:${String(i).padStart(2, "0")}.000Z`,
        ),
      );
    }
    const runs = await store.listRuns("wf-bbbbbbbbbbbb", 100);
    expect(runs).toHaveLength(store.MAX_RUNS_PER_WORKFLOW);
    expect(runs[0]?.id).toBe(`wr-1000000000${total - 1}`);
    // Another workflow's history is not trimmed by this one's writes.
    expect(await store.listRuns("wf-aaaaaaaaaaaa")).toHaveLength(1);
  });

  it("answers the newest run of each workflow in one read", async () => {
    const latest = await store.latestRuns([
      "wf-aaaaaaaaaaaa",
      "wf-bbbbbbbbbbbb",
      "wf-eeeeeeeeeeee",
    ]);
    expect(Object.keys(latest).sort()).toEqual([
      "wf-aaaaaaaaaaaa",
      "wf-bbbbbbbbbbbb",
    ]);
    expect(latest["wf-bbbbbbbbbbbb"]?.id).toBe(
      `wr-1000000000${store.MAX_RUNS_PER_WORKFLOW + 2}`,
    );
    expect(await store.latestRuns([])).toEqual({});
  });

  it("reads a run left running past its staleAfter as failed, whole and in lists", async () => {
    const live = run(
      "wr-c00000000001",
      "wf-cccccccccccc",
      "2026-09-12T00:00:00.000Z",
    );
    live.staleAfter = "2999-01-01T00:00:00.000Z";
    const left = run(
      "wr-c00000000002",
      "wf-cccccccccccc",
      "2026-09-12T00:00:01.000Z",
    );
    left.staleAfter = "2026-09-12T00:01:00.000Z";
    await store.saveRun(live);
    await store.saveRun(left);

    expect((await store.getRun(live.id))?.status).toBe("running");
    expect(await store.getRun(left.id)).toMatchObject({
      status: "failed",
      firstFailure: { check: "PayPal Emulator" },
    });
    expect(
      (await store.listRuns("wf-cccccccccccc")).map((r) => [r.id, r.status]),
    ).toEqual([
      [left.id, "failed"],
      [live.id, "running"],
    ]);
    expect(
      (await store.latestRuns(["wf-cccccccccccc"]))["wf-cccccccccccc"]?.status,
    ).toBe("failed");
  });

  it("reads a stale run whose every step finished the same in lists as opened", async () => {
    // Stopped after the last step's outcome was saved, before the run's own:
    // passed with no failure recorded, failed with one.
    const finished = (id: string, startedAt: string) => {
      const each = run(id, "wf-dddddddddddd", startedAt);
      each.nextStep = each.definition.steps.length;
      each.staleAfter = "2026-09-13T00:01:00.000Z";
      return each;
    };
    const failing = finished("wr-d00000000001", "2026-09-13T00:00:00.000Z");
    const clean = finished("wr-d00000000002", "2026-09-13T00:00:01.000Z");
    failing.firstFailure = {
      index: 0,
      stepName: "Create order",
      check: "HTTP status",
      observed: "500",
    };
    await store.saveRun(failing);
    await store.saveRun(clean);

    for (const [id, status] of [
      [clean.id, "passed"],
      [failing.id, "failed"],
    ] as const) {
      expect((await store.getRun(id))?.status).toBe(status);
    }
    expect(
      (await store.listRuns("wf-dddddddddddd")).map((r) => [r.id, r.status]),
    ).toEqual([
      [clean.id, "passed"],
      [failing.id, "failed"],
    ]);
    expect(
      (await store.latestRuns(["wf-dddddddddddd"]))["wf-dddddddddddd"],
    ).toMatchObject({ id: clean.id, status: "passed" });
  });

  it("deletes a workflow's file and this mode's runs of it", async () => {
    expect(await store.deleteWorkflow("wf-aaaaaaaaaaaa")).toBe(true);
    expect(existsSync(join(dir, "workflows", "wf-aaaaaaaaaaaa.json"))).toBe(
      false,
    );
    expect(await store.listRuns("wf-aaaaaaaaaaaa")).toEqual([]);
    expect(await store.deleteWorkflow("wf-aaaaaaaaaaaa")).toBe(false);
    expect(await store.deleteWorkflow("../state")).toBe(false);
  });
});
