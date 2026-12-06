import type { MetadataRoute } from "next";
import { docsSite } from "@/lib/docs-site.mjs";

// The docs site is static files, so this is written once, at build time.
export const dynamic = "force-static";

/**
 * The public docs site welcomes crawlers and names its sitemap (#1434); the
 * local app asks them to stay out. Crawlers read robots.txt only at a domain
 * root, which is why the site has a domain of its own rather than a path on
 * github.io (#1439).
 */
export default function robots(): MetadataRoute.Robots {
  const docs = docsSite();
  if (!docs) return { rules: { userAgent: "*", disallow: "/" } };
  return {
    rules: { userAgent: "*", allow: "/" },
    sitemap: new URL("sitemap.xml", docs.url).href,
  };
}
