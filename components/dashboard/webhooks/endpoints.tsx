"use client";

/**
 * The registered endpoints: the list, the inline create form, and the two-step
 * delete. Both mutations are real PayPal-side changes, which is why creating
 * one is a form rather than a button and deleting one asks first.
 */

import React, { useState } from "react";
import type { WebhookEndpoint } from "@/types";
import {
  createWebhookEndpoint,
  type DeleteWebhookResult,
} from "@/app/actions/webhook";
import { CopyButton } from "@/components/ui/copy-button";
import { Button } from "@/components/ui/button";
import { EmptyPanel } from "@/components/ui/empty-state";
import { useServerAction } from "@/components/ui/use-server-action";
import {
  IconLink,
  IconShield,
  IconTrash,
} from "@/components/dashboard/webhooks/icons";

export function EndpointsSection({
  endpoints,
  activeTunnelWebhookId,
  onDeleteEndpoint,
}: {
  endpoints: WebhookEndpoint[];
  activeTunnelWebhookId: string | null;
  onDeleteEndpoint: (id: string) => Promise<DeleteWebhookResult>;
}) {
  return (
    <section>
      <div className="mb-3 flex items-start justify-between gap-4">
        <div>
          <h2 className="text-xs font-semibold uppercase tracking-widest text-zinc-400">
            Endpoints ({endpoints.length})
          </h2>
          {activeTunnelWebhookId && (
            <p className="mt-1 text-xs text-zinc-400">
              Active tunnel endpoint is protected and cannot be deleted.
            </p>
          )}
        </div>
        <AddEndpointForm />
      </div>
      {endpoints.length === 0 ? (
        <EmptyPanel
          message="No endpoints registered."
          hint="Start the tunnel to auto-register one, or add one via the PayPal Developer Dashboard."
        />
      ) : (
        <div className="space-y-3">
          {endpoints.map((ep) => (
            <EndpointCard
              key={ep.id}
              endpoint={ep}
              isActive={ep.id === activeTunnelWebhookId}
              onDelete={onDeleteEndpoint}
            />
          ))}
        </div>
      )}
    </section>
  );
}

// ─── Add endpoint form ────────────────────────────────────────────────────────

function AddEndpointForm() {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const { run, isPending, error, setError } = useServerAction({
    refresh: "success",
    fallbackError: "Create failed",
  });

  function submit(e: React.FormEvent) {
    e.preventDefault();
    run(() => createWebhookEndpoint(url.trim()), {
      onSuccess: () => {
        setUrl("");
        setOpen(false);
      },
    });
  }

  if (!open) {
    return <Button onClick={() => setOpen(true)}>New endpoint</Button>;
  }

  return (
    <form onSubmit={submit} className="flex items-start gap-2">
      <div className="flex flex-col gap-1">
        <input
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://yourapp.com/api/webhooks/paypal"
          aria-label="New endpoint URL"
          required
          autoFocus
          className="w-72 rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 font-mono text-xs text-zinc-200 placeholder:text-zinc-400 outline-none transition-colors focus:border-zinc-500"
        />
        {error && (
          <p className="max-w-72 break-words text-[11px] text-red-400">
            {error}
          </p>
        )}
        <p className="text-[11px] text-zinc-400">
          Subscribes to Studio&apos;s tracked event catalogue
        </p>
      </div>
      <Button
        type="submit"
        variant="primary"
        disabled={isPending}
        className="font-medium"
      >
        {isPending ? "Creating…" : "Create"}
      </Button>
      <Button
        variant="ghost"
        onClick={() => {
          setOpen(false);
          setError(null);
        }}
        className="border border-zinc-800"
      >
        Cancel
      </Button>
    </form>
  );
}

// ─── Endpoint card with delete ────────────────────────────────────────────────

interface EndpointCardProps {
  endpoint: WebhookEndpoint;
  isActive: boolean;
  onDelete: (id: string) => Promise<DeleteWebhookResult>;
}

function EndpointCard({ endpoint, isActive, onDelete }: EndpointCardProps) {
  const { run, isPending, error } = useServerAction({
    refresh: false,
    fallbackError: "Delete failed",
  });
  const [deleted, setDeleted] = useState(false);
  const [confirming, setConfirming] = useState(false);

  if (deleted) return null;

  function handleDelete() {
    setConfirming(false);
    run(() => onDelete(endpoint.id), { onSuccess: () => setDeleted(true) });
  }

  return (
    <div
      className={`rounded-lg border bg-zinc-900 p-5 transition-opacity ${
        isPending ? "opacity-50" : ""
      } ${isActive ? "border-green-800" : "border-zinc-800"}`}
    >
      {/* Header row */}
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="shrink-0 text-zinc-500">
            <IconLink />
          </span>
          <p className="min-w-0 truncate font-mono text-sm text-zinc-200">
            {endpoint.url}
          </p>
          <CopyButton text={endpoint.url} label="Copy URL" />
        </div>

        {/* Active badge OR delete button */}
        {isActive ? (
          <span className="flex shrink-0 items-center gap-1.5 rounded border border-green-800 bg-green-950/60 px-2 py-0.5 text-xs font-medium text-green-400">
            <IconShield />
            Active tunnel
          </span>
        ) : (
          <Button
            variant="ghost"
            size="none"
            onClick={() => setConfirming(true)}
            disabled={isPending || confirming}
            title="Delete this endpoint from PayPal"
            aria-label={`Delete webhook endpoint ${endpoint.url} from PayPal`}
            // Quiet until hover, then unmistakably destructive: `!` because
            // this hover colour must beat the ghost variant's own.
            className="shrink-0 rounded p-1.5 hover:bg-red-950 hover:text-red-400"
          >
            <IconTrash />
          </Button>
        )}
      </div>

      {/* Delete confirmation — this removes a REAL endpoint from the PayPal
          app, so a stray click must never do it in one step. */}
      {confirming && (
        <div className="mt-3 rounded-md border border-red-900/50 bg-red-950/20 px-4 py-3">
          <p className="text-xs font-medium text-red-300">
            Delete this endpoint from your PayPal app? PayPal will stop
            delivering events to it. This cannot be undone from Studio.
          </p>
          <div className="mt-3 flex items-center gap-2">
            <Button onClick={() => setConfirming(false)}>Cancel</Button>
            <Button
              variant="danger"
              onClick={handleDelete}
              className="font-medium"
            >
              Yes, delete endpoint
            </Button>
          </div>
        </div>
      )}

      {/* Event type chips */}
      <div className="mt-3 flex flex-wrap gap-1.5">
        {endpoint.events.map((evt) => (
          <span
            key={evt}
            className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 font-mono text-xs text-zinc-400"
          >
            {evt}
          </span>
        ))}
      </div>

      {/* Footer */}
      <div className="mt-3 flex items-center justify-between">
        <p className="font-mono text-xs text-zinc-400">{endpoint.id}</p>
        {isActive && (
          <p className="text-xs text-zinc-400">
            Stop the tunnel to remove this endpoint.
          </p>
        )}
      </div>

      {/* Error message */}
      {error && (
        <p className="mt-2 rounded border border-red-800 bg-red-950/50 px-3 py-1.5 text-xs text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}
