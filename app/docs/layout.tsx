import Link from "next/link";
import { DocsNav } from "@/components/docs/docs-nav";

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
      {/* Sidebar */}
      <aside className="sticky top-0 flex h-screen w-60 flex-shrink-0 flex-col border-r border-zinc-800">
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
        <article className="mx-auto max-w-3xl px-8 py-10">{children}</article>
      </main>
    </div>
  );
}
