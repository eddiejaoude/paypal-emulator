import type { MetadataRoute } from "next";
import { readdirSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { docsSite } from "@/lib/docs-site.mjs";

// The docs site is static files, so this is written once, at build time.
export const dynamic = "force-static";

/**
 * Every page of the public docs site, for search engines (#1434): the landing
 * page and each app/docs page, read from the tree so a new page is listed
 * without an edit here.
 *
 * The local app has no public address and nothing to crawl, so there the
 * list is empty.
 */
export default function sitemap(): MetadataRoute.Sitemap {
  const docs = docsSite();
  if (!docs) return [];
  const pages = readdirSync(join(process.cwd(), "app", "docs"), {
    recursive: true,
    encoding: "utf8",
  })
    .filter((file) => file === "page.mdx" || file.endsWith(`${sep}page.mdx`))
    .map((file) => {
      const dir = dirname(file);
      return dir === "." ? "docs/" : `docs/${dir.split(sep).join("/")}/`;
    })
    .sort();
  return ["", ...pages].map((path) => ({ url: new URL(path, docs.url).href }));
}
