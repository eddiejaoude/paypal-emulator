import Link from "next/link";
import { docsSite } from "@/lib/docs-site.mjs";

/**
 * Rendered below the root layout, which supplies no landmark or heading, so
 * this page brings its own <main> and its only <h1> (#845).
 */
export default function NotFound() {
  // The public docs site has no dashboard to go back to (#1434).
  const back = docsSite()
    ? { href: "/docs", label: "Back to the docs" }
    : { href: "/dashboard", label: "Back to the dashboard" };
  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-zinc-950 p-8 text-center">
      {/* zinc-400, not zinc-500: zinc-500 on zinc-950 is about 4.1:1 at
          14px, below AA, which axe rates serious. */}
      <p className="font-mono text-sm text-zinc-400">404</p>
      <h1 className="mt-2 text-lg font-semibold text-zinc-50">
        This page doesn&apos;t exist
      </h1>
      <Link
        href={back.href}
        className="mt-4 rounded-md border border-zinc-700 bg-zinc-800 px-4 py-2 text-sm text-zinc-200 transition-colors hover:bg-zinc-700"
      >
        {back.label}
      </Link>
    </main>
  );
}
