import type { NextConfig } from "next";
import createMDX from "@next/mdx";

/**
 * PayPal Emulator renders internet-supplied strings — webhook bodies, and the headers
 * a delivery arrived with — on an unauthenticated loopback origin. A CSP is
 * the backstop that keeps a stored payload from ever executing, and costs
 * nothing to carry.
 *
 *   script-src   'unsafe-inline' is required: Next inlines the RSC flight
 *                payload as <script> tags. 'unsafe-eval' is required only by
 *                Turbopack's dev HMR runtime, so it is gated on the dev build
 *                and never shipped by `next build`.
 *   style-src    'unsafe-inline' is required: Tailwind's runtime style
 *                element and React's inline `style` props.
 *   img-src      data: and blob: cover inline SVG data URIs and the payload
 *                drawer's client-side fixture downloads.
 *   connect-src  'self' is sufficient — the SSE stream, server actions and
 *                the emulator are all same-origin, and dev HMR's websocket
 *                counts as 'self' too.
 *   frame-ancestors 'none' — nothing legitimately embeds a local dev tool.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${
    process.env.NODE_ENV !== "production" ? " 'unsafe-eval'" : ""
  }`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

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
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          {
            key: "Content-Security-Policy",
            value: CONTENT_SECURITY_POLICY,
          },
          // Webhook bodies and fixture downloads are served as text/JSON;
          // never let a browser sniff one into something executable.
          { key: "X-Content-Type-Options", value: "nosniff" },
          // PayPal Emulator's URLs carry event and order ids. Nothing off-origin needs
          // to know which one the developer was looking at.
          { key: "Referrer-Policy", value: "no-referrer" },
        ],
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
