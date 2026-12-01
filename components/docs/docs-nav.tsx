"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { IconChevron } from "@/components/ui/icons";
import { SectionLabel } from "@/components/ui/section-label";

/**
 * Four groups, by what the reader came to do (#1259): get it running, follow
 * a task, look something up, or read how it works underneath. Every docs page
 * is in exactly one group, and e2e/docs.spec.ts holds the nav to that.
 */
const SECTIONS: Array<{ title: string; items: Array<[string, string]> }> = [
  {
    title: "Get started",
    items: [
      ["/docs", "Quick start"],
      ["/docs/modes", "Modes"],
      ["/docs/features", "Every feature"],
      ["/docs/keyboard", "Keyboard shortcuts"],
    ],
  },
  {
    title: "Guides",
    items: [
      ["/docs/guides/point-your-app", "Point your app at it"],
      ["/docs/guides/test-your-webhook-handler", "Test your webhook handler"],
      ["/docs/guides/use-in-your-tests", "Use the emulator in your tests"],
      ["/docs/guides/run-in-ci", "Run in CI"],
      ["/docs/guides/troubleshooting", "Troubleshooting"],
      ["/docs/guides/vs-code", "VS Code recipe"],
      ["/docs/mobile", "Phones, simulators and CI"],
      ["/docs/examples/nextjs-checkout", "Next.js checkout"],
      ["/docs/examples/nextjs-subscriptions", "Next.js subscriptions"],
      ["/docs/examples/paypal-v6-sample", "PayPal's v6 web SDK sample"],
      ["/docs/examples/nextjs-login", "Next.js login"],
      ["/docs/examples/supabase-login", "Supabase login (Sandbox)"],
    ],
  },
  {
    title: "Reference",
    items: [
      ["/docs/configuration", "Configuration"],
      ["/docs/emulator", "Emulator API coverage"],
      ["/docs/failure-simulation", "Failure simulation"],
      ["/docs/subscriptions", "Subscriptions"],
      ["/docs/disputes", "Disputes"],
      ["/docs/invoicing", "Invoicing"],
      ["/docs/payouts", "Payouts"],
      ["/docs/log-in-with-paypal", "Log in with PayPal"],
      ["/docs/vault", "Vault & card flows"],
      ["/docs/webhooks", "Tunnel, forwarding & verification"],
      ["/docs/scenarios", "Scripted scenarios"],
      ["/docs/command-palette", "Command palette"],
      ["/docs/api-explorer", "API Explorer"],
      ["/docs/workflows", "Workflows"],
      ["/docs/catalog", "Catalog-as-code"],
      ["/docs/cassettes", "Cassettes: record & replay"],
      ["/docs/journeys", "Recorded journeys"],
      ["/docs/mcp", "MCP server"],
      ["/docs/control-api", "Control API"],
    ],
  },
  {
    title: "Internals",
    items: [
      ["/docs/compatibility", "Compatibility evidence"],
      ["/docs/api-proxy", "Recording API proxy"],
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
          {/* Named for the group, so a screen reader announces "Guides,
              list, 7 items" rather than an anonymous list: the label above
              is a paragraph, not a heading, and no id can tie the two
              together because the nav renders twice (sidebar and
              disclosure). */}
          <ul aria-label={section.title} className="space-y-0.5">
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
