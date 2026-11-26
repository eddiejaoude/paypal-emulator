import type { NextConfig } from "next";

// Sign-in leaves this origin by top-level navigation (Better Auth's client
// sets window.location to the provider's authorization URL), which no CSP
// directive here governs. Every fetch the page makes is to its own
// /api/auth, so `connect-src 'self'` holds on both PayPal targets.
const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${
    process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""
  }`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

const nextConfig: NextConfig = {
  distDir: process.env.NEXT_DIST_DIR || ".next",
  devIndicators: false,
  // `next dev` otherwise writes an AGENTS.md here whenever an AI coding agent
  // runs it (#1030). The example is a reference application, so it ships no
  // agent instructions of its own. See Next's docs/01-app/03-api-reference/
  // 05-config/01-next-config-js/agentRules.md for the installed version.
  agentRules: false,
  turbopack: {
    root: process.cwd(),
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "Content-Security-Policy", value: contentSecurityPolicy },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
