import type { NextConfig } from "next";
import createMDX from "@next/mdx";

const nextConfig: NextConfig = {
  // cloudflared uses __dirname to locate its binary at runtime.
  // If bundled by Next.js, __dirname becomes "/ROOT/" (a fake bundle path)
  // and the spawn call fails with ENOENT. Marking it external forces Next.js
  // to require() it from node_modules at runtime, so __dirname resolves correctly.
  serverExternalPackages: ["cloudflared"],
  // The docs section (/docs) is written in MDX.
  pageExtensions: ["ts", "tsx", "md", "mdx"],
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
