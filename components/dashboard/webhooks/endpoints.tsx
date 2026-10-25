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
  updateWebhookEndpointEvents,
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
import { SectionLabel } from "@/components/ui/section-label";
import { InlineError } from "@/components/ui/inline-error";

export function EndpointsSection({
  endpoints,
  activeTunnelWebhookId,
  onDeleteEndpoint,
  trackedEventTypes,
}: {
  endpoints: WebhookEndpoint[];
  activeTunnelWebhookId: string | null;
  onDeleteEndpoint: (id: string) => Promise<DeleteWebhookResult>;
  /** PayPal Emulator's tracked catalogue — what the event-type editor offers. */
  trackedEventTypes: readonly string[];
}) {
  return (
    <section>
      <div className="mb-3 flex items-start justify-between gap-4">
        <div>
          <SectionLabel>Endpoints ({endpoints.length})</SectionLabel>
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
              trackedEventTypes={trackedEventTypes}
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
    fallbackError:
      "PayPal Emulator could not create that endpoint. Reload the page to see " +
      "whether it was added, then try again.",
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
          Subscribes to PayPal Emulator&apos;s tracked event catalog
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
  trackedEventTypes: readonly string[];
}

function EndpointCard({
  endpoint,
  isActive,
  onDelete,
  trackedEventTypes,
}: EndpointCardProps) {
  const { run, isPending, error } = useServerAction({
    fallbackError:
      "PayPal Emulator could not delete that endpoint. Reload the page to see " +
      "whether it went, then try again.",
  });
  const [deleted, setDeleted] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [editing, setEditing] = useState(false);

  if (deleted) return null;

  function handleDelete() {
    setConfirming(false);
    run(() => onDelete(endpoint.id), { onSuccess: () => setDeleted(true) });
  }

  return (
    <div
      // The card is addressable by the endpoint it shows: the event-type
      // editor's whole claim is that PATCH keeps this id, which a test can
      // only check by finding the same card before and after the edit.
      data-endpoint-id={endpoint.id}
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
            delivering events to it. This cannot be undone from PayPal Emulator.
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

      {/* Event type chips, or the editor that replaces them */}
      {editing ? (
        <EventTypeEditor
          endpoint={endpoint}
          trackedEventTypes={trackedEventTypes}
          onDone={() => setEditing(false)}
        />
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {endpoint.events.map((evt) => (
            <span
              key={evt}
              className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 font-mono text-xs text-zinc-400"
            >
              {evt}
            </span>
          ))}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setEditing(true)}
            aria-label={`Edit events for ${endpoint.url}`}
            className="border border-zinc-800"
          >
            Edit events
          </Button>
        </div>
      )}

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
      {error && <InlineError>{error}</InlineError>}
    </div>
  );
}

// ─── Event type editor ────────────────────────────────────────────────────────

/**
 * Edit which events an endpoint is subscribed to, in place.
 *
 * PATCH keeps the webhook id — which is what every stored delivery and every
 * verify-webhook-signature call refers to — so this is the control that
 * replaces "delete it and register it again", the only way to change a
 * subscription before #49.
 *
 * The list offered is PayPal Emulator's tracked catalogue plus whatever the endpoint
 * already carries: an endpoint registered elsewhere may be subscribed to
 * events PayPal Emulator does not track (or to PayPal's `*`), and an editor that
 * silently dropped them would turn a save into an unannounced unsubscribe.
 */
function EventTypeEditor({
  endpoint,
  trackedEventTypes,
  onDone,
}: {
  endpoint: WebhookEndpoint;
  trackedEventTypes: readonly string[];
  onDone: () => void;
}) {
  const [selected, setSelected] = useState<string[]>(endpoint.events);
  const { run, isPending, error } = useServerAction({
    fallbackError:
      "PayPal Emulator could not update this endpoint's event types. Reload the page " +
      "to see which are subscribed, then try again.",
  });

  const offered = [...new Set([...endpoint.events, ...trackedEventTypes])];

  function toggle(type: string) {
    setSelected((current) =>
      current.includes(type)
        ? current.filter((t) => t !== type)
        : [...current, type],
    );
  }

  return (
    <div className="mt-3 rounded-md border border-zinc-800 bg-zinc-950/60 px-4 py-3">
      <p className="text-xs text-zinc-400">
        PATCH /v1/notifications/webhooks/{endpoint.id}: replaces the
        subscription list at PayPal, keeping this endpoint&apos;s id.
      </p>
      <ul className="mt-2 grid gap-1 sm:grid-cols-2">
        {offered.map((type) => (
          <li key={type}>
            <label className="flex items-center gap-2 font-mono text-xs text-zinc-300">
              <input
                type="checkbox"
                checked={selected.includes(type)}
                onChange={() => toggle(type)}
                className="accent-blue-500"
              />
              {type}
            </label>
          </li>
        ))}
      </ul>
      {error && (
        <p className="mt-2 text-[11px] text-red-400" role="alert">
          {error}
        </p>
      )}
      <div className="mt-3 flex items-center gap-2">
        <Button
          variant="primary"
          disabled={isPending || selected.length === 0}
          onClick={() =>
            run(() => updateWebhookEndpointEvents(endpoint.id, selected), {
              onSuccess: onDone,
            })
          }
          className="font-medium"
        >
          {isPending ? "Saving…" : `Save ${selected.length} events`}
        </Button>
        <Button
          variant="ghost"
          onClick={onDone}
          className="border border-zinc-800"
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}
