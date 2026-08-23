/**
 * Port map for the e2e suite, derived from one base port so a busy machine can
 * shift the whole suite with E2E_PORT. Shared by playwright.config.ts (which
 * launches the servers) and the specs (which talk to the forward sink).
 *
 *   BASE       offline Studio — the bulk of the suite
 *   BASE-1     credentialed Studio — env-switch.spec.ts
 *   BASE-2     Studio with a forward target — webhook-forward-policy.spec.ts
 *   BASE-3     the same, plus STUDIO_FORWARD_UNVERIFIED=true — the bypass spec
 *   BASE-4     the forward sink every forwarding server delivers to
 *   BASE-5     Studio with a REGISTERED tunnel webhook, pointed at a fake
 *              PayPal — the only way to exercise verification SUCCESS,
 *              FAILURE and "no answer" end-to-end
 *   BASE-6     that fake PayPal
 *   BASE-7     live-mode Studio with the bypass requested, to prove it is
 *              refused. Deliberately credential-less, so it is offline and
 *              can never reach production PayPal.
 */
export const BASE_PORT = Number(process.env.E2E_PORT ?? 3999);
export const SWITCH_PORT = BASE_PORT - 1;
export const FORWARD_PORT = BASE_PORT - 2;
export const BYPASS_PORT = BASE_PORT - 3;
export const SINK_PORT = BASE_PORT - 4;
export const TUNNEL_PORT = BASE_PORT - 5;
export const FAKE_PAYPAL_PORT = BASE_PORT - 6;
export const LIVE_REFUSED_PORT = BASE_PORT - 7;

/** Base URL of the sink; its inbox is readable at `${SINK_URL}/_received`. */
export const SINK_URL = `http://127.0.0.1:${SINK_PORT}`;
/** What STUDIO_FORWARD_URL points at for the two forwarding servers. */
export const SINK_HOOK_URL = `${SINK_URL}/hook`;

/** Base URL of the fake PayPal API; its mode is set at `${FAKE_PAYPAL_URL}/_mode`. */
export const FAKE_PAYPAL_URL = `http://127.0.0.1:${FAKE_PAYPAL_PORT}`;
