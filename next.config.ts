import type { NextConfig } from "next";
import createMDX from "@next/mdx";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { docsSiteForBuild } from "./lib/docs-site.mjs";

// Set only by scripts/docs-export.mjs, which builds the public docs site from
// a copy of the tree holding just the landing page and /docs (#1434). Set
// beside proxy.ts, which is to say for the app itself, it throws.
const docs = docsSiteForBuild(existsSync(join(process.cwd(), "proxy.ts")));

// Security headers and the Content Security Policy are set per request in
// proxy.ts, because the policy carries a per-request nonce (#870).
const nextConfig: NextConfig = {
  // The dev-only route indicator sits bottom-LEFT by default, on top of the
  // sidebar footer — where PayPal Emulator's Settings link lives, so in `next dev` the
  // indicator swallowed clicks meant for it (#104). Bottom-right is empty
  // page area on every PayPal Emulator route.
  devIndicators: { position: "bottom-right" },
  // Client chunks ship without source maps by default, so browser V8 coverage
  // can't be remapped to .tsx. Under COVERAGE=1 emit them so
  // e2e/support/coverage-fixture.ts can attribute client coverage; off
  // otherwise (maps are dead weight in a normal build). See #73 §1.2/§1.6.
  productionBrowserSourceMaps: process.env.COVERAGE === "1",
  // cloudflared uses __dirname to locate its binary at runtime.
  // If bundled by Next.js, __dirname becomes "/ROOT/" (a fake bundle path)
  // and the spawn call fails with ENOENT. Marking it external forces Next.js
  // to require() it from node_modules at runtime, so __dirname resolves correctly.
  serverExternalPackages: ["cloudflared"],
  // The docs section (/docs) is written in MDX.
  pageExtensions: ["ts", "tsx", "md", "mdx"],
  ...(docs
    ? {
        // Static files for GitHub Pages, served under the site's path. Every
        // page is written as <route>/index.html, because Pages answers
        // /docs/modes with a redirect to /docs/modes/ whenever a directory of
        // that name exists, and only then looks for an index.html in it. A
        // static export cannot redirect, and the renamed dashboard route
        // below is not on the docs site anyway.
        output: "export",
        basePath: docs.basePath,
        trailingSlash: true,
      }
    : {
        async redirects() {
          return [
            {
              // The page was renamed Orders → Payments; keep old links working.
              source: "/dashboard/orders/:path*",
              destination: "/dashboard/payments/:path*",
              permanent: true,
            },
          ];
        },
      }),
};

const withMDX = createMDX({
  options: {
    // GFM adds pipe-table support, which core MDX lacks. The plugin is
    // named as a string (not imported) because Turbopack requires
    // serializable loader options.
    remarkPlugins: ["remark-gfm"],
  },
});

export default withMDX(nextConfig);
