/**
 * Process-wide policy for the unit and component projects.
 *
 * A module alias can guard Studio's own dataDir() and libSQL imports, but a
 * direct node:fs call bypasses both. Patch Node's builtin module before each
 * test file is evaluated, then synchronize its ESM named exports so static
 * imports receive the guarded functions too. The marker lives on the builtin
 * object because Vitest may execute this setup file more than once per worker.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { refusal, refuseRealDataPath } from "./stubs/data-dir-check";

const INSTALLED = Symbol.for("studio.test-filesystem-guard");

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

function guardFilesystemMethods(
  target: object,
  methods: Readonly<Record<string, readonly number[]>>,
): void {
  for (const [name, pathIndexes] of Object.entries(methods)) {
    const original: unknown = Reflect.get(target, name);
    if (typeof original !== "function") continue;

    const guarded = new Proxy(original, {
      apply(method, thisArg, args) {
        for (const index of pathIndexes) {
          const denied = refuseRealDataPath(args[index]);
          if (denied !== null) {
            throw refusal(
              `Refusing filesystem ${name} for ${denied.path}`,
              denied.reason,
            );
          }
        }
        return Reflect.apply(method, thisArg, args);
      },
    });
    Reflect.set(target, name, guarded);
  }
}

if (!Reflect.get(fs, INSTALLED)) {
  guardFilesystemMethods(fs, filesystemMethods);
  guardFilesystemMethods(fs.promises, promiseMethods);
  Reflect.set(fs, INSTALLED, true);
  syncBuiltinESMExports();
}
