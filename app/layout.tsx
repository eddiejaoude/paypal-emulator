import type { Metadata } from "next";
import { docsSite } from "@/lib/docs-site.mjs";
// Self-hosted via the geist npm package (defines --font-geist-sans/-mono) —
// next/font/google downloads fonts at build time, which breaks offline builds.
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import "./globals.css";

/**
 * Every page renders per request, because every page needs a nonce (#870).
 * proxy.ts mints one per request and Next stamps it on the scripts it writes
 * while rendering; a page prerendered at build time has scripts with no
 * nonce, which the policy refuses, so the page would never hydrate. Before
 * this the landing page, /_not-found and the 24 /docs pages were the only
 * static ones; the measurement is on #870.
 */
export const dynamic = "force-dynamic";

export function generateMetadata(): Metadata {
  const docs = docsSite();
  return {
    title: "PayPal Emulator",
    description: "Local developer dashboard for PayPal integrations, in beta.",
    // The public docs site's absolute URLs start here (#1434), and every page
    // names its own address as canonical: Next resolves "./" against the
    // page's path. The local app has no public address to give.
    metadataBase: docs ? new URL(docs.url) : null,
    ...(docs && { alternates: { canonical: "./" } }),
    // icon.tsx generates the >_ favicon — suppress the static favicon.ico.
    // Spelled with the base path: Next leaves this URL as written, and on the
    // docs site (#1434) a bare /icon is the owner's root, not this site.
    icons: { icon: `${docs?.basePath ?? ""}/icon` },
  };
}

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang="en"
      className={`${GeistSans.variable} ${GeistMono.variable} h-full`}
    >
      <body className="h-full bg-zinc-950 text-zinc-50 antialiased">
        {children}
      </body>
    </html>
  );
}
