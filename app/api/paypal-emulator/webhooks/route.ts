/**
 * GET /api/paypal-emulator/webhooks[?type=&resource=&since=&limit=&offset=]
 *
 * The stored webhook deliveries as JSON, newest first, each with its forward
 * attempts and the status the developer's handler answered (#1263): what a
 * test suite or an agent reads to ask "was webhook X delivered to my
 * handler, and what did it answer?" without a browser. The store read is
 * `findEvents`, the same one a saved workflow's webhook assertion polls.
 *
 * Payload-free on purpose: no `rawBody`, no `headers`. One delivery's body
 * is the emulator's `GET /api/mock/v1/notifications/webhooks-events/{id}`.
 *
 * Bounded and paged on the server: `limit` (1 to 200, default 50) rows from
 * `offset`, with `total` for every match. Read-only, so the Host gate alone
 * (`forbiddenTunnel`); see the control route convention in
 * app/api/paypal-emulator/reset/route.ts.
 */

import { NextResponse } from "next/server";
import { isPayPalId } from "@/lib/action-input";
import { jsonError } from "@/lib/api-error";
import { forbiddenTunnel } from "@/lib/request-origin";
import { findEvents, type EventFilter } from "@/lib/webhook-store";

export const runtime = "nodejs";

const SURFACE = "webhook deliveries list";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

/**
 * An event name: dot-separated upper-case segments, as PayPal writes them.
 * Hyphens are part of the vocabulary (PAYMENT.PAYOUTS-ITEM.SUCCEEDED,
 * VAULT.PAYMENT-TOKEN.CREATED). Not checked against the tracked list: a
 * stored delivery can carry any name PayPal sent.
 */
const EVENT_NAME = /^[A-Z0-9_-]+(\.[A-Z0-9_-]+)+$/;
const MAX_EVENT_NAME = 100;

/** An ISO 8601 instant with a zone: `Z` or an offset. */
const INSTANT =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,9})?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

const DIGITS = /^\d+$/;

const PARAMETERS = ["type", "resource", "since", "limit", "offset"];

/** `since` as the UTC ISO instant the store compares, or null. */
function parseSince(value: string): string | null {
  const match = INSTANT.exec(value);
  if (!match) return null;
  // The pattern bounds each field; the day still has to exist in its month
  // (2026-02-30 is not a date, and Date.parse would roll it into March).
  const [year, month, day] = [match[1], match[2], match[3]].map(Number) as [
    number,
    number,
    number,
  ];
  if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

type QueryParse =
  | { ok: true; filter: EventFilter & { offset: number } }
  | { ok: false; message: string };

function parseQuery(params: URLSearchParams): QueryParse {
  const refuse = (message: string): QueryParse => ({ ok: false, message });
  for (const name of new Set(params.keys())) {
    if (!PARAMETERS.includes(name)) {
      return refuse(
        `Unknown parameter "${name}": the list takes type, resource, since, limit and offset.`,
      );
    }
    if (params.getAll(name).length > 1) {
      return refuse(`Give ${name} once.`);
    }
  }
  const filter: EventFilter & { offset: number } = {
    limit: DEFAULT_LIMIT,
    offset: 0,
  };

  const type = params.get("type");
  if (type !== null) {
    if (type.length > MAX_EVENT_NAME || !EVENT_NAME.test(type)) {
      return refuse(
        `type must be an event name in capitals, such as PAYMENT.CAPTURE.COMPLETED, at most ${MAX_EVENT_NAME} characters.`,
      );
    }
    filter.type = type;
  }

  const resource = params.get("resource");
  if (resource !== null) {
    if (!isPayPalId(resource)) {
      return refuse(
        "resource must be a PayPal id: letters, digits, hyphens and underscores, such as an order id.",
      );
    }
    filter.resource = resource;
  }

  const since = params.get("since");
  if (since !== null) {
    const instant = parseSince(since);
    if (instant === null) {
      return refuse(
        "since must be an ISO 8601 date and time with a time zone, such as 2026-10-29T10:00:00Z or 2026-10-29T11:00:00+01:00.",
      );
    }
    filter.since = instant;
  }

  const limit = params.get("limit");
  if (limit !== null) {
    const value = DIGITS.test(limit) ? Number(limit) : NaN;
    if (!(value >= 1 && value <= MAX_LIMIT)) {
      return refuse(
        `limit must be a whole number from 1 to ${MAX_LIMIT}. Leave it out for ${DEFAULT_LIMIT}.`,
      );
    }
    filter.limit = value;
  }

  const offset = params.get("offset");
  if (offset !== null) {
    const value = DIGITS.test(offset) ? Number(offset) : NaN;
    if (!Number.isSafeInteger(value)) {
      return refuse(
        "offset must be a whole number of rows to skip, 0 or more. Leave it out for the first page.",
      );
    }
    filter.offset = value;
  }
  return { ok: true, filter };
}

export async function GET(req: Request): Promise<Response> {
  const forbidden = forbiddenTunnel(req, SURFACE);
  if (forbidden) return forbidden;

  const parsed = parseQuery(new URL(req.url).searchParams);
  if (!parsed.ok) {
    return jsonError(400, "PAYPAL_EMULATOR_BAD_REQUEST", parsed.message);
  }
  const { filter } = parsed;

  try {
    const { events, total } = await findEvents(filter);
    return NextResponse.json({
      events,
      total,
      limit: filter.limit,
      offset: filter.offset,
    });
  } catch (err) {
    // A store that cannot be read is not an empty list: answering
    // `events: []` would tell a test its webhook never arrived (#182).
    console.error("[paypal-emulator] The webhook deliveries list failed.", err);
    return jsonError(
      500,
      "PAYPAL_EMULATOR_STORE_UNAVAILABLE",
      `The webhook deliveries could not be read: ${
        err instanceof Error ? err.message : String(err)
      }. Check that the data directory is readable, then try again.`,
    );
  }
}
