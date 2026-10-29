/**
 * What a mock webhook fire may ask for: the delivery modes lib/forward.ts
 * implements and the resource kinds a fire can name.
 *
 * A leaf with no runtime `@/` import (the one import below is a type and is
 * erased), so the MCP tool registry can advertise these lists without
 * loading a database or a Next server (the lazy-import rule in
 * eslint.config.mjs), and the Server Action, the control route and the tool
 * read one definition.
 */

import type { DeliveryMode } from "@/lib/forward";

/**
 * Every delivery mode, as an exhaustive map rather than a list: `Record<
 * DeliveryMode, true>` fails to compile if lib/forward.ts grows a mode this
 * gate does not know, which a `readonly DeliveryMode[]` would not.
 */
export const DELIVERY_MODES: Record<DeliveryMode, true> = {
  normal: true,
  duplicate: true,
  "out-of-order": true,
  delayed: true,
  dropped: true,
  "receiver-timeout": true,
  "stale-timestamp": true,
  "tampered-body": true,
  "invalid-signature": true,
};

/** The mode names, in the order above, for a schema or a message. */
export const DELIVERY_MODE_NAMES = Object.keys(
  DELIVERY_MODES,
) as DeliveryMode[];

/**
 * The resources a fire from outside the dashboard can name: the two the
 * Test Lab's picker offers. PayPal Emulator builds their payload from the
 * stored row (lib/fire-resource.ts). An invoice, payout or saved payment
 * method event needs the whole stored object, which an id alone does not
 * carry, so those are fired by the emulator's own handlers instead.
 */
export const FIRE_RESOURCE_TYPES = ["order", "subscription"] as const;

export type FireResourceType = (typeof FIRE_RESOURCE_TYPES)[number];
