import Link from 'next/link'

interface StatCardProps {
  label: string
  value: string
  sub?: string
  icon?: React.ReactNode
  href?: string
}

export function StatCard({ label, value, sub, icon, href }: StatCardProps) {
  const inner = (
    <>
      <div className="flex items-center justify-between">
        <p className="text-sm text-zinc-400">{label}</p>
        {icon && <span className="text-zinc-600">{icon}</span>}
      </div>
      <p className="mt-3 font-mono text-2xl font-semibold tracking-tight text-zinc-50">
        {value}
      </p>
      {sub && (
        <p className="mt-1 text-xs text-zinc-500">{sub}</p>
      )}
    </>
  )

  if (href) {
    return (
      <Link
        href={href}
        className="block rounded-lg border border-zinc-800 bg-zinc-900 p-5 transition-colors hover:border-zinc-700 hover:bg-zinc-800/60"
      >
        {inner}
      </Link>
    )
  }

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-5">
      {inner}
    </div>
  )
}
