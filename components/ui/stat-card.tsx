import Link from "next/link";

interface StatCardProps {
  label: string;
  value: string;
  sub?: string;
  icon?: React.ReactNode;
  href?: string;
  /**
   * What this figure counts and what it covers, shown on hover and to
   * screen readers. A headline number with no definition is how "all time"
   * ended up over a rolling sync window (#4), so every metric card on the
   * Overview passes one — see lib/dashboard-metrics.
   */
  definition?: string;
}

export function StatCard({
  label,
  value,
  sub,
  icon,
  href,
  definition,
}: StatCardProps) {
  const inner = (
    <>
      <div className="flex items-center justify-between">
        <p className="text-sm text-zinc-400">{label}</p>
        {icon && <span className="text-zinc-500">{icon}</span>}
      </div>
      <p className="mt-3 font-mono text-2xl font-semibold tracking-tight text-zinc-50">
        {value}
      </p>
      {sub && <p className="mt-1 text-xs text-zinc-400">{sub}</p>}
      {/* The definition is the card's accessible description: `title` alone
          is announced inconsistently and never reaches a touch device. */}
      {definition && <span className="sr-only">{definition}</span>}
    </>
  );

  if (href) {
    return (
      <Link
        href={href}
        title={definition}
        className="block rounded-lg border border-zinc-800 bg-zinc-900 p-5 transition-colors hover:border-zinc-700 hover:bg-zinc-800/60"
      >
        {inner}
      </Link>
    );
  }

  return (
    <div
      title={definition}
      className="rounded-lg border border-zinc-800 bg-zinc-900 p-5"
    >
      {inner}
    </div>
  );
}
