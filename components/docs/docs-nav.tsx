"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const SECTIONS: Array<{ title: string; items: Array<[string, string]> }> = [
  {
    title: "Start here",
    items: [
      ["/docs", "Overview"],
      ["/docs/modes", "Modes"],
    ],
  },
  {
    title: "The emulator",
    items: [
      ["/docs/emulator", "Orders & payments"],
      ["/docs/failure-simulation", "Failure simulation"],
      ["/docs/subscriptions", "Subscriptions"],
      ["/docs/disputes", "Disputes"],
    ],
  },
  {
    title: "Webhooks",
    items: [
      ["/docs/webhooks", "Tunnel, forwarding & verification"],
      ["/docs/journeys", "Journeys"],
    ],
  },
  {
    title: "Tooling",
    items: [
      ["/docs/catalog", "Catalog-as-code"],
      ["/docs/api-proxy", "Recording API proxy"],
      ["/docs/mcp", "MCP server"],
    ],
  },
];

export function DocsNav() {
  const pathname = usePathname();

  return (
    <nav aria-label="Documentation" className="flex-1 overflow-y-auto p-4">
      {SECTIONS.map((section) => (
        <div key={section.title} className="mb-5">
          <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-widest text-zinc-500">
            {section.title}
          </p>
          <ul className="space-y-0.5">
            {section.items.map(([href, label]) => (
              <li key={href}>
                <Link
                  href={href}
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
