import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DOCS_SCREENSHOT_PATH,
  DOCS_SCREENSHOT_SIZE,
} from "@/lib/docs-screenshots";
import { SHOTS } from "@/scripts/docs-screenshots/shots";

/**
 * The docs screenshots (#1428) as a reader meets them: every image a docs
 * page shows exists, has the size the page reserves for it, and comes from
 * the generator, so `npm run docs:screenshots` can rebuild it. A renamed or
 * dropped shot otherwise leaves a broken image on a page, or a stale file in
 * public/ that nothing regenerates.
 */

const ROOT = resolve(__dirname, "../..");
const DOCS = join(ROOT, "app/docs");
const IMAGES = join(ROOT, "public", DOCS_SCREENSHOT_PATH);

function mdxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? mdxFiles(join(dir, entry.name))
      : entry.name.endsWith(".mdx")
        ? [join(dir, entry.name)]
        : [],
  );
}

/** `/docs/guides/run-in-ci` → app/docs/guides/run-in-ci/page.mdx */
function mdxFor(route: string): string {
  return join(ROOT, "app", route, "page.mdx");
}

/** A PNG's width and height, from its IHDR chunk. */
function pngSize(file: string): { width: number; height: number } {
  const bytes = readFileSync(file);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

const MARKDOWN_IMAGE = /!\[[^\]]*\]\(([^)\s]+)\)/g;
const names = new Set(SHOTS.map((s) => s.name));

describe("docs screenshots", () => {
  it("has unique, file-safe names", () => {
    expect(names.size).toBe(SHOTS.length);
    for (const shot of SHOTS) {
      expect(shot.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    }
  });

  it.each(SHOTS.map((s) => [s.name, s] as const))(
    "%s is generated at the reserved size and shown on its docs page",
    (name, shot) => {
      const file = join(IMAGES, `${name}.png`);
      expect(existsSync(file), `${file} is missing`).toBe(true);
      expect(pngSize(file)).toEqual(DOCS_SCREENSHOT_SIZE);
      expect(readFileSync(mdxFor(shot.docs), "utf8")).toContain(
        `(${DOCS_SCREENSHOT_PATH}/${name}.png)`,
      );
    },
  );

  it("shows no image in the docs that the generator does not make", () => {
    const strays = mdxFiles(DOCS).flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(MARKDOWN_IMAGE)]
        .map((m) => m[1]!)
        .filter((src) => {
          const match = new RegExp(
            `^${DOCS_SCREENSHOT_PATH}/([a-z0-9-]+)\\.png$`,
          ).exec(src);
          return !match || !names.has(match[1]!);
        })
        .map((src) => `${relative(ROOT, file)}: ${src}`),
    );
    expect(strays).toEqual([]);
  });

  it("keeps no image in public/ that no shot makes", () => {
    const orphans = readdirSync(IMAGES).filter(
      (file) => !names.has(file.replace(/\.png$/, "")),
    );
    expect(orphans).toEqual([]);
  });
});
