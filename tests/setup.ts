/**
 * Process-wide policy for the unit and component projects, and since #304
 * for the sandbox contract runner as well: vitest.contract.config.mts loads
 * this file too, because that is the one suite carrying real credentials.
 *
 * Five policies, all installed before each test file is evaluated:
 *
 * 1. The inherited `PAYPAL_EMULATOR_DATA_DIR` is replaced by a quarantine directory.
 *    A module alias can refuse a data dir PayPal Emulator resolves in THIS process,
 *    but nothing in-process can see what a child does: several unit files
 *    launch `node scripts/*.mjs`, `git` and the pre-push hook, and a child
 *    inherits the environment. With no variable set it would resolve the
 *    developer's real `.paypal-emulator` and write there, invisibly. The same reset
 *    also stops a file that never calls `tempDataDir()` from inheriting the
 *    directory the PREVIOUS file in the worker set, which used to make the
 *    guard's answer depend on file order.
 * 2. Node's filesystem builtin is patched, because a direct `node:fs` call
 *    bypasses every module alias. Its ESM named exports are then
 *    synchronized so static imports receive the guarded functions too.
 * 3. The child-process launchers are patched, for the one case the
 *    quarantine cannot reach: an environment a test builds from scratch
 *    rather than inherits. That includes the launchers `util.promisify`
 *    hands back for `exec` and `execFile` (#1138).
 * 4. An inherited `PORT` is removed. PayPal Emulator derives its own origin, its
 *    emulator URLs and its tunnel target from the port Next is bound to
 *    (lib/env.ts `getPayPalEmulatorPort`), so a `PORT` left in the developer's shell
 *    would move every expected `localhost:2999` in the suite and fail files
 *    that never mention a port (#1037). A test that needs one stubs it.
 * 5. An inherited `PAYPAL_EMULATOR_TRUSTED_HOSTS` is removed. It widens the
 *    Host check every gate test pins (lib/request-origin.ts), so a value in
 *    the developer's shell would let a "refused" Host through and fail files
 *    that never mention it (#1186). A test that needs one stubs it.
 *
 * The marker lives on the builtin object because Vitest may execute this
 * setup file more than once per worker; the environment reset is repeated
 * deliberately, since a previous file's `tempDataDir()` is exactly what it
 * has to undo.
 */
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import {
  QUARANTINE_DATA_DIR,
  refuseChildDataDir,
  refusal,
  refuseRealDataPath,
} from "./stubs/data-dir-check";

process.env.PAYPAL_EMULATOR_DATA_DIR = QUARANTINE_DATA_DIR;
delete process.env.PORT;
delete process.env.PAYPAL_EMULATOR_TRUSTED_HOSTS;

const INSTALLED = Symbol.for("paypal-emulator.test-filesystem-guard");

/** Argument positions containing paths for callback, sync and stream APIs. */
const filesystemMethods = {
  access: [0],
  accessSync: [0],
  appendFile: [0],
  appendFileSync: [0],
  chmod: [0],
  chmodSync: [0],
  chown: [0],
  chownSync: [0],
  copyFile: [0, 1],
  copyFileSync: [0, 1],
  cp: [0, 1],
  cpSync: [0, 1],
  createReadStream: [0],
  createWriteStream: [0],
  glob: [0],
  globSync: [0],
  exists: [0],
  existsSync: [0],
  lchmod: [0],
  lchmodSync: [0],
  lchown: [0],
  lchownSync: [0],
  link: [0, 1],
  linkSync: [0, 1],
  lstat: [0],
  lstatSync: [0],
  lutimes: [0],
  lutimesSync: [0],
  mkdir: [0],
  mkdirSync: [0],
  openAsBlob: [0],
  mkdtemp: [0],
  mkdtempSync: [0],
  open: [0],
  openSync: [0],
  opendir: [0],
  opendirSync: [0],
  readFile: [0],
  readFileSync: [0],
  readdir: [0],
  readdirSync: [0],
  readlink: [0],
  readlinkSync: [0],
  realpath: [0],
  realpathSync: [0],
  rename: [0, 1],
  renameSync: [0, 1],
  rm: [0],
  rmSync: [0],
  rmdir: [0],
  rmdirSync: [0],
  stat: [0],
  statSync: [0],
  statfs: [0],
  statfsSync: [0],
  symlink: [0, 1],
  symlinkSync: [0, 1],
  truncate: [0],
  truncateSync: [0],
  unlink: [0],
  unlinkSync: [0],
  unwatchFile: [0],
  utimes: [0],
  utimesSync: [0],
  watch: [0],
  watchFile: [0],
  writeFile: [0],
  writeFileSync: [0],
} as const satisfies Partial<Record<keyof typeof fs, readonly number[]>>;

/** Argument positions containing paths for node:fs/promises APIs. */
const promiseMethods = {
  access: [0],
  glob: [0],
  appendFile: [0],
  chmod: [0],
  chown: [0],
  copyFile: [0, 1],
  cp: [0, 1],
  lchmod: [0],
  lchown: [0],
  link: [0, 1],
  lstat: [0],
  lutimes: [0],
  mkdir: [0],
  mkdtemp: [0],
  open: [0],
  opendir: [0],
  readFile: [0],
  readdir: [0],
  readlink: [0],
  realpath: [0],
  rename: [0, 1],
  rm: [0],
  rmdir: [0],
  stat: [0],
  statfs: [0],
  symlink: [0, 1],
  truncate: [0],
  unlink: [0],
  utimes: [0],
  watch: [0],
  writeFile: [0],
} as const satisfies Partial<
  Record<keyof typeof fs.promises, readonly number[]>
>;

type PathFunction = (...args: readonly unknown[]) => unknown;

function isPathFunction(value: unknown): value is PathFunction {
  return typeof value === "function";
}

/** `original`, with the named path arguments refused before it reaches disk. */
function guardPathArguments(
  label: string,
  original: PathFunction,
  pathIndexes: readonly number[],
): PathFunction {
  return new Proxy(original, {
    apply(method, thisArg, args) {
      for (const index of pathIndexes) {
        const denied = refuseRealDataPath(args[index]);
        if (denied !== null) {
          throw refusal(
            `Refusing filesystem ${label} for ${denied.path}`,
            denied.reason,
          );
        }
      }
      return Reflect.apply(method, thisArg, args);
    },
  });
}

function guardFilesystemMethods(
  target: object,
  methods: Readonly<Record<string, readonly number[]>>,
): void {
  for (const [name, pathIndexes] of Object.entries(methods)) {
    const original: unknown = Reflect.get(target, name);
    if (!isPathFunction(original)) continue;

    // `realpathSync.native` is a second implementation hanging off the
    // function being wrapped, and a Proxy forwards property reads straight to
    // its target: without this it stays reachable, unguarded, through the
    // guarded function. Written onto the original, which is what the proxy
    // will hand back.
    const native: unknown = Reflect.get(original, "native");
    if (isPathFunction(native)) {
      Reflect.set(
        original,
        "native",
        guardPathArguments(`${name}.native`, native, pathIndexes),
      );
    }

    Reflect.set(target, name, guardPathArguments(name, original, pathIndexes));
  }
}

/**
 * The child-process launchers a test can hand a hand-built environment to.
 *
 * A child that simply inherits this process's environment is already safe:
 * the quarantine above means the variable is never absent. One built from
 * scratch is the remaining way to hand a child the developer's real
 * `.paypal-emulator`, and tests/support/git-sandbox.ts exists to build exactly that
 * kind of curated environment.
 */
const childProcessLaunchers = [
  "exec",
  "execFile",
  "execFileSync",
  "execSync",
  "fork",
  "spawn",
  "spawnSync",
] as const satisfies readonly (keyof typeof childProcess)[];

function isEnvironment(value: unknown): value is NodeJS.ProcessEnv {
  return typeof value === "object" && value !== null;
}

/**
 * The environment a launcher was told to give the child, or null when it was
 * given none and the child therefore inherits this process's.
 *
 * Every launcher takes its options as the last object argument: `spawn(cmd,
 * args, options)`, `exec(cmd, options, callback)`, `fork(path, args,
 * options)`. Arrays are argument lists and functions are callbacks, so the
 * scan skips both and reads whichever object it meets first from the end.
 */
function curatedEnvironment(
  args: readonly unknown[],
): NodeJS.ProcessEnv | null {
  for (let index = args.length - 1; index >= 0; index -= 1) {
    const options = args[index];
    if (typeof options !== "object" || options === null) continue;
    if (Array.isArray(options)) continue;
    const env: unknown = Reflect.get(options, "env");
    return isEnvironment(env) ? env : null;
  }
  return null;
}

/** `original`, refusing a hand-built environment before it launches a child. */
function guardEnvironmentArgument(
  label: string,
  original: PathFunction,
): PathFunction {
  return new Proxy(original, {
    apply(method, thisArg, args) {
      const env = curatedEnvironment(args);
      if (env !== null) {
        const reason = refuseChildDataDir(env.PAYPAL_EMULATOR_DATA_DIR);
        if (reason !== null) {
          throw refusal(
            `Refusing to launch ${label} with a hand-built environment`,
            `${reason}. A child inherits nothing this process was not asked to pass on, so whatever it runs would resolve its own data directory`,
          );
        }
      }
      return Reflect.apply(method, thisArg, args);
    },
  });
}

function guardChildProcessEnvironments(): void {
  for (const name of childProcessLaunchers) {
    const original: unknown = Reflect.get(childProcess, name);
    if (!isPathFunction(original)) continue;

    const guarded = guardEnvironmentArgument(name, original);
    const custom: unknown = Reflect.get(original, promisify.custom);
    if (!isPathFunction(custom)) {
      Reflect.set(childProcess, name, guarded);
      continue;
    }

    // `exec` and `execFile` carry a second launcher on
    // `[util.promisify.custom]`, which is what `promisify(execFile)` returns
    // and which never calls through the guarded function (#1138). Unlike
    // `realpathSync.native` above it cannot be replaced on the original:
    // Node defines it non-writable and non-configurable, and for such a
    // property a Proxy `get` trap must report the target's own value. So
    // these two are replaced by a plain function that forwards to the
    // guarded proxy and carries a guarded copy of the custom launcher.
    const launcher = function (this: unknown, ...args: unknown[]): unknown {
      return Reflect.apply(guarded, this, args);
    };
    Object.defineProperties(launcher, {
      name: { value: name },
      length: { value: original.length },
      [promisify.custom]: {
        value: guardEnvironmentArgument(`promisify(${name})`, custom),
      },
    });
    Reflect.set(childProcess, name, launcher);
  }
}

if (!Reflect.get(fs, INSTALLED)) {
  guardFilesystemMethods(fs, filesystemMethods);
  guardFilesystemMethods(fs.promises, promiseMethods);
  guardChildProcessEnvironments();
  Reflect.set(fs, INSTALLED, true);
  syncBuiltinESMExports();
}
