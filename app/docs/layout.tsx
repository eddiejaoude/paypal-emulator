import Link from "next/link";
import { DocsNav, DocsNavDisclosure } from "@/components/docs/docs-nav";
import { IconPayPalEmulatorMark } from "@/components/ui/icons";

/**
 * Documentation shell — its own minimal chrome, separate from the
 * dashboard. Pages are MDX (page.mdx files under app/docs) styled through
 * the global mdx-components.tsx mapping.
 */
export default function DocsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-screen bg-zinc-950">
      <a
        href="#main"
        className="sr-only rounded-md focus:not-sr-only focus:fixed focus:left-4 focus:top-3 focus:z-50 focus:border focus:border-zinc-600 focus:bg-zinc-900 focus:px-3 focus:py-2 focus:text-xs focus:font-medium focus:text-zinc-100"
      >
        Skip to main content
      </a>
      {/* Sidebar — desktop only. Below `md` it would leave the article a
          ~150px column and scroll the whole document sideways, so there it is
          replaced by the brand row and nav disclosure inside <main>. */}
      <aside className="sticky top-0 hidden h-screen w-60 flex-shrink-0 flex-col border-r border-zinc-800 md:flex">
        <DocsBrand className="px-4" />
        <DocsNav />
        <div className="border-t border-zinc-800 px-4 py-3">
          <Link
            href="/dashboard"
            className="text-xs text-zinc-400 transition-colors hover:text-zinc-300"
          >
            <span aria-hidden="true">←</span> Back to the dashboard
          </Link>
        </div>
      </aside>

      {/* Content */}
      <main
        id="main"
        tabIndex={-1}
        className="min-w-0 flex-1 focus-visible:outline-none"
      >
        <DocsBrand className="px-5 md:hidden">
          <Link
            href="/dashboard"
            className="ml-auto text-xs text-zinc-400 transition-colors hover:text-zinc-300"
          >
            <span aria-hidden="true">←</span> Dashboard
          </Link>
        </DocsBrand>
        <DocsNavDisclosure />
        <article className="mx-auto max-w-3xl px-5 py-8 md:px-8 md:py-10">
          {children}
        </article>
      </main>
    </div>
  );
}

/**
 * The docs brand row: sidebar header from `md` up, and the row above the
 * article below `md`, where the sidebar is gone. One definition, two call
 * sites that differ only in padding and what they hang on the right.
 */
function DocsBrand({
  className = "",
  children,
}: {
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <div
      className={`flex h-14 items-center gap-2 border-b border-zinc-800 ${className}`}
    >
      <span className="flex h-6 w-6 items-center justify-center rounded border border-zinc-700 bg-zinc-900 text-zinc-300">
        <IconPayPalEmulatorMark />
      </span>
      <span className="font-semibold text-zinc-100">PayPal Emulator</span>
      <span className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[10px] font-medium text-zinc-400">
        Docs
      </span>
      {children}
    </div>
  );
}
