#!/usr/bin/env node
/**
 * populated-data-dir-gate — the unit suite, run against a data directory that
 * has data in it.
 *
 *   npm run test:unit:populated
 *
 * Why this exists. #285 was the unit suite writing its fixtures into the
 * developer's live database: `lib/state-store.ts` resolved `.studio` into a
 * module-level constant, ESM hoisted the import above the `tempDataDir()`
 * that was supposed to redirect it, and the store then read and WROTE the
 * real directory. It surfaced as one arithmetic failure on one machine —
 * `getSyncRunTotals` counting four runs where the test recorded three — and
 * passed everywhere else, because "everywhere else" was worktrees with no
 * `.studio/` to damage. All five PRs of the #274 stack went green that way.
 *
 * So green depended on whether the developer happened to have local data,
 * which means the gate was answering a different question than the one it
 * claimed. This step asks the real one: it runs the suite in a checkout that
 * HAS a populated `.studio/`, and then proves the directory is byte-identical
 * afterwards (#286, scope item 3).
 *
 * The populated directory is seeded into a throwaway worktree of HEAD, never
 * into the repository you are working in. Two reasons, both hard rules rather
 * than tidiness: `.studio/` holds rows PayPal will not hand back (subscribers
 * arrive only from webhook deliveries and cannot be re-fetched), and a
 * developer may have Studio running against it right now. Nothing here writes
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
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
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
 * that puts Studio in a credentialed mode: a test that reads the real state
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
    await client.execute(
      `CREATE TABLE IF NOT EXISTS sync_runs (
        id          TEXT PRIMARY KEY,
        started_at  TEXT NOT NULL,
        finished_at TEXT,
        success     INTEGER NOT NULL DEFAULT 1,
        error       TEXT,
        counts      TEXT NOT NULL DEFAULT '{}',
        kind        TEXT NOT NULL DEFAULT 'sync'
      )`,
    );
    for (const [id, startedAt, success] of SEEDED_RUNS)
      await client.execute({
        sql: "INSERT INTO sync_runs (id, started_at, finished_at, success) VALUES (?, ?, ?, ?)",
        args: [id, startedAt, startedAt, success],
      });
  } finally {
    // Checkpointed and closed before the fingerprint, so the -wal and -shm
    // files the seed leaves behind are not read as damage the suite did.
    await client.execute("PRAGMA wal_checkpoint(TRUNCATE)");
    client.close();
  }
}

/** Every file under `dir`, by repo-relative path, with a content hash. */
function fingerprint(dir) {
  const out = new Map();
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const abs = join(current, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile())
        out.set(
          relative(dir, abs),
          createHash("sha256").update(readFileSync(abs)).digest("hex"),
        );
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
  const scratch = mkdtempSync(join(tmpdir(), "studio-populated-gate-"));
  const tree = join(scratch, "tree");

  console.log(
    `  -> git worktree add ${tree} ${head.slice(0, 7)} (throwaway, never your .studio)`,
  );
  execFileSync("git", ["worktree", "add", "--detach", "--quiet", tree, head], {
    cwd: root,
    stdio: ["ignore", "inherit", "inherit"],
  });

  try {
    // Borrowed rather than installed: the point is the suite this tree holds,
    // not a second dependency resolution, and `npm ci` here would cost more
    // than every other pre-push step put together.
    symlinkSync(join(root, "node_modules"), join(tree, "node_modules"), "dir");

    const dataDir = join(tree, ".studio");
    await seed(dataDir);
    const before = fingerprint(dataDir);
    console.log(
      `  -> seeded ${before.size} files into ${relative(scratch, dataDir)} (${SEEDED_RUNS.length} sync_runs rows, one stored profile)`,
    );

    // STUDIO_DATA_DIR is deleted deliberately: an inherited one would point
    // the suite somewhere else and this step would prove nothing. Every test
    // file has to redirect it for itself, which is exactly the rule under
    // test.
    const env = { ...process.env };
    delete env.STUDIO_DATA_DIR;
    console.log("  -> npx vitest run (no STUDIO_DATA_DIR inherited)");
    let suitePassed = true;
    try {
      execFileSync("npx", ["vitest", "run"], {
        cwd: tree,
        env,
        stdio: ["ignore", "inherit", "inherit"],
      });
    } catch {
      // Caught rather than thrown on: a suite that failed may ALSO have
      // written to the data directory, and the write is the more expensive
      // finding of the two. Vitest has already printed which tests failed.
      suitePassed = false;
    }

    const changed = damage(before, fingerprint(dataDir));
    if (changed.length > 0)
      console.error(
        `\nThe unit suite reached the data directory of the checkout it ran in:\n${changed
          .map((line) => `  ${line}`)
          .join(
            "\n",
          )}\n\nThat directory stands in for the developer's real .studio, where rows arrive only from webhook deliveries and cannot be re-fetched. See tests/stubs/data-dir-check.ts and issue #286.`,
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
    execFileSync("git", ["worktree", "remove", "--force", tree], {
      cwd: root,
      stdio: ["ignore", "ignore", "inherit"],
    });
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname))
  process.exit(await main());
