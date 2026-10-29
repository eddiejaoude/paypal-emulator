import type { Metadata } from "next";
import Link from "next/link";

import "@/app/globals.css";

export const metadata: Metadata = {
  title: "Acme Pro subscriptions example",
  description:
    "An independent Next.js app demonstrating a PayPal subscription against a local PayPal Emulator.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en">
      <body>
        <header className="site-header">
          <div className="site-header-inner">
            <Link className="wordmark" href="/">
              Acme Pro
            </Link>
            <nav aria-label="Main">
              <ul className="site-nav">
                <li>
                  <Link href="/">Plans</Link>
                </li>
                <li>
                  <Link href="/account">Account</Link>
                </li>
              </ul>
            </nav>
          </div>
        </header>
        {children}
        <footer className="site-footer">
          Example app. Every call goes through PayPal Emulator on this machine,
          and no real money moves.
        </footer>
      </body>
    </html>
  );
}
