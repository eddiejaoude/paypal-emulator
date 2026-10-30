"use client";

import { useRef, useState, useTransition } from "react";
import { cn } from "@/lib/cn";
import { toggleMcp } from "@/app/actions/mcp";
import { useOutsideClick } from "@/lib/use-outside-click";
import { CopyButton } from "@/components/ui/copy-button";
import { IconX } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { MCP_PATH, MCP_PIN_HINT, mcpConnectCommand } from "@/lib/mode-copy";

/**
 * Toolbar control for the MCP endpoint (/api/mcp).
 *
 * Because the endpoint is a route handler in this same Next.js process, there's
 * no server to launch — the button just flips a persisted flag the route
 * checks. When enabled, the popover surfaces the connect command an agent
 * (Claude Code / Cursor) needs. Off by default; see app/docs/mcp.
 *
 * `pinned` is PAYPAL_EMULATOR_MCP=1 (lib/mcp/enabled.ts): the endpoint is on
 * whatever is stored, so the popover states the pin where the disable button
 * would be rather than offering a click the server would not honor.
 */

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

export function McpToggle({
  initialEnabled,
  pinned,
}: {
  initialEnabled: boolean;
  pinned: boolean;
}) {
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
  const connectCmd = mcpConnectCommand(endpoint);

  function flip(next: boolean) {
    startTransition(async () => {
      setEnabled(await toggleMcp(next));
      setOpen(next);
    });
  }

  return (
    <div className="relative" ref={ref}>
      <Button
        variant={enabled ? "ok" : "default"}
        pill
        onClick={() => (enabled ? setOpen((o) => !o) : flip(true))}
        // Named by its visible text ("MCP on" / "MCP off"), so a speech-input
        // user can say what they see (WCAG 2.5.3, Label in Name): a fixed
        // "MCP endpoint" name over that text was a word they could not say.
        // aria-pressed carries the state, so a screen-reader user hears one
        // as well as the changed name.
        aria-pressed={enabled}
        disabled={isPending}
        title={
          enabled
            ? "MCP endpoint is enabled: click for the connect command"
            : "Expose PayPal Emulator's tools to an AI agent over MCP"
        }
        className={cn(
          "toolbar-chip font-medium disabled:opacity-70",
          isPending &&
            "border-blue-500 bg-blue-950/60 text-blue-200 shadow-[0_0_0_3px_rgb(59_130_246_/_0.2),0_0_16px_rgb(59_130_246_/_0.24)]",
        )}
      >
        {isPending ? (
          <>
            <span className="h-3 w-3 animate-spin rounded-full border-2 border-blue-300/40 border-t-blue-200 motion-reduce:animate-none" />
            Updating MCP…
          </>
        ) : enabled ? (
          <>
            <span className="relative flex h-1.5 w-1.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-green-400 opacity-75" />
              <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-green-400" />
            </span>
            MCP on
          </>
        ) : (
          <>
            <span className="text-zinc-500">
              <IconPlug />
            </span>
            MCP off
          </>
        )}
      </Button>

      {enabled && open && (
        <div className="overlay-enter absolute right-0 top-full z-50 mt-2 w-80 rounded-lg border border-zinc-700 bg-zinc-900 p-4 shadow-xl">
          <div className="flex items-start justify-between">
            <p className="text-xs font-semibold text-green-400">
              MCP endpoint enabled
            </p>
            <Button
              variant="ghost"
              size="none"
              onClick={() => setOpen(false)}
              aria-label="Close MCP details"
            >
              <IconX />
            </Button>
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
              Local only. The agent drives the same tools as this dashboard, in
              whatever mode PayPal Emulator is in.
            </p>
          </div>

          {pinned ? (
            <p className="mt-3 text-xs text-zinc-300">{MCP_PIN_HINT}</p>
          ) : (
            <Button
              variant="danger"
              onClick={() => flip(false)}
              disabled={isPending}
              className="mt-3 w-full bg-red-950/30 hover:bg-red-950/50"
            >
              Disable MCP endpoint
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
