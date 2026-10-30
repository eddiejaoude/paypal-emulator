"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { IconChevron } from "@/components/ui/icons";
import { SectionLabel } from "@/components/ui/section-label";

const SECTIONS: Array<{ title: string; items: Array<[string, string]> }> = [
  {
    title: "Start here",
    items: [
      ["/docs", "Quick start"],
      ["/docs/features", "Every feature"],
      ["/docs/modes", "Modes"],
      ["/docs/keyboard", "Keyboard shortcuts"],
    ],
  },
  {
    title: "The emulator",
    items: [
      ["/docs/emulator", "Emulator API coverage"],
      ["/docs/compatibility", "Compatibility evidence"],
      ["/docs/failure-simulation", "Failure simulation"],
      ["/docs/subscriptions", "Subscriptions"],
      ["/docs/disputes", "Disputes"],
      ["/docs/invoicing", "Invoicing"],
      ["/docs/payouts", "Payouts"],
      ["/docs/log-in-with-paypal", "Log in with PayPal"],
      ["/docs/vault", "Vault & card flows"],
    ],
  },
  {
    title: "Webhooks",
    items: [
      ["/docs/webhooks", "Tunnel, forwarding & verification"],
      ["/docs/scenarios", "Scripted scenarios"],
    ],
  },
  {
    title: "Tooling",
    items: [
      ["/docs/command-palette", "Command palette"],
      ["/docs/api-explorer", "API Explorer"],
      ["/docs/workflows", "Workflows"],
      ["/docs/catalog", "Catalog-as-code"],
      ["/docs/api-proxy", "Recording API proxy"],
      ["/docs/journeys", "Recorded journeys"],
      ["/docs/cassettes", "Cassettes: record & replay"],
      ["/docs/mcp", "MCP server"],
    ],
  },
  {
    title: "Examples",
    items: [
      ["/docs/examples/nextjs-checkout", "Next.js checkout"],
      ["/docs/examples/paypal-v6-sample", "PayPal's v6 web SDK sample"],
      ["/docs/examples/nextjs-login", "Next.js login"],
      ["/docs/examples/supabase-login", "Supabase login (Sandbox)"],
    ],
  },
];

export function DocsNav() {
  const pathname = usePathname();

  return (
    <nav aria-label="Documentation" className="flex-1 overflow-y-auto p-4">
      {SECTIONS.map((section) => (
        <div key={section.title} className="mb-5">
          <SectionLabel as="p" className="mb-1.5 text-[11px]">
            {section.title}
          </SectionLabel>
          <ul className="space-y-0.5">
            {section.items.map(([href, label]) => (
              <li key={href}>
                <Link
                  href={href}
                  aria-current={pathname === href ? "page" : undefined}
                  className={`block rounded px-2 py-1.5 text-sm transition-colors ${
                    pathname === href
                      ? "bg-zinc-800 text-zinc-100"
                      : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                  }`}
                >
                  {label}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}

/**
 * Mobile stand-in for the sidebar. Below `md` the 240px nav is hidden and the
 * same links live in a disclosure above the article, so the article gets the
 * whole viewport width instead of the ~150px column that made the document
 * scroll sideways.
 *
 * A native `<details>`/`<summary>` carries the keyboard contract for free —
 * the summary is focusable and Enter/Space toggle it — with no focus trap or
 * outside-click handling to get wrong.
 */
export function DocsNavDisclosure() {
  const pathname = usePathname();

  // The docs layout survives route changes, so an open panel would otherwise
  // hang over the page the reader just navigated to. Keying on the path
  // remounts the disclosure closed once the new route settles.
  return <Disclosure key={pathname} />;
}

function Disclosure() {
  const [open, setOpen] = useState(false);

  return (
    <details
      data-testid="docs-nav-disclosure"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className="border-b border-zinc-800 md:hidden"
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-5 py-3 text-sm font-medium text-zinc-300 transition-colors hover:text-zinc-100 [&::-webkit-details-marker]:hidden">
        <IconChevron open={open} className="text-zinc-500" />
        Documentation menu
      </summary>
      <DocsNav />
    </details>
  );
}
