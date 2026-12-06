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

function filesUnder(dir: string, extensions: string[]): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? filesUnder(join(dir, entry.name), extensions)
      : extensions.some((ext) => entry.name.endsWith(ext))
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
    const strays = filesUnder(DOCS, [".mdx"]).flatMap((file) =>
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

/**
 * The demo recordings are not generated, so nothing else notices a renamed
 * or dropped file: a player with a missing src, or a file kept in public/
 * that no page plays anymore.
 */
describe("demo media", () => {
  const MEDIA_REF = /["'(](\/videos\/[\w.-]+)["')]/g;
  const refs = filesUnder(join(ROOT, "app"), [".mdx", ".tsx"]).flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(MEDIA_REF)].map((m) => ({
      file: relative(ROOT, file),
      src: m[1]!,
    })),
  );
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  const README_IMAGE = /(?:src|srcset)="(public\/images\/[\w./-]+)"/g;
  const readmeImages = [...readme.matchAll(README_IMAGE)].map((m) => m[1]!);

  it("plays only recordings and posters that exist", () => {
    expect(refs.length).toBeGreaterThan(0);
    expect(
      refs
        .filter((r) => !existsSync(join(ROOT, "public", r.src)))
        .map((r) => `${r.file}: ${r.src}`),
    ).toEqual([]);
  });

  it("keeps no recording or poster in public/videos/ that nothing plays", () => {
    const played = new Set(refs.map((r) => r.src));
    expect(
      readdirSync(join(ROOT, "public/videos")).filter(
        (file) => !played.has(`/videos/${file}`),
      ),
    ).toEqual([]);
  });

  // A narrated video's captions (#1436): two cues on screen at once is two
  // sentences stacked over one voice, so each cue must end before the next
  // starts, and none may be empty or run backwards.
  it("never shows two caption cues at once", () => {
    const seconds = (stamp: string) => {
      const [h, m, s] = stamp.split(":").map(Number);
      return h! * 3600 + m! * 60 + s!;
    };
    const CUE = /^(\d\d:\d\d:\d\d\.\d{3}) --> (\d\d:\d\d:\d\d\.\d{3})$/gm;
    const faults = readdirSync(join(ROOT, "public/videos"))
      .filter((file) => file.endsWith(".vtt"))
      .flatMap((file) => {
        const text = readFileSync(join(ROOT, "public/videos", file), "utf8");
        const cues = [...text.matchAll(CUE)].map((m) => ({
          from: seconds(m[1]!),
          to: seconds(m[2]!),
          at: m[1]!,
        }));
        // Every timing line must be one this reads: a line in another
        // shape (no hours, cue settings) would otherwise be skipped silently.
        expect(cues.length, file).toBe(text.split("-->").length - 1);
        expect(cues.length, file).toBeGreaterThan(0);
        return cues.flatMap((cue, i) => [
          ...(cue.to <= cue.from
            ? [`${file} ${cue.at}: ends before it starts`]
            : []),
          ...(i > 0 && cue.from < cues[i - 1]!.to
            ? [`${file} ${cue.at}: starts before the cue before it ends`]
            : []),
        ]);
      });
    expect(faults).toEqual([]);
  });

  it("shows only README diagrams that exist, and keeps none it does not show", () => {
    expect(readmeImages.filter((src) => !existsSync(join(ROOT, src)))).toEqual(
      [],
    );
    const shown = new Set(readmeImages);
    expect(
      readdirSync(join(ROOT, "public/images"), { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => `public/images/${entry.name}`)
        .filter((src) => !shown.has(src)),
    ).toEqual([]);
  });
});
