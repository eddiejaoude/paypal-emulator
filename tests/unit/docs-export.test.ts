/**
 * The docs export's own rules (#1434): which files the copy keeps, the one
 * edit it makes to the root layout, the default address, and the audit that
 * stands between `out/` and a site full of 404s.
 *
 * The audit is the part that matters most: it is the only thing that notices
 * a root-relative URL, which loads fine under `npm run dev` and from the
 * owner's root on a GitHub Pages project site. Each case builds a throwaway
 * `out/` that isolates one way a link can fail to load.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  auditExport,
  defaultDocsSiteUrl,
  isExportedFile,
  withoutForceDynamic,
} from "../../scripts/docs-export.mjs";

const SITE = "https://eddiejaoude.github.io/paypal-emulator/";

const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** An export directory: files by path relative to `out/`. */
function out(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "paypal-emulator-docs-export-"));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

/** A page whose body is `body`. */
const page = (body: string) =>
  `<!DOCTYPE html><html><body>${body}</body></html>`;

/** The pages and assets the cases below link to. */
const SITE_FILES = {
  "index.html": page(""),
  "docs/index.html": page(""),
  "docs/modes/index.html": page(""),
  icon: "png",
  "_next/static/chunks/app.js": "",
};

describe("auditExport", () => {
  it("passes a site whose every link and asset is under the base path and exported", () => {
    const outDir = out({
      ...SITE_FILES,
      "docs/webhooks/index.html": page(
        [
          '<link rel="icon" href="/paypal-emulator/icon"/>',
          '<script src="/paypal-emulator/_next/static/chunks/app.js"></script>',
          '<a href="/paypal-emulator/">Home</a>',
          '<a href="/paypal-emulator">Home, no slash</a>',
          '<a href="/paypal-emulator/docs/modes/#offline">Modes</a>',
          '<a href="/paypal-emulator/docs/?from=nav&amp;x=1">Docs</a>',
          '<a href="#top">Top</a>',
          '<a href="https://developer.paypal.com/docs/">PayPal</a>',
          '<a href="//cdn.example.com/x.js">Elsewhere</a>',
          '<a href="mailto:someone@example.com">Mail</a>',
        ].join(""),
      ),
      "sitemap.xml": `<urlset><url><loc>${SITE}</loc></url><url><loc>${SITE}docs/modes/</loc></url></urlset>`,
    });

    expect(auditExport({ outDir, siteUrl: SITE })).toEqual([]);
  });

  it("reports a root-relative URL that skips the base path, once per page and URL", () => {
    const outDir = out({
      ...SITE_FILES,
      "docs/index.html": page(
        '<link rel="icon" href="/icon"/><link rel="icon" href="/icon"/>',
      ),
      "docs/modes/index.html": page('<img src="/images/x.png" alt="x">'),
    });

    expect(auditExport({ outDir, siteUrl: SITE })).toEqual([
      "docs/index.html: /icon is outside the site's base path /paypal-emulator",
      "docs/modes/index.html: /images/x.png is outside the site's base path /paypal-emulator",
    ]);
  });

  it("does not take a path that only starts like the base path for one", () => {
    const outDir = out({
      ...SITE_FILES,
      "index.html": page('<a href="/paypal-emulator-old/docs/">Old</a>'),
    });

    expect(auditExport({ outDir, siteUrl: SITE })).toEqual([
      "index.html: /paypal-emulator-old/docs/ is outside the site's base path /paypal-emulator",
    ]);
  });

  it("reports a link under the base path to a page the export does not hold", () => {
    const outDir = out({
      ...SITE_FILES,
      "docs/index.html": page(
        '<a href="/paypal-emulator/dashboard/settings/?tab=webhooks">Settings</a>',
      ),
    });

    expect(auditExport({ outDir, siteUrl: SITE })).toEqual([
      "docs/index.html: /paypal-emulator/dashboard/settings/?tab=webhooks names nothing the export contains",
    ]);
  });

  it("reads every candidate of a srcset, and the poster of a video", () => {
    const outDir = out({
      ...SITE_FILES,
      "images/a.png": "",
      "index.html": page(
        [
          '<img srcSet="/paypal-emulator/images/a.png 1x, /paypal-emulator/images/b.png 2x" alt="">',
          '<video poster="/videos/p.jpg"></video>',
        ].join(""),
      ),
    });

    expect(auditExport({ outDir, siteUrl: SITE })).toEqual([
      "index.html: /paypal-emulator/images/b.png names nothing the export contains",
      "index.html: /videos/p.jpg is outside the site's base path /paypal-emulator",
    ]);
  });

  it("checks the sitemap's absolute URLs, so a listed page that was not exported fails", () => {
    const outDir = out({
      ...SITE_FILES,
      "sitemap.xml": `<urlset><url><loc>${SITE}docs/gone/</loc></url><url><loc>https://elsewhere.example/</loc></url></urlset>`,
    });

    expect(auditExport({ outDir, siteUrl: SITE })).toEqual([
      `sitemap.xml: ${SITE}docs/gone/ names nothing the export contains`,
    ]);
  });

  it("treats every root-relative URL as the site's own at a domain root", () => {
    const outDir = out({
      "index.html": page(
        '<a href="/docs/">Docs</a><a href="/setup/">Setup</a>',
      ),
      "docs/index.html": page(""),
    });

    expect(
      auditExport({ outDir, siteUrl: "https://docs.example.com/" }),
    ).toEqual(["index.html: /setup/ names nothing the export contains"]);
  });
});

describe("isExportedFile", () => {
  it.each([
    ["app/docs/modes/page.mdx", true],
    ["app/docs/layout.tsx", true],
    ["app/page.tsx", true],
    ["app/layout.tsx", true],
    ["app/sitemap.ts", true],
    ["lib/docs-site.mjs", true],
    ["components/docs/docs-nav.tsx", true],
    ["next.config.ts", true],
    ["app/dashboard/page.tsx", false],
    ["app/error.tsx", false],
    ["app/global-error.tsx", false],
    ["app/api/mock/[...path]/route.ts", false],
    ["app/actions/sync.ts", false],
    ["app/docs-old/page.mdx", false],
    ["proxy.ts", false],
    ["instrumentation.ts", false],
    ["lib/proxy.ts", true],
  ])("%s → %s", (file, kept) => {
    expect(isExportedFile(file)).toBe(kept);
  });
});

describe("withoutForceDynamic", () => {
  const LINE = 'export const dynamic = "force-dynamic";';

  it("removes the line and nothing else", () => {
    expect(withoutForceDynamic(`import "./a";\n\n${LINE}\n\nexport x;\n`)).toBe(
      'import "./a";\n\n\nexport x;\n',
    );
  });

  it.each([
    ["missing", 'export const dynamic = "auto";\n', 0],
    ["there twice", `${LINE}\n${LINE}\n`, 2],
  ])("refuses a layout where the line is %s", (_case, source, found) => {
    expect(() => withoutForceDynamic(source)).toThrow(`found ${found}`);
  });
});

describe("defaultDocsSiteUrl", () => {
  it.each([
    [
      "package.json's git+https form",
      "git+https://github.com/eddiejaoude/paypal-emulator.git",
      "https://eddiejaoude.github.io/paypal-emulator/",
    ],
    [
      "a URL without .git",
      "https://github.com/eddiejaoude/paypal-emulator",
      "https://eddiejaoude.github.io/paypal-emulator/",
    ],
    [
      "an SSH remote",
      "git@github.com:eddiejaoude/paypal-emulator.git",
      "https://eddiejaoude.github.io/paypal-emulator/",
    ],
    [
      "an owner in capitals, whose Pages host is lower case",
      "https://github.com/EddieJaoude/paypal-emulator.git",
      "https://eddiejaoude.github.io/paypal-emulator/",
    ],
    [
      "the owner's own site repository, served at the root",
      "https://github.com/EddieJaoude/eddiejaoude.github.io.git",
      "https://eddiejaoude.github.io/",
    ],
  ])("derives the address from %s", (_case, repositoryUrl, expected) => {
    expect(defaultDocsSiteUrl(repositoryUrl)).toBe(expected);
  });

  it.each([
    [
      "a repository on another host",
      "https://gitlab.com/someone/paypal-emulator.git",
    ],
    ["no repository at all", ""],
  ])("refuses %s, naming the variable to set", (_case, repositoryUrl) => {
    expect(() => defaultDocsSiteUrl(repositoryUrl)).toThrow(
      "PAYPAL_EMULATOR_DOCS_SITE_URL",
    );
  });
});
