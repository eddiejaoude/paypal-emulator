/**
 * Tests for scripts/check-node-version.mjs, the check `.husky/pre-push` runs
 * before its first gate (#836).
 *
 * The contract is the decision plus the line a refused contributor reads: a
 * match on the major passes whatever the minor and patch, a different major
 * is refused naming both versions and the command that fixes it, and an
 * `.nvmrc` the check cannot read (missing, empty, an alias) is refused rather
 * than waved through, because "could not tell" is not "matches".
 */
import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkNodeVersion } from "../../scripts/check-node-version.mjs";

describe("check-node-version: the running major against .nvmrc", () => {
  it.each([
    ["the exact pinned version", "24.20.0", "24.20.0\n"],
    ["a different patch of the pinned major", "24.20.1", "24.20.0\n"],
    ["a different minor of the pinned major", "24.11.0", "24.20.0"],
    ["a v-prefixed pin, as nvm writes it", "24.20.0", "v24.20.0\n"],
    ["a major-only pin", "24.20.0", "24"],
    ["a pin padded with whitespace", "24.20.0", "  24.20.0  \r\n"],
  ])("passes on %s", (_name, running, nvmrc) => {
    const result = checkNodeVersion(running, nvmrc);

    expect(result.ok).toBe(true);
    expect(result.message).toContain(`Node ${running}`);
  });

  it("refuses the next major up, naming both versions and the fix", () => {
    expect(checkNodeVersion("26.8.2", "24.20.0\n")).toEqual({
      ok: false,
      message:
        "Run `nvm use`: the gate runs on Node 26.8.2, `.nvmrc` pins 24.20.0.",
    });
  });

  it("refuses the major below, which `engines` would also reject", () => {
    const result = checkNodeVersion("22.23.2", "24.20.0\n");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("Node 22.23.2");
  });

  // A prefix match would read 2 as matching 24; the major is compared whole.
  it("refuses a major that is only a prefix of the pinned one", () => {
    expect(checkNodeVersion("2.0.0", "24.20.0").ok).toBe(false);
    expect(checkNodeVersion("240.0.0", "24.20.0").ok).toBe(false);
  });

  it("refuses a missing .nvmrc", () => {
    const result = checkNodeVersion("24.20.0", null);

    expect(result.ok).toBe(false);
    expect(result.message).toContain("`.nvmrc` is missing");
    // The hook refuses a dirty tree before this check, so a missing .nvmrc
    // there is one the pushed commit deleted: HEAD no longer has it, and the
    // remedy has to name a ref that does.
    expect(result.message).toContain("git checkout origin/main -- .nvmrc");
  });

  it.each([
    ["empty", ""],
    ["only whitespace", " \n\t\n"],
  ])("refuses an %s .nvmrc", (_name, nvmrc) => {
    const result = checkNodeVersion("24.20.0", nvmrc);

    expect(result.ok).toBe(false);
    expect(result.message).toContain("`.nvmrc` is empty");
  });

  it.each([["lts/*"], ["node"], ["lts/krypton"], ["24.x"], ["24.20.0.1"]])(
    "refuses %s, an .nvmrc that is not a version number",
    (nvmrc) => {
      const result = checkNodeVersion("24.20.0", nvmrc);

      expect(result.ok).toBe(false);
      expect(result.message).toContain(`holds "${nvmrc}"`);
    },
  );
});

/**
 * The CLI the hook runs: the script copied into a scratch root, so `.nvmrc`
 * can be missing or wrong without touching the checkout's. The root is under
 * tmpdir() on purpose: on macOS that is a symlink into /private, the case in
 * which a plain `resolve(argv[1])` main-guard skipped main() and exited 0.
 */
describe("check-node-version: the CLI exits as the hook needs", () => {
  const root = mkdtempSync(join(tmpdir(), "paypal-emulator-node-pin-"));
  const script = join(root, "scripts", "check-node-version.mjs");
  mkdirSync(join(root, "scripts"));
  copyFileSync(
    resolve(__dirname, "../../scripts/check-node-version.mjs"),
    script,
  );
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const major = Number(process.versions.node.split(".")[0]);
  const run = (nvmrc: string | null) => {
    rmSync(join(root, ".nvmrc"), { force: true });
    if (nvmrc !== null) writeFileSync(join(root, ".nvmrc"), nvmrc);
    return spawnSync(process.execPath, [script], { encoding: "utf8" });
  };

  it("exits 0 when the running major is the pinned one", () => {
    const result = run(`${process.versions.node}\n`);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("matches");
  });

  it("exits 1 with the refusal on stdout for another major", () => {
    const result = run(`${major + 2}.0.0\n`);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(`\`.nvmrc\` pins ${major + 2}.0.0`);
  });

  it("exits 1 when .nvmrc is missing", () => {
    const result = run(null);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("`.nvmrc` is missing");
  });
});
