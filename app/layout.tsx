import type { Metadata } from "next";
// Self-hosted via the geist npm package (defines --font-geist-sans/-mono) —
// next/font/google downloads fonts at build time, which breaks offline builds.
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import "./globals.css";

export const metadata: Metadata = {
  title: "PayPal Emulator",
  description: "Local developer dashboard for PayPal integrations",
  // icon.tsx generates the >_ favicon — suppress the static favicon.ico
  icons: { icon: "/icon" },
};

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
