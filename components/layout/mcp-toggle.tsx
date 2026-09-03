"use client";

import { useRef, useState, useTransition } from "react";
import { toggleMcp } from "@/app/actions/mcp";
import { useOutsideClick } from "@/lib/use-outside-click";
import { CopyButton } from "@/components/ui/copy-button";
import { IconX } from "@/components/ui/icons";

/**
 * Toolbar control for the MCP endpoint (/api/mcp).
 *
 * Because the endpoint is a route handler in this same Next.js process, there's
 * no server to launch — the button just flips a persisted flag the route
 * checks. When enabled, the popover surfaces the connect command an agent
 * (Claude Code / Cursor) needs. Off by default; see app/docs/mcp.
 */

const MCP_PATH = "/api/mcp";

function IconPlug() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M5 2v3M11 2v3M4 5h8v2a4 4 0 0 1-8 0V5ZM8 11v3"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function McpToggle({ initialEnabled }: { initialEnabled: boolean }) {
  // Seeded from the server render (the layout reads the persisted flag), so
  // there's no mount fetch, no pop-in, and no wait behind in-flight actions.
  const [enabled, setEnabled] = useState(initialEnabled);
  const [open, setOpen] = useState(false);
  const [isPending, startTransition] = useTransition();
  const ref = useRef<HTMLDivElement>(null);

  useOutsideClick(ref, () => setOpen(false));

  // The absolute endpoint + connect command, built from the live origin so the
  // copied command carries the real host:port (127.0.0.1:2999 in dev).
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const endpoint = `${origin}${MCP_PATH}`;
  const connectCmd = `claude mcp add --transport http studio ${endpoint}`;

  function flip(next: boolean) {
    startTransition(async () => {
      setEnabled(await toggleMcp(next));
      setOpen(next);
    });
  }

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => (enabled ? setOpen((o) => !o) : flip(true))}
        // A toggle names the thing it toggles, not its state: the label used
        // to BE the state ("MCP on" / "MCP off"), so a screen-reader user
        // heard the name change and never heard a state at all.
        aria-label="MCP endpoint"
        aria-pressed={enabled}
        disabled={isPending}
        title={
          enabled
            ? "MCP endpoint is enabled — click for the connect command"
            : "Expose Studio's tools to an AI agent over MCP"
        }
        className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-all disabled:cursor-wait disabled:opacity-70 ${
          enabled
            ? "border-green-800 bg-green-950/40 text-green-400 hover:bg-green-900/30"
            : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:border-zinc-700 hover:text-zinc-300"
        }`}
      >
        {enabled ? (
          <span className="relative flex h-1.5 w-1.5">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-green-400 opacity-75" />
            <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-green-400" />
          </span>
        ) : (
          <span className="text-zinc-500">
            <IconPlug />
          </span>
        )}
        {enabled ? "MCP on" : "MCP off"}
      </button>

      {enabled && open && (
        <div className="absolute right-0 top-full z-50 mt-2 w-80 rounded-lg border border-zinc-700 bg-zinc-900 p-4 shadow-xl">
          <div className="flex items-start justify-between">
            <p className="text-xs font-semibold text-green-400">
              MCP endpoint enabled
            </p>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Close MCP details"
              className="text-zinc-500 hover:text-zinc-400"
            >
              <IconX />
            </button>
          </div>

          <div className="mt-3 space-y-2.5">
            <div>
              <p className="text-xs text-zinc-400">Endpoint (HTTP transport)</p>
              <p className="mt-0.5 font-mono text-xs text-zinc-300 break-all">
                {endpoint}
              </p>
            </div>
            <div>
              <div className="flex items-center justify-between">
                <p className="text-xs text-zinc-400">Connect your agent</p>
                <CopyButton text={connectCmd} label="Copy" />
              </div>
              <code className="mt-1 block overflow-x-auto whitespace-nowrap rounded border border-zinc-800 bg-zinc-950 px-2 py-1.5 font-mono text-[11px] text-zinc-300">
                {connectCmd}
              </code>
            </div>
          </div>

          <div className="mt-3 rounded border border-zinc-800 bg-zinc-950 px-3 py-2">
            <p className="text-xs text-zinc-400">
              Local only. The agent drives the same tools as this dashboard — in
              whatever mode Studio is in. Live-mode writes stay blocked.
            </p>
          </div>

          <button
            type="button"
            onClick={() => flip(false)}
            disabled={isPending}
            className="mt-3 w-full rounded border border-red-900/50 bg-red-950/30 px-3 py-1.5 text-xs text-red-400 transition-colors hover:bg-red-950/50 disabled:cursor-wait disabled:opacity-50"
          >
            Disable MCP endpoint
          </button>
        </div>
      )}
    </div>
  );
}
