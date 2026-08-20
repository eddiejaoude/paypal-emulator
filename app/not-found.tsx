import Link from "next/link";

export default function NotFound() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-zinc-950 p-8 text-center">
      <p className="font-mono text-sm text-zinc-500">404</p>
      <h2 className="mt-2 text-lg font-semibold text-zinc-50">
        This page doesn&apos;t exist
      </h2>
      <Link
        href="/dashboard"
        className="mt-4 rounded-md border border-zinc-700 bg-zinc-800 px-4 py-2 text-sm text-zinc-200 transition-colors hover:bg-zinc-700"
      >
        Back to the dashboard
      </Link>
    </div>
  );
}
