/**
 * Request-origin helper shared by the proxy tunnel gate and the webhook route.
 *
 * Tunnel traffic is identified by Cloudflare edge headers or a Host that is
 * neither loopback nor listed in PAYPAL_EMULATOR_TRUSTED_HOSTS. Option 1 from
 * #524 is sufficient on its own: edge headers fail closed even when a tunnel
 * request carries a spoofed loopback or trusted Host, so also setting
 * cloudflared's `--http-host-header` would duplicate the boundary while adding
 * another launch option that could drift. No "server-only" import: proxy.ts
 * also uses this and is bundled outside the React server graph, which is also
 * why the trusted hosts are parsed here rather than in lib/env.ts.
 */

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The unspecified addresses. They are what a server binds to, never a Host a
 * client sends, and listing one in PAYPAL_EMULATOR_TRUSTED_HOSTS reads as
 * "everything", so they are refused as entries.
 */
const UNSPECIFIED_HOSTNAMES = new Set(["0.0.0.0", "[::]"]);

/**
 * The port the npm scripts bind (`-p 2999` in package.json). The host-gate
 * refusal in proxy.ts names it when the Host header carries no port; it
 * cannot ask lib/env.ts `getPayPalEmulatorPort`, which is server-only.
 */
const NPM_SCRIPTS_PORT = "2999";

/** One PAYPAL_EMULATOR_TRUSTED_HOSTS entry that was ignored, and why. */
export interface TrustedHostRejection {
  /** The entry as written, trimmed. */
  entry: string;
  /** A sentence saying what is wrong and what to write instead. */
  reason: string;
}

/** What PAYPAL_EMULATOR_TRUSTED_HOSTS widens the Host check by. */
export interface TrustedHosts {
  /**
   * The non-loopback host names and IP literals the Host check accepts, in
   * the order given, lowercased and deduplicated. A loopback entry changes
   * nothing, so it is not listed.
   */
  hosts: readonly string[];
  /** The entries that were ignored, each once, in the order given. */
  rejected: readonly TrustedHostRejection[];
}

/**
 * Why `entry` (trimmed and lowercased) cannot be a trusted host, or null when
 * it can. One rule decides validity: `new URL("http://" + entry)` parses and
 * its hostname IS the entry. A port, a scheme, a path or CIDR suffix,
 * userinfo, a bare IPv6 address and a non-canonical IPv4 address (`10.2`) all
 * fail it, because each one parses to a different hostname or not at all.
 * The checks before and after it only choose the sentence the developer
 * reads, plus the two refusals the rule alone would let through: a wildcard
 * and an unspecified address.
 */
function trustedHostProblem(entry: string): string | null {
  if (entry.includes("*")) {
    return "wildcards are not accepted. List each host name.";
  }
  const hostname = parsedHostname(entry);
  if (hostname === entry) {
    if (UNSPECIFIED_HOSTNAMES.has(entry)) {
      return (
        "that is an address a server binds to, never one a client sends. " +
        "List the name or address clients use to reach this machine."
      );
    }
    return null;
  }
  if (
    hostname !== null &&
    entry.startsWith(`${hostname}:`) &&
    /^\d+$/.test(entry.slice(hostname.length + 1))
  ) {
    return "entries carry no port. List the host alone; it is accepted on any port.";
  }
  if (entry.includes(":") && parsedHostname(`[${entry}]`) !== null) {
    return `an IPv6 address needs brackets. List it as [${entry}].`;
  }
  return (
    "not a host name or IP literal. List a bare name such as " +
    "paypal-emulator or an address such as 10.0.2.2, with no scheme, path " +
    "or port."
  );
}

/** `host`'s hostname as a URL parser reads it, or null when it cannot. */
function parsedHostname(host: string): string | null {
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return null;
  }
}

/**
 * Parse a PAYPAL_EMULATOR_TRUSTED_HOSTS value: comma-separated, each entry
 * trimmed and lowercased, empty entries skipped. Exported for the unit tests;
 * everything else reads the environment through `trustedHosts()`.
 */
export function parseTrustedHosts(raw: string): TrustedHosts {
  const hosts: string[] = [];
  const rejected: TrustedHostRejection[] = [];
  for (const piece of raw.split(",")) {
    const written = piece.trim();
    if (written === "") continue;
    const entry = written.toLowerCase();
    const reason = trustedHostProblem(entry);
    if (reason !== null) {
      if (!rejected.some((r) => r.entry === written)) {
        rejected.push({ entry: written, reason });
      }
      continue;
    }
    if (LOCAL_HOSTNAMES.has(entry) || hosts.includes(entry)) continue;
    hosts.push(entry);
  }
  return { hosts, rejected };
}

/** The last value parsed and its answer: every request asks, few values change. */
let trustedHostsMemo: { raw: string; parsed: TrustedHosts } | undefined;

/**
 * The hosts PAYPAL_EMULATOR_TRUSTED_HOSTS adds to the Host check (#1186).
 *
 * Read on every call rather than at module load, so a test, or a process
 * whose environment changed, gets the current answer; the parse is memoized
 * on the raw string, so asking per request costs one comparison. Unset,
 * empty and whitespace-only all mean no extra host, which is the posture
 * before the variable existed.
 */
export function trustedHosts(): TrustedHosts {
  const raw = process.env.PAYPAL_EMULATOR_TRUSTED_HOSTS ?? "";
  if (trustedHostsMemo?.raw !== raw) {
    trustedHostsMemo = { raw, parsed: parseTrustedHosts(raw) };
  }
  return trustedHostsMemo.parsed;
}

/**
 * The lines the boot prints about PAYPAL_EMULATOR_TRUSTED_HOSTS
 * (instrumentation.ts): one naming the widened hosts, when there are any,
 * then one per ignored entry. Empty when the variable widens nothing and has
 * no bad entry, so an unset variable prints nothing.
 */
export function trustedHostsNotices(): string[] {
  const { hosts, rejected } = trustedHosts();
  const lines: string[] = [];
  if (hosts.length > 0) {
    lines.push(
      "[paypal-emulator] PAYPAL_EMULATOR_TRUSTED_HOSTS: also accepting " +
        `requests addressed to ${hosts.join(", ")}. Anyone who can reach ` +
        "this port under those names can use PayPal Emulator and its " +
        "sandbox credentials. Origin checks and the tunnel gate are unchanged.",
    );
  }
  for (const { entry, reason } of rejected) {
    lines.push(
      `[paypal-emulator] Ignoring "${entry}" in PAYPAL_EMULATOR_TRUSTED_HOSTS: ${reason}`,
    );
  }
  return lines;
}

/**
 * True when the Host header names this machine (localhost / loopback) or a
 * host listed in PAYPAL_EMULATOR_TRUSTED_HOSTS, on any port.
 *
 * This is the ONLY place the trusted hosts are consulted. The Origin
 * allowlist (`isLocalOrigin`) and the configured-URL fences in lib/env.ts
 * keep the fixed loopback set, and `isTunnelRequest` still treats a
 * Cloudflare edge header as tunnel traffic whatever the Host says.
 */
export function isLocalHostHeader(hostHeader: string): boolean {
  // URL parsing strips the port and normalises IPv6 brackets safely —
  // a plain startsWith("localhost") would also match "localhost.evil.com".
  const hostname = parsedHostname(hostHeader);
  if (hostname === null) return false;
  return (
    LOCAL_HOSTNAMES.has(hostname) || trustedHosts().hosts.includes(hostname)
  );
}

export function isTunnelRequest(
  headers: Pick<Headers, "get" | "has">,
): boolean {
  return (
    headers.has("cf-ray") ||
    headers.has("cf-connecting-ip") ||
    !isLocalHostHeader(headers.get("host") ?? "")
  );
}

/**
 * True when the request came through Cloudflare: an edge header (`cf-ray`,
 * `cf-connecting-ip`) is present, or the Host is a Quick Tunnel name
 * (`trycloudflare.com` or a subdomain of it), so a tunnel request is never
 * mistaken for a device on the LAN even if an edge header went missing.
 *
 * proxy.ts uses it to choose its refusal (#1221): tunnel traffic keeps the
 * empty 404 that tells the internet nothing, while a plain non-loopback Host
 * is told why it was refused. It decides nothing about what is allowed;
 * that is `isTunnelRequest`.
 */
export function isCloudflareEdgeRequest(
  headers: Pick<Headers, "get" | "has">,
): boolean {
  if (headers.has("cf-ray") || headers.has("cf-connecting-ip")) return true;
  const hostname = parsedHostname(headers.get("host") ?? "");
  if (hostname === null) return false;
  const bare = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  return bare === "trycloudflare.com" || bare.endsWith(".trycloudflare.com");
}

/**
 * The hostname and port a Host header names, or null when it is missing or
 * cannot be parsed. The hostname is the parser's, never the raw header, so
 * an IPv6 Host comes back in brackets: the form PAYPAL_EMULATOR_TRUSTED_HOSTS
 * accepts. The port is the header's own, or the npm scripts' 2999 when the
 * header names none.
 */
export function hostHeaderParts(
  hostHeader: string | null,
): { hostname: string; port: string } | null {
  if (hostHeader === null) return null;
  let url: URL;
  try {
    url = new URL(`http://${hostHeader}`);
  } catch {
    return null;
  }
  // The parser drops http's default port, so an explicit :80 is read back.
  const explicit80 = hostHeader.toLowerCase() === `${url.hostname}:80`;
  return {
    hostname: url.hostname,
    port: url.port || (explicit80 ? "80" : NPM_SCRIPTS_PORT),
  };
}

/**
 * What proxy.ts tells a request whose Host is neither loopback nor trusted,
 * and that did not come through Cloudflare (#1221): an empty 404 reads as
 * "wrong URL" or "server down" to a developer on an Android emulator, a
 * phone or a container.
 *
 * The loopback routes come first because they widen nothing. The message
 * names PAYPAL_EMULATOR_TRUSTED_HOSTS and never lists which hosts are
 * currently trusted. The sentence suggesting the variable is left out for a
 * hostname the variable would refuse (`0.0.0.0`), so the advice never points
 * at a value that is then ignored.
 */
export function nonLoopbackHostMessage(hostname: string, port: string): string {
  const accept =
    trustedHostProblem(hostname) === null
      ? `To accept this host name as well, add ${hostname} to ` +
        "PAYPAL_EMULATOR_TRUSTED_HOSTS and restart PayPal Emulator. "
      : "";
  return (
    "PayPal Emulator only answers requests addressed to localhost, " +
    "127.0.0.1 or [::1], or to a host listed in PAYPAL_EMULATOR_TRUSTED_HOSTS. " +
    `This request was addressed to ${hostname}. PayPal Emulator has no ` +
    "sign-in, so a host you trust gets the same access as localhost. To " +
    "reach it through a loopback address instead: for an Android emulator " +
    `or a USB-connected Android phone, run adb reverse tcp:${port} ` +
    `tcp:${port} on this machine and open http://localhost:${port} on the ` +
    "device. An iOS simulator already shares this machine's localhost. " +
    accept +
    `Setup steps: http://localhost:${port}/docs/mobile`
  );
}

/**
 * True when an `Origin` header names a loopback host (any port).
 *
 * The allowlist is fixed, NOT derived from the request's Host header — that
 * makes it resistant to DNS-rebinding, where an attacker page controls both
 * Origin and Host and a "do they match?" check would pass. Nor does
 * PAYPAL_EMULATOR_TRUSTED_HOSTS widen it: that variable lets a non-browser
 * client on another host in, and a page served from a trusted host is still
 * a page that can be driven by whoever controls its content (#1186).
 */
export function isLocalOrigin(originHeader: string): boolean {
  try {
    return LOCAL_HOSTNAMES.has(new URL(originHeader).hostname);
  } catch {
    return false;
  }
}

/**
 * Decide whether to reject a request as cross-origin. A browser attaches an
 * `Origin` header to cross-origin requests, so a non-loopback Origin is a
 * drive-by page (or LAN neighbour). Real API clients (the catalog CLI, curl,
 * MCP clients, PayPal SDKs, PayPal's own webhook sender) send no Origin and
 * pass — safe because PayPal Emulator binds loopback (`-H 127.0.0.1`).
 *
 * This is the guard on every unauthenticated POST surface: the emulator, the
 * recording proxy, the webhook route, and the catalog and MCP control
 * endpoints. It is what stops a page the developer visits from driving PayPal Emulator
 * with a "simple" cross-origin POST — CORS gates whether that page may READ
 * the response, never whether it may send the request.
 */
export function isCrossOriginBlocked(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  return !isLocalOrigin(origin);
}

/**
 * The 403 every Origin-gated surface returns, or null when the request may
 * proceed. `surface` names the endpoint in the message ("emulator", "API
 * proxy", "webhook route").
 *
 * A plain `Response`, not a `NextResponse`: this module is also imported by
 * proxy.ts, which is bundled outside the React server graph, and a route
 * handler may return either.
 *
 * One body shape for all of them — `{ name: "PAYPAL_EMULATOR_FORBIDDEN_ORIGIN",
 * message }` — so the docs, the e2e specs and anyone reading a refusal key on
 * a single name. Since #182 that is the shape EVERY endpoint under app/api
 * answers a refusal with (lib/api-error.ts), gates and handlers alike, so a
 * caller has one thing to parse.
 */
export function forbiddenOrigin(
  req: Request,
  surface: string,
): Response | null {
  if (!isCrossOriginBlocked(req)) return null;
  return Response.json(
    {
      name: "PAYPAL_EMULATOR_FORBIDDEN_ORIGIN",
      message:
        `Cross-origin requests to the ${surface} are not allowed. Its ` +
        "legitimate senders (server-side integrations and PayPal's own " +
        "delivery agent) send no Origin header.",
    },
    { status: 403 },
  );
}

/**
 * The Host half of the local gates: a 403 `Response` when the request did not
 * come from this machine or a host PAYPAL_EMULATOR_TRUSTED_HOSTS lists, or
 * null when it may proceed.
 *
 * This is the gate a READ-ONLY route handler runs as its first statement
 * (the GETs under app/api/paypal-emulator, the forward-target probe). proxy.ts
 * already answers a tunneled request with an empty 404 before any route
 * runs, but that is one gate and not the authorization: a matcher added to
 * the proxy, or a regression in it, would otherwise publish recorded payer
 * emails, order ids and the activity feed at the tunnel URL with nothing
 * behind it (#858). A read needs no Origin check, because CORS already stops
 * a cross-origin page from reading the answer. The emulator's OPTIONS and the
 * v6 SDK shim's script run it alone too, because both answer any Origin on
 * purpose: the bare 204 is what fails a cross-origin preflight, and a
 * `<script src>` carries no data (#944).
 *
 * Refused when a Cloudflare edge header is present or the Host is neither
 * loopback nor trusted (`isTunnelRequest`). `surface` names the endpoint in the message
 * ("search index", "activity feed"). Same `{ name, message }` body shape as
 * `forbiddenOrigin`, with its own name so a caller can tell which gate turned
 * it away. `tests/unit/route-handler-local-gate.test.ts` calls every route
 * handler with a tunneled Host, so a route that skips this fails there.
 */
export function forbiddenTunnel(
  req: Request,
  surface: string,
): Response | null {
  if (!isTunnelRequest(req.headers)) return null;
  return Response.json(
    {
      name: "PAYPAL_EMULATOR_FORBIDDEN_HOST",
      message:
        `The ${surface} only accepts requests addressed to localhost or to ` +
        "a host listed in PAYPAL_EMULATOR_TRUSTED_HOSTS, and never through " +
        "the Cloudflare tunnel. This request arrived under another host " +
        "name or through the tunnel.",
    },
    { status: 403 },
  );
}

/**
 * Both gates a LOCAL CONTROL surface needs, in the order they must run.
 * Returns a 403 `Response`, or null when the request may proceed.
 *
 * A control surface is one that drives PayPal Emulator itself — the catalog endpoint
 * that reconciles a real sandbox, the MCP endpoint that exposes every tool,
 * the watermark writes behind the rail's badges. The emulator, the recording
 * proxy (which spends PayPal Emulator's sandbox token) and the SDK shim's approval
 * endpoint run it as well, so a regression in proxy.ts cannot put them at
 * the tunnel URL (#944). They are unauthenticated, so two different senders
 * have to be excluded and one Origin check can't do both:
 *
 *   1. Host must be loopback or listed in PAYPAL_EMULATOR_TRUSTED_HOSTS, and
 *      Cloudflare edge headers must be absent (`forbiddenTunnel`). The npm
 *      scripts bind `-H 127.0.0.1`, but a custom start (`-H 0.0.0.0`, a
 *      container) would otherwise publish the surface to the LAN under any
 *      name — and a non-browser client sends no Origin, so the Origin gate
 *      never sees it. Listing a host is the developer saying that name is
 *      theirs; the Host check is not authentication, because any network
 *      client can set the header, which is why SECURITY.md says a trusted
 *      host gets the same access as localhost.
 *   2. Origin, when present, must be loopback (see `isCrossOriginBlocked`) —
 *      that's the drive-by browser page.
 *
 * `surface` names the endpoint in the message ("catalog control endpoint",
 * "MCP endpoint").
 */
export function forbiddenLocalControl(
  req: Request,
  surface: string,
): Response | null {
  return forbiddenTunnel(req, surface) ?? forbiddenOrigin(req, surface);
}
