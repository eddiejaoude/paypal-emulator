import { SandboxLimits } from "@/components/landing/sandbox-limits";
import { StepHeading } from "@/app/setup/steps/step-heading";

/**
 * Step 1 of the wizard: what PayPal Emulator is, what PayPal's own webhook simulator
 * cannot do that it does (#1026), and why the offline door beside
 * Continue is a real first choice. The door itself is the wizard's own "Start
 * offline instead" control, on every step until a sandbox is connected: it has
 * to RECORD the choice (the dashboard bounces an unchosen data source straight
 * back here), which a plain link cannot do.
 */

export function Step0({
  headingRef,
}: {
  headingRef: React.Ref<HTMLHeadingElement>;
}) {
  return (
    <div className="space-y-6">
      <div>
        {/* The step's title is the page's title: one step is on screen at a
            time, so this is the wizard's <h1> (#134), and where focus lands
            when the developer comes back to this step (#844). */}
        <StepHeading ref={headingRef}>Welcome to PayPal Emulator</StepHeading>
        <p className="mt-2 text-sm text-zinc-400">
          A local developer dashboard for managing your PayPal integration:
          orders, subscriptions, webhooks, and sandbox tooling, all in one
          place.
        </p>
        <SandboxLimits
          className="mt-2 text-xs leading-relaxed text-zinc-400"
          linkClassName="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
        />
      </div>

      <div className="space-y-3">
        {[
          {
            icon: "⬡",
            label: "Payments",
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
            {/* Decoration: read aloud, it is a shape name before every row. */}
            <span aria-hidden="true" className="text-lg text-zinc-500">
              {item.icon}
            </span>
            <div>
              <p className="text-sm font-medium text-zinc-200">{item.label}</p>
              <p className="text-xs text-zinc-400">{item.desc}</p>
            </div>
          </div>
        ))}
      </div>

      <div className="rounded-lg border border-violet-900/40 bg-violet-950/20 px-4 py-3.5">
        <p className="text-sm font-medium text-violet-200">
          No PayPal account? Start offline.
        </p>
        <p className="mt-0.5 text-xs text-violet-300/70">
          The dashboard runs fully offline against a built-in PayPal emulator
          with sample data. Build first, add a sandbox app later.
        </p>
      </div>

      <p className="text-xs text-zinc-400">
        Adding a sandbox app takes about 2 minutes and needs a PayPal Developer
        account.
      </p>
    </div>
  );
}
