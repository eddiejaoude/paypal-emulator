import type { Metadata } from "next";
import Link from "next/link";

import "@/app/globals.css";

export const metadata: Metadata = {
  title: "Juniper Notes: Log in with PayPal example",
  description:
    "An independent Next.js app demonstrating Log in with PayPal against PayPal Emulator, using Better Auth.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en">
      <body>
        <header className="app-header">
          <div className="app-header-inner">
            <Link className="wordmark" href="/">
              Juniper Notes
            </Link>
            <span className="demo-badge">Example</span>
          </div>
        </header>
        {children}
        <footer className="app-footer">
          <p>
            A Log in with PayPal example for PayPal Emulator, built on Better
            Auth.
          </p>
        </footer>
      </body>
    </html>
  );
}
