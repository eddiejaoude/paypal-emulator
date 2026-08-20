"use client";

/**
 * Root error boundary — catches errors thrown outside the dashboard segment
 * (including the dashboard layout's own data reads).
 */
export default function RootError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-950 p-8">
      <div className="w-full max-w-lg rounded-lg border border-red-900/50 bg-zinc-900 p-6">
        <h2 className="text-base font-semibold text-red-400">
          Studio hit an unexpected error
        </h2>
        <pre className="mt-3 overflow-x-auto rounded border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-400">
          {error.message}
        </pre>
        <div className="mt-4 flex items-center gap-3">
          <button
            type="button"
            onClick={() => reset()}
            className="rounded-md border border-zinc-700 bg-zinc-800 px-4 py-2 text-sm text-zinc-200 transition-colors hover:bg-zinc-700"
          >
            Try again
          </button>
          <p className="text-xs text-zinc-500">
            Still failing? Stop Studio, delete{" "}
            <code className="font-mono">.studio/</code>, and restart.
          </p>
        </div>
      </div>
    </div>
  );
}
