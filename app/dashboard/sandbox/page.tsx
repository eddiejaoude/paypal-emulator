export default function SandboxPage() {
  const sandboxAccounts = [
    {
      type: 'Business',
      email: 'sb-merchant@business.example.com',
      note: 'Receives payments in your integration',
    },
    {
      type: 'Personal',
      email: 'sb-buyer@personal.example.com',
      note: 'Makes payments in your integration',
    },
  ]

  const testCases = [
    {
      label: 'Successful payment',
      description: 'Card number that completes successfully',
      value: '4111 1111 1111 1111',
      tag: 'VISA',
    },
    {
      label: 'Insufficient funds',
      description: 'Card that triggers a DECLINED response',
      value: '4000 0000 0000 0002',
      tag: 'VISA',
    },
    {
      label: 'Authentication required',
      description: 'Triggers 3D Secure / payer action flow',
      value: '4868 7191 3660 8704',
      tag: 'VISA',
    },
  ]

  return (
    <div className="flex flex-col gap-8 p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Sandbox</h1>
        <p className="mt-1 text-sm text-zinc-500">
          Test accounts and reference values for your sandbox integration.
        </p>
      </div>

      {/* Notice */}
      <div className="flex items-start gap-3 rounded-lg border border-amber-900/50 bg-amber-950/30 px-5 py-4">
        <span className="mt-0.5 h-2 w-2 flex-shrink-0 rounded-full bg-amber-400" />
        <div>
          <p className="text-sm font-medium text-amber-300">Sandbox environment active</p>
          <p className="mt-0.5 text-xs text-amber-500">
            Transactions here are simulated. Switch to Live in your{' '}
            <code className="font-mono">.env</code> when you&apos;re ready to go live.
          </p>
        </div>
      </div>

      {/* Sandbox accounts */}
      <section>
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-600">
          Sandbox Accounts
        </h2>
        <div className="grid gap-4 sm:grid-cols-2">
          {sandboxAccounts.map((account) => (
            <div
              key={account.type}
              className="rounded-lg border border-zinc-800 bg-zinc-900 p-5"
            >
              <div className="flex items-center gap-2">
                <span className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-xs text-zinc-400">
                  {account.type}
                </span>
              </div>
              <p className="mt-3 font-mono text-sm text-zinc-200">{account.email}</p>
              <p className="mt-1 text-xs text-zinc-500">{account.note}</p>
              <p className="mt-4 text-xs text-zinc-600">
                Manage at{' '}
                <a
                  href="https://developer.paypal.com/dashboard/accounts"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-zinc-400 underline underline-offset-2 hover:text-zinc-200"
                >
                  developer.paypal.com/dashboard/accounts
                </a>
              </p>
            </div>
          ))}
        </div>
      </section>

      {/* Test cards */}
      <section>
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-600">
          Test Card Numbers
        </h2>
        <div className="rounded-lg border border-zinc-800 bg-zinc-900">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-zinc-800">
                <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Scenario</th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Card number</th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Network</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {testCases.map((tc) => (
                <tr key={tc.label} className="transition-colors hover:bg-zinc-800/40">
                  <td className="px-5 py-4">
                    <p className="font-medium text-zinc-300">{tc.label}</p>
                    <p className="mt-0.5 text-xs text-zinc-500">{tc.description}</p>
                  </td>
                  <td className="px-5 py-4 font-mono text-sm text-zinc-200">{tc.value}</td>
                  <td className="px-5 py-4">
                    <span className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 font-mono text-xs text-zinc-400">
                      {tc.tag}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="border-t border-zinc-800 px-5 py-3">
            <p className="text-xs text-zinc-600">
              Use any future expiry date and any 3-digit CVV. Full list at{' '}
              <a
                href="https://developer.paypal.com/tools/sandbox/card-testing/"
                target="_blank"
                rel="noopener noreferrer"
                className="text-zinc-500 underline underline-offset-2 hover:text-zinc-300"
              >
                developer.paypal.com/tools/sandbox/card-testing
              </a>
            </p>
          </div>
        </div>
      </section>

      {/* Coming soon */}
      <section>
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-600">
          Coming Soon
        </h2>
        <div className="grid gap-3 sm:grid-cols-3">
          {[
            { title: 'Test payment generator', desc: 'Fire a test order end-to-end with one click' },
            { title: 'Webhook simulator',       desc: 'Trigger any webhook event type to your endpoint' },
            { title: 'Sandbox account manager', desc: 'Create and configure sandbox accounts in-app' },
          ].map((item) => (
            <div
              key={item.title}
              className="rounded-lg border border-dashed border-zinc-800 p-5 opacity-60"
            >
              <p className="text-sm font-medium text-zinc-400">{item.title}</p>
              <p className="mt-1 text-xs text-zinc-600">{item.desc}</p>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}
