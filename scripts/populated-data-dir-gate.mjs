#!/usr/bin/env node
/**
 * populated-data-dir-gate — the unit suite, run against a data directory that
 * has data in it.
 *
 *   npm run test:unit:populated
 *
 * Why this exists. #285 was the unit suite writing its fixtures into the
 * developer's live database: `lib/state-store.ts` resolved `.paypal-emulator` into a
 * module-level constant, ESM hoisted the import above the `tempDataDir()`
 * that was supposed to redirect it, and the store then read and WROTE the
 * real directory. It surfaced as one arithmetic failure on one machine —
 * `getSyncRunTotals` counting four runs where the test recorded three — and
 * passed everywhere else, because "everywhere else" was worktrees with no
 * `.paypal-emulator/` to damage. All five PRs of the #274 stack went green that way.
 *
 * So green depended on whether the developer happened to have local data,
 * which means the gate was answering a different question than the one it
 * claimed. This step asks the real one: it runs the suite in a checkout that
 * HAS a populated `.paypal-emulator/`, and then proves the directory is byte-identical
 * afterwards (#286, scope item 3).
 *
 * The populated directory is seeded into a throwaway worktree of HEAD, never
 * into the repository you are working in. Two reasons, both hard rules rather
 * than tidiness: `.paypal-emulator/` holds rows PayPal will not hand back (subscribers
 * arrive only from webhook deliveries and cannot be re-fetched), and a
 * developer may have PayPal Emulator running against it right now. Nothing here writes
 * to, reads from, or stats the real one.
 *
 * The seed is deliberately not credentials: one stored profile with synthetic
 * ids, one state file, and three `sync_runs` rows, which is the exact shape
 * the #285 reproduction used.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@libsql/client";

const root = process.cwd();

/** The rows the reproduction turns on: three runs, two of them successful. */
const SEEDED_RUNS = [
  ["populated-gate-1", "2026-01-01T00:00:00Z", 1],
  ["populated-gate-2", "2026-01-02T00:00:00Z", 1],
  ["populated-gate-3", "2026-01-03T00:00:00Z", 0],
];

/**
 * A state file with a stored profile, because a profile is the only thing
 * that puts PayPal Emulator in a credentialed mode: a test that reads the real state
 * file gets a different mode from the one it set up, which is the other half
 * of what #285 could do. The ids are synthetic and belong to no PayPal app.
 */
const SEEDED_STATE = {
  config: { sync_days: "31" },
  credentialProfiles: [
    {
      id: "populated-gate",
      label: "Populated gate",
      clientId: "populated-gate-client-id",
      clientSecret: "populated-gate-secret",
    },
  ],
  activeCredentialProfileId: "populated-gate",
};

async function seed(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, "state.json"),
    `${JSON.stringify(SEEDED_STATE, null, 2)}\n`,
    { mode: 0o600 },
  );

  const client = createClient({ url: `file:${join(dataDir, "offline.db")}` });
  try {
    // Column for column what lib/db.ts creates, `trigger` included (#334),
    // so the seeded file is one the app itself could have written.
    await client.execute(
      `CREATE TABLE IF NOT EXISTS sync_runs (
        id          TEXT PRIMARY KEY,
        started_at  TEXT NOT NULL,
        finished_at TEXT,
        success     INTEGER NOT NULL DEFAULT 1,
        error       TEXT,
        counts      TEXT NOT NULL DEFAULT '{}',
        kind        TEXT NOT NULL DEFAULT 'sync',
        trigger     TEXT NOT NULL DEFAULT 'manual'
      )`,
    );
    for (const [id, startedAt, success] of SEEDED_RUNS)
      await client.execute({
        sql: "INSERT INTO sync_runs (id, started_at, finished_at, success, trigger) VALUES (?, ?, ?, ?, ?)",
        args: [id, startedAt, startedAt, success, "manual"],
      });
  } finally {
    // Checkpointed and closed before the fingerprint, so the -wal and -shm
    // files the seed leaves behind are not read as damage the suite did.
    await client.execute("PRAGMA wal_checkpoint(TRUNCATE)");
    client.close();
  }
}

/**
 * Every entry under `dir`, by repo-relative path, as a string that changes
 * when anything about it does.
 *
 * Contents are the obvious half. The rest is there because "byte-identical"
 * has to mean the directory, not just the bytes of its regular files: a
 * symlink dropped in beside them, an empty directory, or a mode change all
 * pass a content hash untouched. The mode matters here more than most
 * places, because `state.json` holds a secret and is written 0600
 * deliberately (tests/unit/state-file-permissions.test.ts exists for that),
 * so a suite that relaxed it would be damage this step must not call clean.
 */
function fingerprint(dir) {
  const out = new Map();
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const abs = join(current, entry.name);
      const key = relative(dir, abs);
      const mode = lstatSync(abs).mode.toString(8);
      if (entry.isSymbolicLink()) {
        out.set(key, `symlink ${mode} ${readlinkSync(abs)}`);
        continue;
      }
      if (entry.isDirectory()) {
        // Recorded as well as walked: an empty directory has no files to
        // hash, so without this a suite could create one unseen.
        out.set(key, `dir ${mode}`);
        walk(abs);
        continue;
      }
      if (entry.isFile()) {
        const hash = createHash("sha256")
          .update(readFileSync(abs))
          .digest("hex");
        out.set(key, `file ${mode} ${hash}`);
      }
    }
  };
  walk(dir);
  return out;
}

/** What changed between two fingerprints, as lines a developer can act on. */
function damage(before, after) {
  const lines = [];
  for (const [path, hash] of after) {
    const was = before.get(path);
    if (was === undefined) lines.push(`created ${path}`);
    else if (was !== hash) lines.push(`modified ${path}`);
  }
  for (const path of before.keys())
    if (!after.has(path)) lines.push(`deleted ${path}`);
  return lines.sort();
}

async function main() {
  if (!existsSync(join(root, "node_modules")))
    throw new Error(
      "no node_modules here: run npm ci first, the throwaway worktree borrows this one",
    );

  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const scratch = mkdtempSync(
    join(tmpdir(), "paypal-emulator-populated-gate-"),
  );
  const tree = join(scratch, "tree");

  console.log(
    `  -> git worktree add ${tree} ${head.slice(0, 7)} (throwaway, never your .paypal-emulator)`,
  );
  execFileSync("git", ["worktree", "add", "--detach", "--quiet", tree, head], {
    cwd: root,
    stdio: ["ignore", "inherit", "inherit"],
  });

  // Ctrl-C during the minutes this step takes used to leak: `finally` does
  // not run when node exits on an unhandled SIGINT, and the terminal
  // delivers it to this process and the vitest child together. What was left
  // behind was a worktree still registered in `.git/worktrees` (which `git
  // worktree prune` will not clear while its directory exists) plus a
  // scratch tree in tmp, once per aborted push. One cleanup, called from
  // both ends.
  let cleaned = false;
  const clean = () => {
    if (cleaned) return;
    cleaned = true;
    // Best effort by design: this runs while the process is dying, and a
    // failure to remove a throwaway must not replace the reason it is
    // dying. `worktree remove` fails if the child still holds the tree, so
    // `worktree prune` picks up the registration either way.
    try {
      execFileSync("git", ["worktree", "remove", "--force", tree], {
        cwd: root,
        stdio: ["ignore", "ignore", "inherit"],
      });
    } catch {
      try {
        rmSync(tree, { recursive: true, force: true });
        execFileSync("git", ["worktree", "prune"], {
          cwd: root,
          stdio: "ignore",
        });
      } catch {
        console.error(`  ! could not remove the throwaway worktree at ${tree}`);
      }
    }
    rmSync(scratch, { recursive: true, force: true });
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => {
      clean();
      // 128 + signal number, the shell's own convention, so an aborted push
      // is not reported as a failed gate.
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  }

  try {
    // Borrowed rather than installed: the point is the suite this tree holds,
    // not a second dependency resolution, and `npm ci` here would cost more
    // than every other pre-push step put together.
    symlinkSync(join(root, "node_modules"), join(tree, "node_modules"), "dir");

    const dataDir = join(tree, ".paypal-emulator");
    await seed(dataDir);
    const before = fingerprint(dataDir);
    console.log(
      `  -> seeded ${before.size} files into ${relative(scratch, dataDir)} (${SEEDED_RUNS.length} sync_runs rows, one stored profile)`,
    );

    // PAYPAL_EMULATOR_DATA_DIR is deleted deliberately: an inherited one would point
    // the suite somewhere else and this step would prove nothing. Every test
    // file has to redirect it for itself, which is exactly the rule under
    // test.
    const env = { ...process.env };
    delete env.PAYPAL_EMULATOR_DATA_DIR;
    // The child runs without COVERAGE, so vitest prints its "the floor was
    // NOT checked by this run" notice here on every healthy push. That is
    // true and it is not this step's job: the floor belongs to the unit step
    // above, which measures. Said here so the reader meets the explanation
    // before the notice (raised in review of #305).
    console.log(
      "  -> npx vitest run (no PAYPAL_EMULATOR_DATA_DIR inherited; no coverage, the floor is the unit step's)",
    );
    let suitePassed = true;
    try {
      execFileSync("npx", ["vitest", "run"], {
        cwd: tree,
        env,
        stdio: ["ignore", "inherit", "inherit"],
      });
    } catch (err) {
      // A non-zero exit is the suite's answer and is caught, not thrown on:
      // a suite that failed may ALSO have written to the data directory, and
      // the write is the more expensive finding of the two. Vitest has
      // already printed which tests failed.
      //
      // A launcher that never ran is a different event and must not be
      // reported as an isolation failure. `execFileSync` throws the same
      // shape for all three, so the fields are what tell them apart: `code`
      // is set when the spawn itself failed (ENOENT, EACCES) and `signal`
      // when the child was killed. Only `status` is the suite speaking.
      if (err.code !== undefined || err.signal !== undefined) throw err;
      suitePassed = false;
    }

    const changed = damage(before, fingerprint(dataDir));
    if (changed.length > 0)
      console.error(
        `\nThe unit suite reached the data directory of the checkout it ran in:\n${changed
          .map((line) => `  ${line}`)
          .join(
            "\n",
          )}\n\nThat directory stands in for the developer's real .paypal-emulator, where rows arrive only from webhook deliveries and cannot be re-fetched. See tests/stubs/data-dir-check.ts and issue #286.`,
      );
    if (!suitePassed)
      console.error(
        "\nThe unit suite failed with a populated data directory present. That is the case #285 broke, so read the failures above as isolation first: a test that reads real rows counts more of them than it wrote.",
      );
    if (changed.length > 0 || !suitePassed) return 1;

    console.log(
      `  ✓ populated data dir: suite green with ${before.size} files present, and all ${before.size} byte-identical afterwards.`,
    );
    return 0;
  } finally {
    clean();
  }
}

// `fileURLToPath`, not `new URL(...).pathname`, and the same line the two
// sibling gates use (scripts/check-docs.mjs, scripts/audit-gate.mjs): a
// pathname is percent-encoded, so a checkout under a directory with a space,
// a `%` or a `#` in its name compared unequal, `main()` never ran, and this
// file exited 0 in silence. Step 7 of the pre-push gate would have reported
// a pass having done nothing, which is the failure class this script exists
// to catch (found in review of #305).
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  process.exit(await main());
