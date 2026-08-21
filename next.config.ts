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
};

const withMDX = createMDX({});

export default withMDX(nextConfig);
