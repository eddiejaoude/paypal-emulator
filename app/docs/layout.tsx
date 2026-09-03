import Link from "next/link";
import { DocsNav, DocsNavDisclosure } from "@/components/docs/docs-nav";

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
      {/* Sidebar — desktop only. Below `md` it would leave the article a
          ~150px column and scroll the whole document sideways, so there it is
          replaced by the brand row and nav disclosure inside <main>. */}
      <aside className="sticky top-0 hidden h-screen w-60 flex-shrink-0 flex-col border-r border-zinc-800 md:flex">
        <div className="flex h-14 items-center gap-2 border-b border-zinc-800 px-4">
          <span className="font-semibold text-zinc-100">PayPal Studio</span>
          <span className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[10px] font-medium text-zinc-400">
            Docs
          </span>
        </div>
        <DocsNav />
        <div className="border-t border-zinc-800 px-4 py-3">
          <Link
            href="/dashboard"
            className="text-xs text-zinc-500 transition-colors hover:text-zinc-300"
          >
            ← Back to the dashboard
          </Link>
        </div>
      </aside>

      {/* Content */}
      <main className="min-w-0 flex-1">
        <div className="flex h-14 items-center gap-2 border-b border-zinc-800 px-5 md:hidden">
          <span className="font-semibold text-zinc-100">PayPal Studio</span>
          <span className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[10px] font-medium text-zinc-400">
            Docs
          </span>
          <Link
            href="/dashboard"
            className="ml-auto text-xs text-zinc-500 transition-colors hover:text-zinc-300"
          >
            ← Dashboard
          </Link>
        </div>
        <DocsNavDisclosure />
        <article className="mx-auto max-w-3xl px-5 py-8 md:px-8 md:py-10">
          {children}
        </article>
      </main>
    </div>
  );
}
