/**
 * Tests for e2e/support/reset-data-dir.mjs, the recursive delete every e2e
 * PayPal Emulator server runs before it boots (#830).
 *
 * What it must NOT delete is the contract that matters: `.paypal-emulator/` holds the
 * developer's databases, webhook history, cassettes, signing key and
 * plaintext sandbox credentials, none of which can be fetched again. So every
 * refusal is asserted twice, as a verdict and as a tree that is byte for byte
 * the tree it was before the call. Each case seeds a throwaway repository
 * root under the OS temp dir, never the checkout, so a regression here cannot
 * reach real data.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEVELOPER_DATA_DIR,
  E2E_DATA_DIRS,
  E2E_DATA_ROOT,
  TOOL_DATA_DIRS,
} from "@/e2e/support/data-dirs.mjs";
import {
  checkResetTarget,
  resetDataDir,
} from "@/e2e/support/reset-data-dir.mjs";
import {
  SEEDED_PROFILE_ID,
  SEEDED_PROFILE_LABEL,
} from "@/e2e/support/seeded-profile.mjs";

const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `paypal-emulator-reset-${label}-`));
  scratch.push(dir);
  return dir;
}

/**
 * A throwaway repository root shaped like the real one: developer data, two
 * server dirs, a file in the e2e root, a legacy flat sibling and a sibling
 * that shares the e2e root's prefix, each holding a sentinel file.
 */
function seedRepo(): string {
  const root = tempDir("repo");
  for (const dir of [
    DEVELOPER_DATA_DIR,
    E2E_DATA_DIRS.offline,
    E2E_DATA_DIRS.switch,
    ".paypal-emulator-switch",
    `${E2E_DATA_ROOT}-other`,
  ]) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, "sentinel.txt"), "synthetic");
  }
  writeFileSync(join(root, E2E_DATA_ROOT, "sentinel.txt"), "synthetic");
  writeFileSync(join(root, "package.json"), "{}");
  return root;
}

/** Every entry under `root`, relative and sorted: what a refusal must keep. */
function tree(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" }).sort();
}

/** What `resetDataDir` threw, as text, or a marker that it did not throw. */
function thrown(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "(did not throw)";
}

describe("reset-data-dir accepts", () => {
  it("an assigned server child, and wipes nothing beside it", () => {
    const root = seedRepo();
    const before = tree(root);

    const dir = resetDataDir(root, E2E_DATA_DIRS.offline, null);

    expect(dir).toBe(join(root, E2E_DATA_DIRS.offline));
    expect(existsSync(dir)).toBe(false);
    expect(tree(root)).toEqual(
      before.filter((entry) => !entry.startsWith(E2E_DATA_DIRS.offline)),
    );
  });

  it("an assigned server child with a credential pair, seeded as the one profile at 0600", () => {
    const root = seedRepo();

    const dir = resetDataDir(root, E2E_DATA_DIRS.switch, {
      clientId: "synthetic-client",
      secret: "synthetic-secret",
    });

    // The old sentinel went with the wipe: the dir holds the seed and only it.
    expect(readdirSync(dir)).toEqual(["state.json"]);
    const file = join(dir, "state.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const state = JSON.parse(readFileSync(file, "utf8")) as {
      dataSource: unknown;
      config: {
        credential_profiles: string;
        active_credential_profile: string;
      };
    };
    expect(state.dataSource).toBeNull();
    expect(state.config.active_credential_profile).toBe(SEEDED_PROFILE_ID);
    expect(JSON.parse(state.config.credential_profiles)).toEqual([
      expect.objectContaining({
        id: SEEDED_PROFILE_ID,
        label: SEEDED_PROFILE_LABEL,
        clientId: "synthetic-client",
        secret: "synthetic-secret",
      }),
    ]);
    expect(
      readFileSync(join(root, DEVELOPER_DATA_DIR, "sentinel.txt"), "utf8"),
    ).toBe("synthetic");
  });

  it.each(Object.entries({ ...E2E_DATA_DIRS, ...TOOL_DATA_DIRS }))(
    "the %s server's dir, relative or absolute",
    (_name, dir) => {
      const root = seedRepo();
      const expected = { ok: true, dir: join(root, dir) };
      expect(checkResetTarget(dir, root)).toEqual(expected);
      expect(checkResetTarget(`./${dir}/`, root)).toEqual(expected);
      expect(checkResetTarget(join(root, dir), root)).toEqual(expected);
    },
  );

  it("a server child on a machine with no .paypal-emulator-e2e yet, creating nothing", () => {
    const root = tempDir("fresh");

    resetDataDir(root, E2E_DATA_DIRS.visual, null);

    expect(readdirSync(root)).toEqual([]);
  });

  it("a repository reached through a symbolic link, which moves the whole tree rather than escaping it", () => {
    const root = seedRepo();
    const alias = join(tempDir("alias"), "repo");
    symlinkSync(root, alias);

    resetDataDir(alias, E2E_DATA_DIRS.offline, null);

    expect(existsSync(join(root, E2E_DATA_DIRS.offline))).toBe(false);
    expect(existsSync(join(root, E2E_DATA_DIRS.switch, "sentinel.txt"))).toBe(
      true,
    );
  });
});

/**
 * Every boundary the issue names, plus the near misses a prefix test would
 * wave through. Each row is a target and the reason it has to carry.
 */
const REFUSED: ReadonlyArray<
  [title: string, target: (root: string) => string | undefined, reason: RegExp]
> = [
  ["no directory at all", () => undefined, /a data directory is required/],
  ["an empty string", () => "", /a data directory is required/],
  ["only whitespace", () => "   ", /a data directory is required/],
  ["the e2e root itself", () => E2E_DATA_ROOT, /e2e data root .* itself/],
  [
    "the e2e root with a trailing slash",
    () => `${E2E_DATA_ROOT}/`,
    /e2e data root .* itself/,
  ],
  [
    "the e2e root, absolute",
    (root) => join(root, E2E_DATA_ROOT),
    /e2e data root .* itself/,
  ],
  [
    ".paypal-emulator",
    () => DEVELOPER_DATA_DIR,
    /developer's own data directory/,
  ],
  [
    ".paypal-emulator with a trailing slash",
    () => `${DEVELOPER_DATA_DIR}/`,
    /developer's own data directory/,
  ],
  [
    ".paypal-emulator, absolute",
    (root) => join(root, DEVELOPER_DATA_DIR),
    /developer's own data directory/,
  ],
  [
    "a directory beneath .paypal-emulator named like a server dir",
    () => `${DEVELOPER_DATA_DIR}/offline`,
    /developer's own data directory/,
  ],
  [
    "a file beneath .paypal-emulator",
    () => `${DEVELOPER_DATA_DIR}/sentinel.txt`,
    /developer's own data directory/,
  ],
  ["the repository root as .", () => ".", /repository root .*, or above it/],
  [
    "the repository root, absolute",
    (root) => root,
    /repository root .*, or above it/,
  ],
  [
    "the directory above the repository, absolute",
    (root) => dirname(root),
    /repository root .*, or above it/,
  ],
  ["the filesystem root", () => "/", /repository root .*, or above it/],
  [
    "a root-level sibling named like a data dir",
    () => ".paypal-emulator-switch",
    /a sibling of .*\.paypal-emulator-e2e/,
  ],
  [
    "a sibling that shares the e2e root's prefix",
    () => `${E2E_DATA_ROOT}-other`,
    /a sibling of .*\.paypal-emulator-e2e/,
  ],
  ["an unrelated sibling", () => "app", /a sibling of .*\.paypal-emulator-e2e/],
  [
    "a path outside the repository",
    () => join(tmpdir(), "paypal-emulator-reset-elsewhere"),
    /not inside .*\.paypal-emulator-e2e/,
  ],
  ["traversal above the repository", () => "..", /`\.\.` segment/],
  [
    "traversal out of the e2e root into .paypal-emulator",
    () => `${E2E_DATA_ROOT}/../${DEVELOPER_DATA_DIR}`,
    /`\.\.` segment/,
  ],
  [
    "traversal out of a server child into .paypal-emulator",
    () => `${E2E_DATA_DIRS.offline}/../../${DEVELOPER_DATA_DIR}`,
    /`\.\.` segment/,
  ],
  [
    "traversal that lands back on an assigned child",
    () => `${E2E_DATA_DIRS.offline}/../switch`,
    /`\.\.` segment/,
  ],
  [
    "traversal written with backslashes",
    () => `${E2E_DATA_ROOT}\\..\\${DEVELOPER_DATA_DIR}`,
    /`\.\.` segment/,
  ],
  [
    "an unassigned child of the e2e root",
    () => `${E2E_DATA_ROOT}/unknown`,
    /not one of the server directories/,
  ],
  [
    "a directory beneath an assigned child",
    () => `${E2E_DATA_DIRS.offline}/nested`,
    /not one of the server directories/,
  ],
  // On a case-insensitive volume (APFS by default) each of these spells a
  // real directory, so each one has to be refused by the branch named here,
  // not by whichever branch happens to catch it.
  [
    "the e2e root in different case, above an assigned child",
    () => `${E2E_DATA_ROOT.toUpperCase()}/offline`,
    /^it is not inside \/.*\/\.paypal-emulator-e2e$/,
  ],
  [
    "an assigned child in different case",
    () => `${E2E_DATA_ROOT}/${"offline".toUpperCase()}`,
    /^it is not one of the server directories e2e\/support\/data-dirs\.mjs assigns$/,
  ],
  [
    ".paypal-emulator in different case",
    () => DEVELOPER_DATA_DIR.toUpperCase(),
    /^it is a sibling of \/.*\/\.paypal-emulator-e2e, not a child of it$/,
  ],
];

describe("reset-data-dir refuses, before deleting anything,", () => {
  it.each(REFUSED)("%s", (_title, target, reason) => {
    const root = seedRepo();
    const dir = target(root);
    const before = tree(root);

    const verdict = checkResetTarget(dir, root);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toMatch(reason);

    expect(thrown(() => resetDataDir(root, dir, null))).toMatch(
      /^reset-data-dir: refusing /,
    );
    expect(tree(root)).toEqual(before);
  });

  describe("a symbolic link that would carry the wipe out of its child", () => {
    it("at .paypal-emulator-e2e, pointing at .paypal-emulator", () => {
      const root = tempDir("link-root");
      mkdirSync(join(root, DEVELOPER_DATA_DIR, "offline"), { recursive: true });
      writeFileSync(
        join(root, DEVELOPER_DATA_DIR, "offline", "sentinel.txt"),
        "synthetic",
      );
      symlinkSync(join(root, DEVELOPER_DATA_DIR), join(root, E2E_DATA_ROOT));
      const before = tree(root);

      const verdict = checkResetTarget(E2E_DATA_DIRS.offline, root);
      expect(verdict).toEqual({
        ok: false,
        reason: expect.stringMatching(
          /\.paypal-emulator-e2e is a symbolic link/,
        ),
      });
      expect(
        thrown(() => resetDataDir(root, E2E_DATA_DIRS.offline, null)),
      ).toMatch(/^reset-data-dir: refusing /);
      expect(tree(root)).toEqual(before);
    });

    it("at the server child, pointing at .paypal-emulator", () => {
      const root = seedRepo();
      rmSync(join(root, E2E_DATA_DIRS.offline), { recursive: true });
      symlinkSync(
        join(root, DEVELOPER_DATA_DIR),
        join(root, E2E_DATA_DIRS.offline),
      );
      const before = tree(root);

      expect(checkResetTarget(E2E_DATA_DIRS.offline, root)).toEqual({
        ok: false,
        reason: expect.stringMatching(/offline is a symbolic link/),
      });
      expect(
        thrown(() =>
          resetDataDir(root, E2E_DATA_DIRS.offline, {
            clientId: "synthetic-client",
            secret: "synthetic-secret",
          }),
        ),
      ).toMatch(/^reset-data-dir: refusing /);
      expect(tree(root)).toEqual(before);
      expect(existsSync(join(root, DEVELOPER_DATA_DIR, "state.json"))).toBe(
        false,
      );
    });

    it("at the server child, dangling", () => {
      const root = seedRepo();
      rmSync(join(root, E2E_DATA_DIRS.offline), { recursive: true });
      symlinkSync(
        join(root, "no-such-target"),
        join(root, E2E_DATA_DIRS.offline),
      );

      expect(checkResetTarget(E2E_DATA_DIRS.offline, root)).toEqual({
        ok: false,
        reason: expect.stringMatching(/offline is a symbolic link/),
      });
    });
  });
});

/**
 * The command line playwright.config.ts runs, against a COPY of the helper
 * placed in a throwaway repository: the helper resolves its target against the
 * repository it sits in, so the copy can only ever reach the throwaway one,
 * whatever this test passes it.
 */
describe("node e2e/support/reset-data-dir.mjs", () => {
  function installCopy(root: string): string {
    const support = join(root, "e2e", "support");
    mkdirSync(support, { recursive: true });
    for (const file of [
      "reset-data-dir.mjs",
      "data-dirs.mjs",
      "seeded-profile.mjs",
    ]) {
      copyFileSync(
        join(process.cwd(), "e2e", "support", file),
        join(support, file),
      );
    }
    return join(support, "reset-data-dir.mjs");
  }

  function run(script: string, args: string[], cwd: string) {
    return spawnSync(process.execPath, [script, ...args], {
      cwd,
      encoding: "utf8",
    });
  }

  it("resets and seeds the assigned child against its own repository, not the working directory", () => {
    const root = seedRepo();
    const script = installCopy(root);

    const result = run(
      script,
      [E2E_DATA_DIRS.offline, "synthetic-client", "synthetic-secret"],
      tempDir("elsewhere"),
    );

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(readdirSync(join(root, E2E_DATA_DIRS.offline))).toEqual([
      "state.json",
    ]);
  });

  it("exits 1 naming the refusal, with .paypal-emulator untouched", () => {
    const root = seedRepo();
    const script = installCopy(root);
    const before = tree(join(root, DEVELOPER_DATA_DIR));

    const result = run(script, [DEVELOPER_DATA_DIR], root);

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(
      /^reset-data-dir: refusing "\.paypal-emulator": it is the developer's own data directory/,
    );
    expect(tree(join(root, DEVELOPER_DATA_DIR))).toEqual(before);
  });

  it("exits 1 when given no directory", () => {
    const root = seedRepo();
    const script = installCopy(root);

    const result = run(script, [], root);

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/a data directory is required/);
  });
});
