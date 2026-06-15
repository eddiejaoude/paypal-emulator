'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'

interface Props {
  eventCount: number
}

type State = 'idle' | 'confirming' | 'loading' | 'done'

export function ResetButton({ eventCount }: Props) {
  const router = useRouter()
  const [state, setState] = useState<State>('idle')

  async function handleConfirm() {
    setState('loading')
    try {
      await fetch('/api/studio/reset', { method: 'DELETE' })
      setState('done')
      // Refresh server component data (event count etc.)
      router.refresh()
      // Reset back to idle after a moment so button is usable again
      setTimeout(() => setState('idle'), 3000)
    } catch {
      setState('idle')
    }
  }

  if (state === 'done') {
    return (
      <div className="flex items-center gap-2 rounded-md border border-green-900/40 bg-green-950/20 px-4 py-3">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
          <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.5" className="stroke-green-500" />
          <path d="M5 8l2 2 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="stroke-green-500" />
        </svg>
        <p className="text-xs text-green-400">All data cleared.</p>
      </div>
    )
  }

  if (state === 'confirming') {
    return (
      <div className="rounded-md border border-red-900/50 bg-red-950/20 px-4 py-3.5">
        <p className="text-xs font-medium text-red-300">
          This will permanently delete{' '}
          <span className="font-semibold">
            {eventCount === 0 ? 'all data' : `${eventCount} webhook event${eventCount !== 1 ? 's' : ''}`}
          </span>
          . It cannot be undone.
        </p>
        <div className="mt-3 flex items-center gap-2">
          <button
            type="button"
            onClick={() => setState('idle')}
            className="rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 transition-colors hover:bg-zinc-700"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            className="rounded border border-red-800 bg-red-950 px-3 py-1.5 text-xs font-medium text-red-300 transition-colors hover:bg-red-900 hover:text-red-200"
          >
            Yes, delete everything
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="flex items-center justify-between">
      <div>
        <p className="text-xs font-medium text-zinc-300">Reset all data</p>
        <p className="mt-0.5 text-xs text-zinc-600">
          {eventCount === 0
            ? 'No data stored yet.'
            : `${eventCount} webhook event${eventCount !== 1 ? 's' : ''} stored locally.`}
        </p>
      </div>
      <button
        type="button"
        onClick={() => setState('confirming')}
        disabled={state === 'loading'}
        className="flex-shrink-0 rounded border border-red-900/50 bg-transparent px-3 py-1.5 text-xs text-red-500 transition-colors hover:border-red-800 hover:bg-red-950/30 hover:text-red-400 disabled:opacity-50"
      >
        {state === 'loading' ? 'Deleting…' : 'Reset all data'}
      </button>
    </div>
  )
}
