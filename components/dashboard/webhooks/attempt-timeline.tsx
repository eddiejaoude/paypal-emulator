"use client";

/**
 * Every delivery attempt PayPal Emulator made for one event, oldest first as stored:
 * status, latency, target, error, and what sent it (a delivery and the
 * PayPal transmission id it carried, or PayPal Emulator's Retry forward), so a
 * PayPal redelivery is told apart from the original and from a retry.
 * Presentational — the drawer fetches the event that owns them.
 *
 * The newest attempt is therefore the LAST row, and everything that points
 * at it agrees: the optimistic in-flight row sits at the end, where the
 * recorded attempt replaces it, and the drawer's retry confirmation says
 * "bottom" (payload-drawer.tsx, #602).
 *
 * The drawer body scrolls and the payload follows the timeline, so with a
 * few attempts the last row sits below the fold. A retry's rows are
 * therefore brought into view: the in-flight row when it mounts, then the
 * recorded attempt that takes its place. Nearest edge, no smooth scroll, so
 * nothing moves that is already visible and there is no motion to reduce.
 *
 * Rows mount with a short arrival transition (the `starting:` styles below):
 * keys are derived from attempt content, so a re-fetch that returns the same
 * attempts mounts nothing and animates nothing — only an attempt that is
 * genuinely new (a retry's row landing at the end) travels in. Under
 * prefers-reduced-motion there is no transition to play and the row is
 * simply there.
 *
 * Each attempt that got an HTTP answer carries what the handler said
 * (#1220): a "Response" disclosure under the row, collapsed, holding the
 * recorded headers and the first 4 KB of the body. PayPal shows a developer
 * none of this, which is why a failing delivery usually ends in the app's
 * own logs. A transport error has no answer: its row reads "No response"
 * rather than an HTTP status nobody sent (#1181), and keeps its error line.
 */

import { useEffect, useId, useRef, useState } from "react";
import type { WebhookDeliveryAttempt } from "@/types";
import {
  HANDLER_RESPONSE_BODY_MAX_BYTES,
  NON_TEXT_BODY_PLACEHOLDER,
  type ForwardAttemptResponse,
} from "@/lib/webhook-policy";
import { TRUNCATED_SUFFIX } from "@/lib/redact";
import { fmtTimeWithSeconds, httpStatusClass } from "@/lib/format";
import { deliveryAttemptKey, withKeys } from "@/lib/list-keys";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { JsonBlock } from "@/components/ui/json-view";

/** A JSON body pretty-printed, anything else exactly as it arrived. */
function pretty(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/**
 * Every multi-byte character the cut can stop short of is under 4 bytes,
 * so a body this close to the cap is one the cap cut, and anything shorter
 * stopped arriving before it ended.
 */
const CAP_SLACK_BYTES = 4;

const PANEL_BLOCK =
  "max-h-64 overflow-auto rounded-lg border border-zinc-800 bg-zinc-900 p-3 text-xs whitespace-pre-wrap break-words";

/**
 * The handler's answer to one attempt: a disclosure button, and the
 * recorded headers, body and copy control it shows. Focus stays on the
 * button when it toggles, because the panel opens below it in DOM order.
 * Connect's "Fire at my handler" shows it under its result too (#1248).
 */
export function AttemptResponse({
  response,
}: {
  response: ForwardAttemptResponse;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const body =
    response.truncated && response.body.endsWith(TRUNCATED_SUFFIX)
      ? response.body.slice(0, -TRUNCATED_SUFFIX.length)
      : response.body;
  const placeholder = body === NON_TEXT_BODY_PLACEHOLDER;
  const shownBytes = placeholder ? 0 : new TextEncoder().encode(body).length;
  const reachedCap =
    shownBytes > HANDLER_RESPONSE_BODY_MAX_BYTES - CAP_SLACK_BYTES;
  const headerLines = Object.entries(response.headers)
    .map(([name, value]) => `${name}: ${value}`)
    .join("\n");

  return (
    <div className="mt-1.5">
      <Button
        size="sm"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((was) => !was)}
        className="min-h-6"
      >
        Response ({response.contentType ?? "no content type"}, {shownBytes}{" "}
        bytes shown)
      </Button>
      <div
        id={panelId}
        hidden={!open}
        className="mt-2 space-y-2"
        data-testid="attempt-response"
      >
        {/* Both blocks scroll inside the drawer rather than widening it,
            so each is a focusable, named region (JsonBlock). */}
        <JsonBlock
          text={headerLines || "(none of the recorded headers were sent)"}
          label="Response headers"
          className={PANEL_BLOCK}
        />
        {placeholder ? (
          <p className="text-xs text-zinc-400">{NON_TEXT_BODY_PLACEHOLDER}</p>
        ) : body === "" ? (
          <p className="text-xs text-zinc-400">The response had no body.</p>
        ) : (
          <>
            <JsonBlock
              text={pretty(body)}
              label="Response body"
              className={PANEL_BLOCK}
            />
            {response.truncated && (
              <p className="text-xs text-zinc-400">
                {reachedCap
                  ? `Showing the first ${HANDLER_RESPONSE_BODY_MAX_BYTES / 1024} KB of the response.`
                  : "The rest of the response did not arrive. Showing the part that did."}
              </p>
            )}
            <CopyButton
              text={body}
              label="Copy"
              ariaLabel="Copy response body"
            />
          </>
        )}
      </div>
    </div>
  );
}

// ─── Delivery attempt timeline ────────────────────────────────────────────────

export function AttemptTimeline({
  attempts,
  pending = false,
}: {
  attempts: WebhookDeliveryAttempt[];
  /**
   * A retry is in flight and its attempt is not recorded yet. Shown as an
   * optimistic last row, in the place the recorded attempt will take, so the
   * list already says what the button is doing; the real attempt replaces
   * it when the drawer re-fetches.
   */
  pending?: boolean;
}) {
  const rows = withKeys(attempts, deliveryAttemptKey);
  const lastKey = rows.at(-1)?.key;
  /** The newest row on screen: the in-flight one, else the last recorded. */
  const newest = useRef<HTMLDivElement>(null);
  /**
   * Set while a retry's attempt is awaited, holding the key of the last
   * recorded row when it went in flight: a different last key means the
   * retry's row has landed.
   */
  const awaited = useRef<{ lastKey: string | undefined } | null>(null);

  useEffect(() => {
    if (pending) {
      awaited.current ??= { lastKey };
    } else if (!awaited.current || awaited.current.lastKey === lastKey) {
      return;
    } else {
      awaited.current = null;
    }
    newest.current?.scrollIntoView({ block: "nearest" });
  }, [pending, lastKey]);

  return (
    <div className="space-y-3">
      {rows.map(({ key, row: a }, i) => (
        <div
          key={key}
          ref={i === rows.length - 1 && !pending ? newest : undefined}
          className="flex items-start gap-3 transition-[opacity,transform] duration-700 ease-out starting:translate-y-1 starting:opacity-0 motion-reduce:transition-none"
        >
          {/* Dot + line */}
          <div className="flex flex-col items-center">
            <div
              className={`h-2 w-2 rounded-full mt-0.5 ${
                a.httpStatus !== null &&
                a.httpStatus >= 200 &&
                a.httpStatus < 300
                  ? "bg-green-400"
                  : "bg-red-400"
              }`}
            />
            {(i < attempts.length - 1 || pending) && (
              <div className="w-px flex-1 bg-zinc-800 mt-1 min-h-[20px]" />
            )}
          </div>

          {/* Content */}
          <div className="flex-1 min-w-0 pb-2">
            <div className="flex items-center justify-between">
              {a.httpStatus === null ? (
                <span className="font-mono text-xs font-semibold text-red-400">
                  No response
                </span>
              ) : (
                <span
                  className={`font-mono text-xs font-semibold ${httpStatusClass(a.httpStatus)}`}
                >
                  HTTP {a.httpStatus}
                </span>
              )}
              <span className="font-mono text-xs text-zinc-400">
                {a.latencyMs}ms
              </span>
            </div>
            <p className="mt-0.5 font-mono text-xs text-zinc-400 truncate">
              {a.url}
            </p>
            {a.trigger && (
              <p
                className="mt-0.5 text-xs text-zinc-400 truncate"
                data-testid="attempt-source"
              >
                {a.trigger === "retry"
                  ? "Retry forward from PayPal Emulator"
                  : "Delivery"}
                {a.transmissionId && (
                  <>
                    , transmission{" "}
                    <span className="font-mono">{a.transmissionId}</span>
                  </>
                )}
              </p>
            )}
            {a.error && (
              <p className="mt-1 text-xs text-red-400 truncate">{a.error}</p>
            )}
            {a.response ? (
              <AttemptResponse response={a.response} />
            ) : (
              a.httpStatus !== null && (
                <p className="mt-0.5 text-xs text-zinc-400">
                  Response body not recorded for this attempt.
                </p>
              )
            )}
            <p className="mt-0.5 text-xs text-zinc-400">
              {fmtTimeWithSeconds(a.timestamp)}
            </p>
          </div>
        </div>
      ))}
      {pending && (
        <div
          ref={newest}
          className="flex items-start gap-3"
          data-testid="attempt-in-flight"
          aria-live="polite"
        >
          <div className="flex flex-col items-center">
            <div className="h-2 w-2 rounded-full mt-0.5 bg-amber-400 animate-pulse motion-reduce:animate-none" />
          </div>
          <div className="flex-1 min-w-0 pb-2">
            <div className="flex items-center justify-between">
              <span className="font-mono text-xs font-semibold text-amber-400">
                Attempt in flight
              </span>
              <span className="font-mono text-xs text-zinc-400">…</span>
            </div>
            <p className="mt-0.5 text-xs text-zinc-400">
              PayPal Emulator is forwarding the delivery now; the attempt lands
              here when your endpoint answers.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
