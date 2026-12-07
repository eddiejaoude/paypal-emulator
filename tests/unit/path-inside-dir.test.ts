/**
 * The containment check at the file-system call itself (#1483).
 *
 * Every name that reaches `pathInsideDir` was already shape-checked by its
 * caller: a profile id against PROFILE_ID_SHAPE in `envDbFile`, a workflow id
 * against `isWorkflowId` in lib/workflow-store.ts. This is the second line,
 * so a caller that forgets the first still cannot reach outside the
 * directory. Asserted on the directory's contents as well as the throw,
 * because a traversal is a path resolving somewhere nobody looked.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type * as Db from "@/lib/db";
import { pathInsideDir } from "@/lib/env-flags";
import { tempDataDir } from "../support/temp-data-dir";

const dir = tempDataDir("path-inside-dir", { environment: "offline" });

let db: typeof Db;

// Deferred, the tempDataDir pattern: lib/db must first read the data dir.
beforeAll(async () => {
  db = await import("@/lib/db");
});

describe("pathInsideDir", () => {
  it.each(["offline.db", "sandbox.acme.db", "wf-0123456789ab.json"])(
    "resolves the bare name %j inside the directory",
    (name) => {
      expect(pathInsideDir(dir, name)).toBe(join(dir, name));
    },
  );

  it.each([
    ["a parent step", "../x"],
    ["a parent step behind a prefix", "sandbox./../../offline.db"],
    ["a slash after a valid-looking id", "wf-0123456789ab/../../x"],
    ["an absolute path", "/etc/passwd"],
    ["the directory itself", "."],
    ["the empty name", ""],
    ["the parent directory", ".."],
    ["a name that normalizes to another file", "sandbox./../offline.db"],
    ["a file in a subdirectory", "sub/x.json"],
    ["a subdirectory", "sub/"],
    [
      "another store's file reached from the data dir",
      "workflows/wf-0123456789ab.json",
    ],
    ["a Windows separator", "sub\\x.json"],
  ])("refuses %s (%j)", (_boundary, name) => {
    expect(() => pathInsideDir(dir, name)).toThrow(
      /refused the file name .*does not name a file directly inside .*, so no file was touched\. Pass a bare file name with no "\.\." and no directory separators\.$/,
    );
  });
});

describe("envDbPath", () => {
  it("names a valid profile's file inside the data dir", () => {
    expect(db.envDbPath({ sandbox: "acme-sandbox" })).toBe(
      join(dir, "sandbox.acme-sandbox.db"),
    );
    expect(db.envDbPath("offline")).toBe(join(dir, "offline.db"));
  });

  it.each(["../offline", "/../offline", "/etc/passwd", "a/../../b", ".."])(
    "refuses the traversal-shaped profile id %j and touches nothing",
    (sandbox) => {
      const before = existsSync(dir) ? readdirSync(dir).sort() : [];
      expect(() => db.envDbPath({ sandbox })).toThrow(
        /not a valid stored-profile id/,
      );
      expect(() => db.envDbExists({ sandbox })).toThrow(
        /not a valid stored-profile id/,
      );
      expect(existsSync(dir) ? readdirSync(dir).sort() : []).toEqual(before);
    },
  );
});
