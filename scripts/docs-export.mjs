#!/usr/bin/env node
/**
 * docs-export — builds the public docs site (#1434): the landing page and
 * every /docs page as static files for GitHub Pages.
 *
 *   npm run docs:export
 *
 * Writes `out/` at the repository root, then checks it (see auditExport).
 * Exit code 0 when the site built and every internal link and asset in it
 * resolves; 1 otherwise, with one `file: problem` line per finding.
 *
 * The site URL is PAYPAL_EMULATOR_DOCS_SITE_URL when set, otherwise the
 * GitHub Pages address of the repository package.json names
 * (`https://<owner>.github.io/<repo>/`). Its path becomes the base path every
 * link and asset is served under.
 *
 * The local app cannot be exported as it stands: its server actions, route
 * handlers, proxy.ts and per-request CSP nonce (`force-dynamic` in
 * app/layout.tsx, #870) all need a server. So the export never touches the
 * working tree. It copies the files git sees (tracked, plus new ones it does
 * not ignore, so a local preview shows uncommitted pages) to a temporary
 * directory, keeps only lib/docs-site.mjs's PUBLISHED_APP_ENTRIES under
 * app/, drops the server-only root modules and the `force-dynamic` line, and
 * builds that.
 * An allowlist rather than a delete list, so a route added to the local app
 * is simply not part of the docs site instead of breaking its build.
 *
 * The copy borrows node_modules as hard links (Linux) or a copy-on-write
 * clone (macOS), because a symlink would point outside the copy, and
 * Turbopack compiles nothing outside its root.
 */
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { PUBLISHED_APP_ENTRIES, docsSiteFromUrl } from "../lib/docs-site.mjs";
import { scrubGitEnv } from "./git-env.mjs";

/** Root modules of the local app's server, which the docs site has none of. */
const SERVER_ONLY_ROOT_FILES = new Set(["instrumentation.ts", "proxy.ts"]);

/** The line app/layout.tsx renders every page per request with (#870). */
const FORCE_DYNAMIC_LINE = 'export const dynamic = "force-dynamic";';

/**
 * What the copy's type check covers: the published routes and what they
 * import. The full tree still holds components that import the server
 * actions the copy no longer has; `npm run typecheck` checks those, here
 * they would only fail for being absent.
 */
const EXPORT_TSCONFIG_INCLUDE = [
  "next-env.d.ts",
  "app",
  "mdx-components.tsx",
  "types",
  ".next/types/**/*.ts",
];

/**
 * The GitHub Pages address of a GitHub repository URL as package.json writes
 * it (`git+https://github.com/owner/repo.git`, or an SSH remote). A repository
 * named `<owner>.github.io` is the owner's own site, served at the root.
 *
 * @param {string} repositoryUrl
 * @returns {string}
 */
export function defaultDocsSiteUrl(repositoryUrl) {
  const match = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(
    repositoryUrl,
  );
  if (!match) {
    throw new Error(
      `package.json's repository is not a GitHub URL ("${repositoryUrl}"), so there is no default GitHub Pages address: set PAYPAL_EMULATOR_DOCS_SITE_URL`,
    );
  }
  const owner = (match[1] ?? "").toLowerCase();
  const repo = match[2] ?? "";
  return repo.toLowerCase() === `${owner}.github.io`
    ? `https://${owner}.github.io/`
    : `https://${owner}.github.io/${repo}/`;
}

/**
 * Whether a tracked file belongs in the copy the docs site is built from.
 *
 * @param {string} file Repository-relative, `/`-separated.
 * @returns {boolean}
 */
export function isExportedFile(file) {
  if (SERVER_ONLY_ROOT_FILES.has(file)) return false;
  if (!file.startsWith("app/")) return true;
  const entry = file.slice("app/".length).split("/", 1)[0] ?? "";
  return PUBLISHED_APP_ENTRIES.includes(entry);
}

/**
 * app/layout.tsx without its `force-dynamic` line, which a static export
 * refuses. Throws unless the line is there exactly once, so a reworded
 * layout fails here, by name, rather than as a prerender error.
 *
 * @param {string} source
 * @returns {string}
 */
export function withoutForceDynamic(source) {
  const lines = source.split("\n");
  const at = lines.flatMap((line, i) =>
    line.trim() === FORCE_DYNAMIC_LINE ? [i] : [],
  );
  if (at.length !== 1) {
    throw new Error(
      `app/layout.tsx must hold \`${FORCE_DYNAMIC_LINE}\` exactly once for the docs export to remove; found ${at.length}`,
    );
  }
  lines.splice(at[0] ?? 0, 1);
  return lines.join("\n");
}

/** Attributes whose value is one URL. */
const URL_ATTRIBUTE = /\s(?:href|src|poster|action)="([^"]*)"/g;
/** Attributes whose value is a comma-separated list of `url descriptor`. */
const SRCSET_ATTRIBUTE =
  /\s(?:srcset|srcSet|imagesrcset|imageSrcSet)="([^"]*)"/g;
/** A sitemap entry. */
const SITEMAP_LOC = /<loc>([^<]*)<\/loc>/g;

/**
 * Every internal URL the exported site refers to that would not load on
 * GitHub Pages: a root-relative URL outside the base path (served from the
 * owner's root, not this site), or a URL under it that names no exported
 * file. External URLs are not followed. Sitemap entries are checked the same
 * way, which also proves every page the sitemap lists was exported.
 *
 * @param {{ outDir: string, siteUrl: string }} options
 * @returns {string[]} One `file: problem` line per finding, sorted.
 */
export function auditExport({ outDir, siteUrl }) {
  const site = docsSiteFromUrl(siteUrl);
  const origin = new URL(site.url).origin;
  /** @type {Set<string>} */
  const problems = new Set();

  /**
   * @param {string} file
   * @param {string} raw
   */
  const check = (file, raw) => {
    const url = raw.replaceAll("&amp;", "&");
    let path;
    if (url.startsWith(site.url) || `${url}/` === site.url) {
      path = url.slice(origin.length);
    } else if (url.startsWith("/") && !url.startsWith("//")) {
      path = url;
    } else {
      return;
    }
    path = path.split(/[?#]/, 1)[0] ?? "";
    const where = relative(outDir, file).split(sep).join("/");
    if (path !== site.basePath && !path.startsWith(`${site.basePath}/`)) {
      problems.add(
        `${where}: ${url} is outside the site's base path ${site.basePath}`,
      );
      return;
    }
    const target = join(
      outDir,
      decodeURIComponent(path.slice(site.basePath.length)),
    );
    const resolved =
      path.endsWith("/") || path === site.basePath
        ? join(target, "index.html")
        : target;
    if (!existsSync(resolved)) {
      problems.add(`${where}: ${url} names nothing the export contains`);
    }
  };

  for (const entry of readdirSync(outDir, {
    recursive: true,
    encoding: "utf8",
  })) {
    const file = join(outDir, entry);
    if (entry.endsWith(".html")) {
      const html = readFileSync(file, "utf8");
      for (const [, url] of html.matchAll(URL_ATTRIBUTE))
        check(file, url ?? "");
      for (const [, set] of html.matchAll(SRCSET_ATTRIBUTE)) {
        for (const candidate of (set ?? "").split(",")) {
          const url = candidate.trim().split(/\s+/, 1)[0];
          if (url) check(file, url);
        }
      }
    } else if (entry === "sitemap.xml") {
      const xml = readFileSync(file, "utf8");
      for (const [, url] of xml.matchAll(SITEMAP_LOC)) check(file, url ?? "");
    }
  }
  return [...problems].sort();
}

/**
 * The cheapest full copy of node_modules that Turbopack accepts: hard links
 * on Linux, a copy-on-write clone on macOS (APFS). Both need the copy on the
 * same filesystem as the original (link(2) refuses another device, and so
 * does a clone), so anything else, a TMPDIR on another disk included, gets a
 * plain copy: slower, never a failure. A symlinked node_modules is followed
 * to the directory it names.
 *
 * @param {string} from
 * @param {string} to
 */
function borrowNodeModules(from, to) {
  const source = realpathSync(from);
  const sameDevice = statSync(source).dev === statSync(dirname(to)).dev;
  if (sameDevice && process.platform === "linux") {
    execFileSync("cp", ["-al", source, to]);
  } else if (sameDevice && process.platform === "darwin") {
    execFileSync("cp", ["-cR", source, to]);
  } else {
    // Verbatim, so node_modules/.bin's relative links stay inside the copy.
    cpSync(source, to, { recursive: true, verbatimSymlinks: true });
  }
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const siteUrl =
    process.env.PAYPAL_EMULATOR_DOCS_SITE_URL ||
    defaultDocsSiteUrl(String(pkg.repository?.url ?? ""));
  const site = docsSiteFromUrl(siteUrl);
  console.log(`docs-export: building ${site.url}`);

  const work = mkdtempSync(join(tmpdir(), "paypal-emulator-docs-export-"));
  try {
    const files = execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd: root, env: scrubGitEnv(), encoding: "utf8" },
    )
      .split("\0")
      .filter((file) => file && isExportedFile(file));
    for (const file of files) {
      const from = join(root, file);
      // Deleted in the working tree but not yet in the index.
      if (!existsSync(from)) continue;
      mkdirSync(dirname(join(work, file)), { recursive: true });
      copyFileSync(from, join(work, file));
    }

    const layout = join(work, "app", "layout.tsx");
    writeFileSync(layout, withoutForceDynamic(readFileSync(layout, "utf8")));
    const tsconfigPath = join(work, "tsconfig.json");
    const tsconfig = JSON.parse(readFileSync(tsconfigPath, "utf8"));
    tsconfig.include = EXPORT_TSCONFIG_INCLUDE;
    writeFileSync(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`);

    borrowNodeModules(join(root, "node_modules"), join(work, "node_modules"));

    execFileSync(join(work, "node_modules", ".bin", "next"), ["build"], {
      cwd: work,
      stdio: "inherit",
      env: {
        ...process.env,
        PAYPAL_EMULATOR_DOCS_SITE_URL: site.url,
        NEXT_TELEMETRY_DISABLED: "1",
      },
    });

    const outDir = join(root, "out");
    rmSync(outDir, { recursive: true, force: true });
    cpSync(join(work, "out"), outDir, { recursive: true });

    const problems = auditExport({ outDir, siteUrl: site.url });
    if (problems.length > 0) {
      console.error(
        `docs-export: ${problems.length} link(s) in out/ would not load on ${site.url}:`,
      );
      for (const problem of problems) console.error(`  out/${problem}`);
      process.exitCode = 1;
      return;
    }
    console.log(`docs-export: out/ is ready for ${site.url}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
