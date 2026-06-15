'use client'

import { Fragment, useState } from 'react'
import type { ApiLog } from '@/types'

// ─── Icons ───────────────────────────────────────────────────────────────────

function IconChevron({ open }: { open: boolean }) {
  return (
    <svg
      width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden
      className={`transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
    >
      <path d="M6 4l4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function IconCopy() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect x="5" y="5" width="9" height="9" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
      <path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  )
}

function IconExternal() {
  return (
    <svg width="10" height="10" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d="M7 3H3a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M10 2h4v4M14 2L8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const METHOD_COLORS: Record<string, string> = {
  GET:    'text-green-400 border-green-900/50 bg-green-950/40',
  POST:   'text-blue-400 border-blue-900/50 bg-blue-950/40',
  PATCH:  'text-amber-400 border-amber-900/50 bg-amber-950/40',
  DELETE: 'text-red-400 border-red-900/50 bg-red-950/40',
}

function statusColor(code: number): string {
  if (code >= 200 && code < 300) return 'text-green-400'
  if (code >= 400 && code < 500) return 'text-amber-400'
  return 'text-red-400'
}

function fmtTime(iso: string) {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).format(new Date(iso))
}

function buildCurl(log: ApiLog): string {
  const base = 'https://api-m.sandbox.paypal.com'
  const method = log.method === 'GET' ? '' : ` \\\n  -X ${log.method}`
  const body = log.requestBody
    ? ` \\\n  -H 'Content-Type: application/json' \\\n  -d '${JSON.stringify(log.requestBody)}'`
    : ''
  return `curl${method} \\\n  -H 'Authorization: Bearer $TOKEN' \\\n  '${base}${log.endpoint}'${body}`
}

// ─── Expanded row ─────────────────────────────────────────────────────────────

function LogDetail({ log }: { log: ApiLog }) {
  const [copiedCurl, setCopiedCurl] = useState(false)

  function copyCurl() {
    navigator.clipboard.writeText(buildCurl(log))
    setCopiedCurl(true)
    setTimeout(() => setCopiedCurl(false), 1500)
  }

  return (
    <div className="grid grid-cols-2 gap-4 bg-zinc-950 px-5 py-4">
      {/* Left: error explainer or request body */}
      <div>
        {log.error ? (
          <div className="rounded-lg border border-red-900/40 bg-red-950/20 p-4">
            <div className="flex items-start justify-between">
              <div>
                <p className="font-mono text-xs font-semibold text-red-400">{log.error.name}</p>
                <p className="mt-0.5 text-xs text-zinc-500">{log.error.message}</p>
              </div>
              {log.error.docsUrl && (
                <a
                  href={log.error.docsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-300"
                >
                  Docs <IconExternal />
                </a>
              )}
            </div>
            <div className="mt-3 rounded border border-red-900/30 bg-red-950/30 px-3 py-2.5">
              <p className="text-xs font-medium text-zinc-300">What went wrong</p>
              <p className="mt-1 text-xs leading-relaxed text-zinc-400">{log.error.plain}</p>
            </div>
          </div>
        ) : log.requestBody ? (
          <div>
            <p className="mb-2 text-xs text-zinc-600">Request body</p>
            <pre className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900 p-3 font-mono text-xs leading-relaxed text-zinc-300">
              {JSON.stringify(log.requestBody, null, 2)}
            </pre>
          </div>
        ) : (
          <p className="text-xs text-zinc-600">No request body</p>
        )}
      </div>

      {/* Right: response body + cURL */}
      <div className="space-y-3">
        <div>
          <p className="mb-2 text-xs text-zinc-600">Response body</p>
          <pre className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900 p-3 font-mono text-xs leading-relaxed text-zinc-300 max-h-48">
            {JSON.stringify(log.responseBody, null, 2)}
          </pre>
        </div>

        <button
          type="button"
          onClick={copyCurl}
          className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-400 transition-colors hover:text-zinc-200"
        >
          <IconCopy />
          {copiedCurl ? 'Copied!' : 'Copy as cURL'}
        </button>
      </div>
    </div>
  )
}

// ─── Main component ───────────────────────────────────────────────────────────

interface Props {
  logs: ApiLog[]
}

export function LogsClient({ logs }: Props) {
  const [expandedId, setExpandedId] = useState<string | null>(null)

  const errorCount = logs.filter((l) => l.error).length
  const avgLatency = Math.round(logs.reduce((s, l) => s + l.latencyMs, 0) / logs.length)

  function toggle(id: string) {
    setExpandedId((prev) => (prev === id ? null : id))
  }

  return (
    <div className="flex flex-col gap-6 p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">API Logs</h1>
        <p className="mt-1 text-sm text-zinc-500">
          Outbound PayPal API requests with response details and error explainers.
        </p>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-3 gap-4">
        <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
          <p className="text-xs text-zinc-500">Total Requests</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-zinc-50">{logs.length}</p>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
          <p className="text-xs text-zinc-500">Errors</p>
          <p className={`mt-2 font-mono text-2xl font-semibold ${errorCount > 0 ? 'text-red-400' : 'text-zinc-50'}`}>
            {errorCount}
          </p>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
          <p className="text-xs text-zinc-500">Avg Latency</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-zinc-50">{avgLatency}ms</p>
        </div>
      </div>

      {/* Log table */}
      <div className="rounded-lg border border-zinc-800 bg-zinc-900">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-zinc-800">
                <th className="w-8 px-3 py-3.5" />
                <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Method</th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Endpoint</th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Status</th>
                <th className="px-5 py-3.5 text-right font-medium text-zinc-500">Latency</th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Time</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {logs.map((log) => {
                const isOpen = expandedId === log.id
                const isError = !!log.error

                return (
                  <Fragment key={log.id}>
                    <tr
                      className={`cursor-pointer transition-colors ${
                        isError
                          ? isOpen
                            ? 'bg-red-950/30'
                            : 'bg-red-950/10 hover:bg-red-950/20'
                          : isOpen
                            ? 'bg-zinc-800/60'
                            : 'hover:bg-zinc-800/40'
                      }`}
                      onClick={() => toggle(log.id)}
                    >
                      <td className="px-3 py-4">
                        <span className="text-zinc-500">
                          <IconChevron open={isOpen} />
                        </span>
                      </td>
                      <td className="px-5 py-4">
                        <span className={`rounded border px-1.5 py-0.5 font-mono text-xs font-semibold ${METHOD_COLORS[log.method] ?? ''}`}>
                          {log.method}
                        </span>
                      </td>
                      <td className="px-5 py-4">
                        <span className="font-mono text-xs text-zinc-300">{log.endpoint}</span>
                        {isError && (
                          <span className="ml-2 font-mono text-xs text-red-400">{log.error?.name}</span>
                        )}
                      </td>
                      <td className="px-5 py-4">
                        <span className={`font-mono text-xs font-semibold ${statusColor(log.status)}`}>
                          {log.status}
                        </span>
                      </td>
                      <td className="px-5 py-4 text-right font-mono text-xs text-zinc-500">
                        {log.latencyMs}ms
                      </td>
                      <td className="px-5 py-4 text-xs text-zinc-600">
                        {fmtTime(log.timestamp)}
                      </td>
                    </tr>

                    {/* Expanded detail */}
                    {isOpen && (
                      <tr>
                        <td colSpan={6} className="p-0">
                          <LogDetail log={log} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
        <div className="border-t border-zinc-800 px-5 py-3">
          <p className="text-xs text-zinc-600">
            Click any row to inspect request / response · Red rows have PayPal error codes with plain-English explanations.
          </p>
        </div>
      </div>
    </div>
  )
}
