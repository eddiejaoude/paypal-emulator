interface StatCardProps {
  label: string
  value: string
  sub?: string
  icon?: React.ReactNode
}

export function StatCard({ label, value, sub, icon }: StatCardProps) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-5">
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
    </div>
  )
}
