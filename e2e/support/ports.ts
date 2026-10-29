/**
 * Port map for the e2e suite, derived from one base port so a busy machine can
 * shift the whole suite with E2E_PORT. Shared by playwright.config.ts (which
 * launches the servers) and the specs (which talk to the forward sink).
 *
 *   BASE       offline PayPal Emulator — the bulk of the suite
 *   BASE-1     credentialed PayPal Emulator — env-switch.spec.ts. Its PayPal calls go
 *              to a THIRD fake (BASE-15) that answers 401 invalid_client, so
 *              the suite proves a failed first sync without dialling out.
 *   BASE-2     PayPal Emulator with a forward target — webhook-forward-policy.spec.ts
 *   BASE-3     the same, plus PAYPAL_EMULATOR_FORWARD_UNVERIFIED=true — the bypass spec
 *   BASE-4     the forward sink every forwarding server delivers to
 *   BASE-5     PayPal Emulator with a REGISTERED tunnel webhook, pointed at a fake
 *              PayPal — the only way to exercise verification SUCCESS,
 *              FAILURE and "no answer" end-to-end
 *   BASE-6     that fake PayPal
 *   BASE-7     PayPal Emulator in SANDBOX mode — credentials present, PayPal calls
 *              routed to its OWN fake (BASE-8) so a real sync can be proven
 *              end-to-end: rows written, dataSource flipped, per-type sync,
 *              and every non-offline refusal branch.
 *   BASE-8     that second fake PayPal. Separate from BASE-6 on purpose: the
 *              tunnel/poll specs drive that one's mode and event queue, and a
 *              sync project sharing it would be reading someone else's state.
 *   BASE-9     PayPal Emulator with its own data dir for the DESTRUCTIVE actions
 *              (resetAllData, loadMockData, updateSyncDays), which are
 *              hostile to the shared single-worker database.
 *   BASE-10    PayPal Emulator for the SURFACE audits — axe over every route, the
 *              Pixel-7 mobile project and the WebKit project. Read-only, so
 *              they can share one server, and its own data dir keeps the one
 *              order the /approve audit creates out of everyone else's data.
 *   BASE-11    PayPal Emulator for the VISUAL snapshots, alone on an untouched seed
 *              and with a FROZEN clock (see playwright.config.ts) so every
 *              rendered timestamp is the same pixel on every run.
 *   BASE-12    PayPal Emulator in SANDBOX mode that RECORDS cassettes, pointed at the
 *              BASE-8 fake — the only mode recording is allowed in.
 *   BASE-13    the offline PayPal Emulator that REPLAYS them, with its own data dir so
 *              a cassette copied into it is the only thing it can answer from.
 *   BASE-14    nothing — deliberately never bound, so the forward-target
 *              health check's "unreachable" verdict is a refused connection.
 *   BASE-15    the env-switch server's own fake PayPal, which answers 401
 *              invalid_client to every token exchange.
 *   BASE-16    PayPal Emulator with NO stored profile and nothing pinning offline —
 *              the only server on which the first-run gate fires, so the
 *              onboarding wizard can be driven end to end (setup.spec.ts).
 *   BASE-17    that server's own fake PayPal. The wizard's save runs a real
 *              sandbox token exchange, and this is what answers it: SUCCESS
 *              by default, flipped to BAD_CREDENTIALS by the spec that
 *              proves a refused pair persists nothing.
 *   BASE-18    the mock Log in with PayPal client's callback
 *              (e2e/support/login.ts). No server the config launches binds
 *              it: login-consent.spec.ts listens on it itself while it runs.
 *
 * Ports descend from BASE, skipping the ports `fetch` refuses outright: the
 * WHATWG blocked-port list is enforced by undici and by Chromium, so a
 * loopback stand-in bound to one of them fails every call with "fetch failed:
 * bad port" rather than answering. (E2E_PORT=4199 walks straight into it —
 * BASE-9 would be 4190, ManageSieve.) Skipping them here keeps the map
 * usable whatever base a busy machine picks.
 */
export const BASE_PORT = Number(process.env.E2E_PORT ?? 3999);

/** https://fetch.spec.whatwg.org/#port-blocking, the range that can collide. */
const FETCH_BLOCKED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666,
  6667, 6668, 6669, 6679, 6697, 10080,
]);

/**
 * The `offset`-th usable port at or below BASE_PORT — offset 0 IS BASE_PORT.
 * That is what "BASE-9" above names: the ninth usable port, which is not
 * BASE_PORT - 9 when a blocked port falls in between.
 */
function usablePort(offset: number): number {
  let remaining = offset;
  for (let port = BASE_PORT; ; port--) {
    if (FETCH_BLOCKED_PORTS.has(port)) continue;
    if (remaining === 0) return port;
    remaining--;
  }
}

export const SWITCH_PORT = usablePort(1);
export const FORWARD_PORT = usablePort(2);
export const BYPASS_PORT = usablePort(3);
export const SINK_PORT = usablePort(4);
export const TUNNEL_PORT = usablePort(5);
export const FAKE_PAYPAL_PORT = usablePort(6);
export const SANDBOX_PORT = usablePort(7);
export const SANDBOX_FAKE_PAYPAL_PORT = usablePort(8);
export const DESTRUCTIVE_PORT = usablePort(9);
export const SURFACES_PORT = usablePort(10);
export const VISUAL_PORT = usablePort(11);
export const CASSETTE_RECORD_PORT = usablePort(12);
export const CASSETTE_REPLAY_PORT = usablePort(13);

/** Base URL of the sink; its inbox is readable at `${SINK_URL}/_received`. */
export const SINK_URL = `http://127.0.0.1:${SINK_PORT}`;
/** What PAYPAL_EMULATOR_FORWARD_URL points at for the two forwarding servers. */
export const SINK_HOOK_URL = `${SINK_URL}/hook`;

/** Base URL of the fake PayPal API; its mode is set at `${FAKE_PAYPAL_URL}/_mode`. */
export const FAKE_PAYPAL_URL = `http://127.0.0.1:${FAKE_PAYPAL_PORT}`;

/** The sandbox project's own fake PayPal — canned sync + mutation answers. */
export const SANDBOX_FAKE_PAYPAL_URL = `http://127.0.0.1:${SANDBOX_FAKE_PAYPAL_PORT}`;

/**
 * A forward target that is configured and never answers: a port in the series
 * nothing ever binds, so /api/health/forward-target's "unreachable" verdict
 * comes from a refused connection rather than from a URL `fetch` declined to
 * dial.
 */
export const DEAD_FORWARD_PORT = usablePort(14);
export const DEAD_FORWARD_URL = `http://127.0.0.1:${DEAD_FORWARD_PORT}/hook`;

/**
 * The env-switch server's own fake PayPal, started in BAD_CREDENTIALS mode so
 * the token exchange behind a first sync — and the one behind the Overview's
 * balance card — gets PayPal's own 401 invalid_client without leaving the
 * machine (#229). A third instance rather than a share: the other two answer
 * SUCCESS, and their mode is driven by the tunnel and sandbox specs.
 */
export const SWITCH_FAKE_PAYPAL_PORT = usablePort(15);

/**
 * The onboarding server, and the PayPal its wizard proves credentials
 * against. Its data dir starts with no profile at all, which is the whole
 * point: every other PayPal Emulator the suite launches is past the first-run gate.
 */
export const SETUP_PORT = usablePort(16);
export const SETUP_FAKE_PAYPAL_PORT = usablePort(17);
export const SETUP_FAKE_PAYPAL_URL = `http://127.0.0.1:${SETUP_FAKE_PAYPAL_PORT}`;

/**
 * The port of the e2e Log in with PayPal client's callback (#983).
 * login-consent.spec.ts listens on it for as long as it runs, so the "app"
 * is the test itself; a Playwright route cannot stand in, because it never
 * sees the far end of the server redirect that sends an OAuth error back. It
 * is a usable port rather than a blocked one (port 1, say) because Chromium
 * refuses a navigation to a blocked port with ERR_UNSAFE_PORT.
 */
export const LOGIN_CALLBACK_PORT = usablePort(18);
