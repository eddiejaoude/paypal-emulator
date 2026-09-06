import Link from "next/link";

/**
 * Step 1 of the wizard: what Studio is, and the offline door out of it.
 */

export function Step0() {
  return (
    <div className="space-y-6">
      <div>
        {/* The step's title is the page's title: one step is on screen at a
            time, so this is the wizard's <h1> (#134). Same classes, same
            pixels — Tailwind's preflight resets heading sizes. */}
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">
          Welcome to PayPal Studio
        </h1>
        <p className="mt-2 text-sm text-zinc-400">
          A local developer dashboard for managing your PayPal integration —
          orders, subscriptions, webhooks, and sandbox tooling, all in one
          place.
        </p>
      </div>

      <div className="space-y-3">
        {[
          {
            icon: "⬡",
            label: "Orders",
            desc: "View and manage one-off payment orders",
          },
          {
            icon: "◎",
            label: "Subscriptions",
            desc: "Manage billing plans and subscribers",
          },
          {
            icon: "⬤",
            label: "Webhooks",
            desc: "Monitor event delivery and endpoints",
          },
          {
            icon: "⬡",
            label: "Sandbox tools",
            desc: "Test cards, accounts, and simulators",
          },
        ].map((item) => (
          <div
            key={item.label}
            className="flex items-center gap-4 rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-3"
          >
            <span className="text-lg text-zinc-500">{item.icon}</span>
            <div>
              <p className="text-sm font-medium text-zinc-200">{item.label}</p>
              <p className="text-xs text-zinc-400">{item.desc}</p>
            </div>
          </div>
        ))}
      </div>

      <div className="flex items-center justify-between gap-4 rounded-lg border border-violet-900/40 bg-violet-950/20 px-4 py-3.5">
        <div>
          <p className="text-sm font-medium text-violet-200">
            No PayPal account? Start offline.
          </p>
          <p className="mt-0.5 text-xs text-violet-300/70">
            The dashboard runs fully offline against a built-in PayPal emulator
            with sample data — build first, add credentials later.
          </p>
        </div>
        <Link
          href="/dashboard"
          className="flex-shrink-0 rounded-md border border-violet-800/60 bg-violet-950/40 px-4 py-2 text-sm font-medium text-violet-200 transition-colors hover:bg-violet-900/40"
        >
          Continue offline →
        </Link>
      </div>

      <p className="text-xs text-zinc-400">
        Setting up credentials takes about 2 minutes and needs a PayPal
        Developer account.
      </p>
    </div>
  );
}
