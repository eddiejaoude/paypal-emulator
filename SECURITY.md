# Security Policy

## Supported versions

PayPal Emulator is a rolling-release developer tool: only the latest release on the
default branch receives security fixes. There are no maintained LTS branches,
so update to the newest version to pick up fixes.

## Threat model

PayPal Emulator is a **developer tool that runs on your machine**. There is no
hosted service behind it: no PayPal Emulator account, no backend, no telemetry. What it
does and does not send anywhere is scoped by mode; see "What leaves your
machine, by mode" below. Understanding both helps you judge what matters:

- **PayPal Emulator has no authentication.** It is designed to run on `localhost` only
  and must never be deployed to a public host. Anyone who can reach the
  dashboard can read your synced PayPal data and fire API calls with your
  credentials. The `dev`/`start` scripts therefore bind to `127.0.0.1`, and
  if you rebind to another interface, everyone on that network gets that
  access.
- **The Host check is not authentication, and `PAYPAL_EMULATOR_TRUSTED_HOSTS`
  widens it on purpose.** PayPal Emulator answers only requests addressed to
  `localhost`, `127.0.0.1` or `[::1]`, plus any host name or IP literal you
  list in `PAYPAL_EMULATOR_TRUSTED_HOSTS`. That variable is how an app in
  another container (`paypal-emulator`), the Android emulator (`10.0.2.2`)
  or a phone on your LAN reaches it; it accepts exact names and addresses
  only, with no port, no wildcard and no `0.0.0.0`, and PayPal Emulator
  prints what it widened at every startup. Everyone who can reach the port
  under a listed name gets the same access as localhost: your synced data,
  the recording proxy spending your sandbox token, the emulator, MCP while
  it is enabled, the control routes, and the local webhook relay, which
  forwards a delivery addressed to a trusted host to your forward target
  without asking PayPal to verify it, exactly as it does one from
  `127.0.0.1`. The check reads a header any network client can set, so it
  stops DNS-rebinding pages and accidental exposure, not a client on your
  network that is determined to reach a port you bound to it. It widens
  nothing else: the `Origin` allowlist stays fixed at loopback, so a browser
  page served from a trusted host still cannot make a change, and the
  loopback fences on `PAYPAL_EMULATOR_MOCK_URL`,
  `PAYPAL_EMULATOR_PAYPAL_API_BASE` and the Settings forward target are
  unchanged.
- **PayPal Emulator cannot be pointed at live PayPal.** There is no live mode to turn
  on: `getApiBase()` resolves to the built-in emulator or to
  `https://api-m.sandbox.paypal.com`, and its only override,
  `PAYPAL_EMULATOR_PAYPAL_API_BASE`, is accepted for a loopback address alone.
  Declaring live intent is treated as a configuration error rather than
  quietly downgraded to sandbox: `PAYPAL_ENVIRONMENT=live` (any casing, any
  surrounding whitespace: `LIVE` and a quoted `" live "` are the same
  declaration), or `PAYPAL_EMULATOR_ALLOW_LIVE` set to any value at all (`false`
  included), fails the process with
  `Refusing to start: PAYPAL_ENVIRONMENT=live is set. PayPal Emulator never targets PayPal live: it runs against the PayPal sandbox or fully offline. Remove the variable and restart.`
  Under `npm run dev` that happens while the server starts. Under
  `next start` Next runs the instrumentation hook on the first request
  instead, so such a process prints its ready banner and then dies on that
  request rather than at boot. Either way no page, route, Server Action or
  middleware of a live-declaring process ever runs, because none of them is
  reachable until the hook has resolved.
  A process that never resolves a live host cannot be talked into one by a
  browser session, a tool call, or a pasted secret.
- **The cloudflared binary is an opt-in, checksum-verified download.** Only
  `npm run tunnel:install` (or `CLOUDFLARED_AUTO_INSTALL=1 npm install`)
  installs one, and it writes nothing unless the download's SHA-256 matches
  the digest pinned per platform asset. The `cloudflared` npm package's own
  install script fetches the latest release with no checksum, so
  `scripts/postinstall.cjs` (which npm runs last) deletes any binary it
  cannot match to a verified install of the pinned release. Everything except
  the tunnel works without the binary.
- **Credentials stay on your machine, in plaintext, at mode 0600.** PayPal Emulator's
  PayPal credentials live in sandbox profiles, and a profile's client id and
  secret are written **unencrypted** to PayPal Emulator's data directory
  (`.paypal-emulator/state.json`), which is gitignored and created with mode 0600 by a
  write-then-rename, so only your account can read it. That mode is a POSIX
  guarantee: on Windows neither the write mode nor `chmod` sets an ACL, so the
  file inherits the data directory's ACL instead; keep the checkout under your
  own user profile there. There is no keychain
  and no encryption, and that is deliberate: this is exactly the posture of
  the `.env.local` file profiles replaced (a plaintext file readable by your
  own account), and reversible obfuscation would only make the storage look
  safer than it is. Nothing weaker than the old arrangement, and nothing
  claimed that isn't true. The pair is read server-side only (`server-only`
  guards enforce this) and never leaves your machine except in requests to
  PayPal's API. What the profile list renders is the masked client id: the
  pair crosses to the browser only for the profile whose **Show credentials**
  you pressed in Settings → Sandbox, through a Server Action behind the same
  loopback gate the destructive ones take, and the panel hides itself again
  after a minute. Nothing is logged on that path, and no page's initial
  payload carries a credential. Deleting
  the profile removes it. PayPal Emulator never writes to your `.env.local`, and reads
  no credential from the process environment at all: a `PAYPAL_CLIENT_ID` /
  `PAYPAL_CLIENT_SECRET` pair left in that file is ignored outright, so a
  stored profile is the only credential PayPal Emulator ever has.
- **A profile must authenticate against PayPal's sandbox before it can be
  saved.** Adding a sandbox runs a real `POST /v1/oauth2/token` against
  `api-m.sandbox.paypal.com` (never the current mode's base, which offline is
  the local emulator and would accept anything), and nothing is persisted
  unless PayPal issues a token. Live credentials earn `invalid_client` there,
  so they are refused with a sandbox-only message rather than stored and left
  to fail later. Every profile PayPal Emulator holds is therefore a pair PayPal itself
  has accepted at least once: nothing else can put one in the list, not an
  environment variable, not a file you edit.
- **Recorded traffic is redacted before it is stored.** Everything the
  recording proxy (`/api/paypal`) writes to `api_logs` goes through
  `redactForStorage()` (`lib/redact.ts`) first: Authorization values,
  a minted `access_token`/`refresh_token`/`id_token`, a `client_secret` or
  `password`, a raw card number or CVV, and the bank coordinates
  `account_number`, `routing_number` and `iban` are replaced with `••••••••` in
  both bodies. What survives is what makes the log useful: status, latency,
  `expires_in`, `scope`, PayPal's `debug_id`. Copy-as-curl reproduces the
  masked body, so a pasted command can never carry a real secret.
- **Exports run the same gate a second time.** The HAR (`lib/har.ts`) and
  Postman (`lib/postman.ts`) downloads on the API Requests page are built
  from the stored rows and put every body through `redactForStorage()`
  again (it is idempotent, so re-running it cannot disagree with what was
  stored) and rewrite every `Authorization` header to its scheme plus
  `••••••••` (Postman substitutes the `{{PAYPAL_ACCESS_TOKEN}}` variable, or
  Basic Auth over `{{PAYPAL_CLIENT_ID}}` and `{{PAYPAL_CLIENT_SECRET}}` for
  the token exchange, so an imported request is runnable once YOU supply the
  credentials). Unit tests plant a real-looking bearer token and client
  secret in a recorded exchange and assert neither survives into either
  export.
- **The diagnostic bundle is allow-listed, and you approve it before it
  exists as a file.** Settings → **Diagnostic bundle** exports PayPal Emulator's
  version and mode, a `true`/`false` presence flag per environment variable
  (never a character of a value), the last 20 sync runs, the health-check
  results, 50 API requests (method, path, status, duration, PayPal
  `debug_id`) and 50 webhook deliveries (type, verification, origin, forward
  outcome, attempt statuses and latencies). Raw bodies, headers, cookies,
  credentials and payer identity have no field to travel in:
  `redactBundle()` (`lib/diagnostics.ts`) builds a new object out of named
  fields rather than filtering a copy, and every string that survives is then
  scrubbed of anything token-, card- or email-shaped. Adversarial unit tests
  plant secrets in each source table and assert none reach the output. The
  bundle is previewed in full, byte count and all, before the download,
  which is a local blob write; nothing is ever uploaded. Residual risk: the
  fields that stay are still your data. A path can name an order id, a health
  detail can name your forward URL, a sync error can quote an API message,
  and the row counts describe your traffic, so treat a bundle as you would
  a debug log, and read the preview before you paste it into a public issue.
- **Poll mode exposes nothing.** The tunnel-free relay (polling PayPal's
  webhook-events API) makes outbound requests only: no public URL, no
  inbound surface at all. Polled forwards are signed with PayPal Emulator's
  documented offline HMAC key (not a secret; it provides tamper-detection
  mechanics for local testing, no production security), and the proxy
  answers verification for them locally, clearly marked
  `x-paypal-emulator-verified-by: paypal-emulator-poll-signature`.
- **The Cloudflare tunnel exposes exactly one route.** When you enable the
  tunnel, the host gate (`proxy.ts`) rejects every tunnel-origin request
  except `POST /api/webhooks/paypal` with an empty 404. A Cloudflare edge
  header (`cf-ray`, `cf-connecting-ip`) marks a request as tunnel traffic
  whatever its Host says, so listing a `*.trycloudflare.com` name in
  `PAYPAL_EMULATOR_TRUSTED_HOSTS` does not open the tunnel. A request with
  no edge header and a Host that is neither loopback nor trusted (a device
  on your LAN, the Android emulator's `10.0.2.2`) gets
  `403 PAYPAL_EMULATOR_FORBIDDEN_HOST` instead, with a message naming the
  host it used, the loopback routes to PayPal Emulator and
  `PAYPAL_EMULATOR_TRUSTED_HOSTS`. That is a trade: the body tells whoever
  sent the request, including a DNS-rebinding page whose name now resolves
  to `127.0.0.1`, that PayPal Emulator answers on that port, which the empty
  404 did not. It carries no data and changes nothing about what is
  allowed. The host gate is not the only gate for most of the app. Every
  mutating Server Action refuses a Host that is neither loopback nor
  trusted, or a Cloudflare edge header, on its own by rejecting the
  call (`assertLocalRequest`). The dashboard's data routes under
  `/api/paypal-emulator`, the control routes beside them
  (`POST /api/paypal-emulator/reset`, `GET /api/paypal-emulator/ready`,
  `GET /api/paypal-emulator/wiring`, `GET /api/paypal-emulator/webhooks`,
  `POST /api/paypal-emulator/webhooks/fire` and
  `POST /api/paypal-emulator/webhooks/sign`; the three `POST` routes also
  refuse a non-loopback `Origin`. The sign route hands out a webhook
  signature made with this install's own key, never a PayPal key, for any
  body and any webhook id, to whatever passes the Host and Origin checks.
  A handler that trusts this install's certificate accepts it as a
  delivery PayPal Emulator sent), the forward-target probe, the
  catalog endpoint, the
  emulator (`/api/mock`), the recording proxy (`/api/paypal`), the v6 SDK
  shim, MCP (while it is enabled, from the toolbar or by
  `PAYPAL_EMULATOR_MCP=1`, which changes only whether it is on and none of
  these checks; disabled, it answers a bare 404 first) and
  the webhook route's retry and re-verify verbs answer the same request with
  a 403 (`PAYPAL_EMULATOR_FORBIDDEN_HOST`). So a regression in `proxy.ts` would not
  publish them, and would not let a tunneled request spend PayPal Emulator's sandbox
  token through the recording proxy (#944).
  `tests/unit/route-handler-local-gate.test.ts` calls every route handler
  that way and names, with the reason, the ones that still rely on
  `proxy.ts` for the Host check: `POST /api/webhooks/paypal`, the one
  request the tunnel carries, and the MCP verbs that read nothing but its
  on/off flag. The webhook route classifies a delivery by the
  same rule as `proxy.ts`: a Cloudflare edge header makes it a tunnel
  delivery even under a loopback or trusted Host, so it is verified with
  PayPal and never trusted as local (#936). With no edge header, a delivery
  addressed to a host in `PAYPAL_EMULATOR_TRUSTED_HOSTS` is local, exactly
  like one addressed to `127.0.0.1`. The webhook route fails closed: deliveries
  are refused while no
  webhook is registered, a replayed delivery is never stored or processed
  twice, bodies are size-capped, and PayPal Emulator only acts on events whose
  signature PayPal verified. A replay is not always dropped, though: a
  verbatim copy of a verified attempt (same
  transmission id, bytes and headers) verifies again, because its signature
  is genuine, and is relayed to your handler like any PayPal redelivery.
  PayPal Emulator does not depend on the transmission id being fresh, so your
  handler's own de-duplication by event id is what absorbs it, exactly as it
  must in production.
- **A stored payload cannot run in the dashboard, even if a page stops
  escaping it.** PayPal Emulator renders internet-supplied strings: webhook
  bodies and the headers they arrived with, and recorded API responses, on
  an origin that can reveal a stored sandbox secret. React escapes them, and
  no component or page uses `dangerouslySetInnerHTML` except the test-only
  CSP probe below, which `next dev` serves like the throw routes and a
  production build answers with 404 unless `PAYPAL_EMULATOR_E2E=1`. The
  Content Security Policy is the second line. `proxy.ts` mints a fresh nonce
  for every request and sends `script-src 'self' 'nonce-<n>' 'strict-dynamic'`,
  so only the scripts Next wrote into that response run: an inline `<script>`
  or `onerror` handler in a payload is refused, and the browser reports it to
  the terminal running PayPal Emulator as a `[paypal-emulator] CSP:` line. A
  production build allows neither `'unsafe-inline'` nor `'unsafe-eval'` for
  scripts; `next dev` adds `'unsafe-eval'` only, which React uses in
  development to rebuild server error stacks in the browser. The policy also
  sets `object-src 'none'`, `frame-ancestors 'none'`, and `base-uri` and
  `form-action` to `'self'`, and every response carries
  `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()`,
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`, all
  set in `proxy.ts` and nowhere else. `e2e/csp.spec.ts` stores a payload
  carrying both kinds of inline script and renders it unescaped through that
  test-only probe page to prove neither runs.
  Residual risk: `style-src` still allows `'unsafe-inline'`, because React's
  `style` props are attributes a nonce cannot cover, so injected markup
  could still restyle a page, for example to dress up a fake form. It could
  not run script, and `form-action 'self'` keeps that form from posting off
  the machine. The cost of the nonce is that every page renders per request:
  the landing page and the docs used to be prerendered.
- **PayPal Emulator does not relay what it cannot authenticate.** A delivery whose
  signature verification returns `FAILURE`, and any tunnel-origin delivery
  PayPal Emulator could not verify at all, is stored and shown in the Webhooks page
  with its rejection reason, and is **never forwarded to
  `PAYPAL_EMULATOR_FORWARD_URL`**. PayPal Emulator stands between the internet and your app;
  passing a forged payload on with a "we could not check this" header would
  make PayPal Emulator the attacker's delivery mechanism. "Received", "verified",
  "forwarded" and "processed" are tracked independently, so a refused
  delivery is never reported as delivered. The rules live in one pure module
  (`lib/webhook-policy.ts`) and are unit-tested state by state. The one
  exception is PayPal Emulator's own: the Test Lab's tampered body and invalid
  signature fault tests, which PayPal Emulator builds itself on this machine for your
  handler, sends once, labels `x-paypal-emulator-test-case`, and never applies. The
  emulator's resend route refuses them, and **Retry forward** stays disabled
  for them unless `PAYPAL_EMULATOR_FORWARD_UNVERIFIED` is on. A forged delivery PayPal Emulator
  received from anyone else is still never forwarded.
- **The forward target can be set from Settings, and only to this machine.**
  Settings → Webhooks & sync → Forward target stores it in
  `.paypal-emulator/state.json` through a Server Action behind `assertLocalRequest`
  (a loopback or trusted `Host`, no Cloudflare edge headers, and a loopback `Origin`
  whenever one is sent), so neither the tunnel nor a page on the internet can
  redirect deliveries. The value has to be an `http://` or `https://` URL
  whose host is on the same fixed allowlist the `Origin` check uses
  (`localhost`, `127.0.0.1`, `[::1]`). It is checked when it is saved and
  again every time it is read, because a delivery can carry payer details and
  a browser session must not be able to send them off the machine. A LAN or
  container host stays possible only through `PAYPAL_EMULATOR_FORWARD_URL`, which only
  whoever starts the process can set: it takes precedence over the stored
  value, and while it is set the Settings field is locked and the Server
  Action refuses to store anything.
- **A signature that could not be CHECKED is not a signature that failed.**
  When PayPal cannot be reached (network error, token failure, outage,
  unreadable answer), PayPal Emulator stores the delivery as `verification-pending`,
  forwards nothing, and answers the tunnel with a retryable **503** instead of
  a 2xx, so PayPal redelivers rather than treating a legitimate event as
  handled. Only a delivery carrying the complete set of `paypal-transmission-*`
  headers can be held that way, so unsigned traffic cannot park an
  unresolvable queue behind 503s; and when PayPal rejects the verification
  request itself (`400`/`422` for junk signature values), that refusal is
  terminal, so the delivery settles as unverified instead of being held:
  junk wearing signature headers cannot park a queue either. A held delivery
  is resolved by PayPal's redelivery (matched on the event id in the body,
  then on identical body bytes whatever certificate signed it, and checked
  against its own signature) or by the UI's **Re-verify
  signature** action, never by a manual re-forward, which cannot establish a
  signature. The promotion to verified is a conditional UPDATE, so concurrent
  redeliveries promote and process the event once; a crash between promotion
  and forward leaves a verified, unforwarded row visible in the UI, and PayPal,
  which never got its 2xx, redelivers it.
- **One stored delivery per PayPal event, enforced by the database.** The
  dedupe key is the event id inside the body: the identifier PayPal
  documents for it, and the only one stable across attempts, since the
  `PayPal-Transmission-Id` header names one ATTEMPT and each retry is
  re-signed. It is a `UNIQUE` index and the insert is `ON CONFLICT DO
NOTHING`, so the gate is one atomic statement: two redeliveries arriving at
  once cannot both find nothing and both store and process it, and a certificate rotation
  between attempts does not produce a second row either. The transmission id
  stays the primary key underneath, so a replayed or id-colliding delivery
  still cannot overwrite a stored one. Only the attempt whose insert stored
  the row (or whose update promoted a held one) processes the event; later
  attempts of a verified event are relayed to the app but never stored or
  processed again.
- **The acknowledgement is your handler's answer, bounded by PayPal's
  clock.** A tunnel delivery's forward is awaited, and PayPal is told 200 when
  the handler answered 2xx and 502 when it refused, timed out, or could not
  be reached, so PayPal's own retries recover a failing handler (#345).
  PayPal gives up waiting after roughly 30 seconds, so the receive path asks
  verify-webhook-signature once with a 5-second timeout, gives the handler at
  most 5 seconds, and never starts a forward with less than 1 second of its
  25-second budget from arrival left (it answers 503 instead). Neither a
  PayPal outage nor a hung local handler can push the acknowledgement past
  PayPal's window.
  Nothing about the fail-closed decision moves: it is made before the relay
  starts, a delivery that fails it is never relayed, and a redelivery is
  relayed only after its own signature verifies.
- **Stored tunnel deliveries are capped.** The tunnel is internet-reachable,
  so an unauthenticated sender could otherwise grow the event table until the
  disk is full. PayPal Emulator keeps at most 5000 deliveries that arrived through the
  tunnel AND never reached a trustworthy verdict (`failed` or `unverified`),
  dropping the oldest first as new ones arrive. Deliveries that are
  `verified`, `paypal-emulator-signed` or `polled` are never pruned, nor is one still
  held as `verification-pending` (a legitimate event awaiting an answer must
  not be evicted by a flood), and neither is anything that arrived on
  loopback. The same bound `api_logs` has, for the same reason.
- **The one bypass is development-only and loud.**
  `PAYPAL_EMULATOR_FORWARD_UNVERIFIED=true` forwards failed/unverified deliveries so
  you can exercise your handler's own rejection path. It is an environment
  variable (only whoever starts the process can set it, never a browser
  session); every relayed reject is logged and carries
  `x-paypal-emulator-forward-override`, and while it is on the header chip, the
  Webhooks page and the health check all say so.
- **PayPal Emulator's local signing material is public by design, and never trusted
  off the internet.** Two schemes sign local deliveries, and neither is a
  secret: the documented HMAC key (`lib/emulator/signature.ts`) is published,
  and the emulator's webhook signing certificate
  (`lib/emulator/cert.ts`) is served to anyone who asks; that is what makes a
  handler's own verification code testable offline. Both give
  tamper-detection mechanics for local testing and nothing more, so PayPal Emulator
  checks them ONLY for deliveries that arrived on loopback (the emulator, the
  simulator, poll-mode forwards). A tunnel delivery signed with either proves
  nothing and is treated as unverified.
- **The emulator's signing key stays on the machine that made it.** It is an
  RSA-2048 keypair generated on first use into the data dir
  (`.paypal-emulator/webhook-signing.pem`, created mode `0600` by a write-then-rename,
  and `.paypal-emulator/` is gitignored, as is every `*.pem`), one per install, never
  transmitted and never in the repository. It signs fake events for one
  developer, so its compromise means nothing beyond that machine; what it
  must be is STABLE, since a handler caches the certificate. Only the public
  half ever leaves, as the PEM certificate `PAYPAL-CERT-URL` names.
- **A web page you visit cannot drive PayPal Emulator.** CORS is not the mechanism:
  it decides whether a page may READ a response, never whether it may SEND
  the request, so a cross-origin `fetch(url, { method: "POST", mode:
"no-cors", body })` arrives and executes regardless of the response
  headers. PayPal Emulator therefore refuses any request carrying a **non-loopback
  `Origin`** with a 403, on every unauthenticated POST surface: the emulator
  (`/api/mock`), the recording proxy (`/api/paypal`), the webhook route
  (`/api/webhooks/paypal`, including its retry and re-verify methods), and
  the catalog and MCP control endpoints. The allowlist is fixed rather than
  compared against the request's own `Host`, so a DNS-rebinding page (which
  controls both) does not pass. Real API clients (PayPal's SDKs, curl, the
  catalog CLI, PayPal's webhook sender) send no `Origin` at all and keep
  working, and a non-loopback `Origin` is never classified as a local
  delivery, so a drive-by POST cannot reach `PAYPAL_EMULATOR_FORWARD_URL`. Emulator
  mutations that carry a body must also declare
  `Content-Type: application/json`, which a browser cannot send cross-origin
  without a preflight that PayPal Emulator's CORS-header-free answer fails.
- **The emulator (`/api/mock`) is server-to-server only.** Beyond the Origin
  gate above, it is unreachable through the tunnel.
- **One read-only endpoint answers cross-origin reads, and only to loopback
  pages.** PayPal Emulator's v6 web SDK shim runs on the developer's own page, a
  different port, and asks `/api/sdk-shim/v6/<revision>/approval?token=<id>`
  whether the buyer approved. That route echoes a loopback `Origin` in
  `Access-Control-Allow-Origin` (never `*`, with `Vary: Origin`), refuses any
  other `Origin` with the same 403, allows GET only without credentials, and
  returns the token, which kind of resource it is and whether the buyer
  approved it, nothing else. The approve page posts its "the buyer chose"
  message only to a loopback opener origin, and the message carries no
  outcome: the shim reads that from this endpoint. The shim script itself
  (`/api/sdk-shim/v6/<revision>/core`) carries no data.
- **Local data lives in the data directory**: one SQLite file per
  environment: `.paypal-emulator/offline.db`, plus one `.paypal-emulator/sandbox.<profileId>.db`
  for every stored sandbox profile. This is the case in every mode; there is
  no external database and nothing is synced to a cloud. Treat the files like
  any other local dev data: after a sync, or as soon as your app sends an
  order through the recording proxy, they hold that sandbox account's
  transaction metadata, and its subscribers' email addresses. Deleting a
  profile keeps its file unless you tick **Also delete its data**, and
  re-adding the same name later mints a NEW profile id, so a kept file is
  never handed to a different PayPal account: it stays at
  `.paypal-emulator/sandbox.<profileId>.db` under the old id until you delete it or
  rename it yourself. **Reset all data** deletes the current environment's
  file plus the files of profiles that no longer exist, and its confirmation
  names each one before you click. There are two exceptions, and in both it
  deletes no sandbox file at all, says which case it is in the confirmation,
  and repeats it in the server log: a `state.json` PayPal Emulator cannot read (it
  then cannot tell an orphaned sandbox file from a live one), and a
  `state.json` that stores no profiles while sandbox database files are
  sitting next to it. The second is the state a recreated state.json leaves
  after the unreadable one was preserved aside: an empty list is only
  evidence that no profile exists if nothing was lost on the way to it, so
  those files stay and you remove them by hand.

## What leaves your machine, by mode

"Local" is a claim worth being precise about, because it is only
unconditionally true of the local emulator, and only of _working_ with it:

| Where you are           | Talks to                                                                  | What crosses the wire                                                                                                                                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Local emulator**      | Nothing, for normal work                                                  | Nothing. No PayPal account is needed and no dashboard, emulator or integration call reaches PayPal; see the exception below                                                                                                                             |
| **PayPal sandbox**      | PayPal (`api-m.sandbox.paypal.com`)                                       | The API data your integration sends, plus your client id and secret to mint a token. **Mint a new token** in the sync menu also sends the current token to `/v1/oauth2/token/terminate` to end it; API Requests records that call with the token masked |
| **Tunnel**              | Cloudflare, and PayPal to register the URL when the sandbox target is set | `cloudflared` holds an outbound connection to Cloudflare's edge; PayPal's webhook deliveries come back through it, to one route                                                                                                                         |
| **Poll mode**           | PayPal, on an interval                                                    | A request for new webhook events every `PAYPAL_EMULATOR_POLL_INTERVAL_MS`, outbound only, no public URL. Refuses to start off the sandbox target                                                                                                        |
| **Check PayPal status** | paypal-status.com, only when pressed                                      | One GET for the public component list; no credentials, no API data                                                                                                                                                                                      |

The exception, stated because a table that hid it would be the wrong kind of
precise: **saving a sandbox app exchanges the pair for a real token against
`api-m.sandbox.paypal.com` before it stores anything, whichever API target is
current.** That call is the check that refuses a Live-tab credential on the
spot, and it is the only thing the local emulator does not prevent. Tunnel,
poll mode and **Check PayPal status** are the other ways out, and all three
are explicit controls. The status check is a button beside the PayPal
sandbox status link on a failure that may be PayPal's: one GET to
`https://www.paypal-status.com/api/v1/components` with a 5 second timeout,
no retries and no cache, and nothing reads it on render or on a timer.

In every mode the database is local, credentials are read server-side only and
sent nowhere but PayPal's API, and nothing is deployed. The same table is in
the app at `/docs/modes`, and the wording is deliberately identical.

## Test seams in the verification path

Two environment variables exist so the security path itself can be tested:
without them, no test can reach the case where PayPal answers `SUCCESS`,
`FAILURE`, or nothing at all. Both are deliberately fenced:

- `PAYPAL_EMULATOR_PAYPAL_API_BASE` points PayPal Emulator's PayPal client at a local stand-in.
  It is accepted **only for a loopback address**, so it cannot redirect
  credentialed calls to another host. Nor can the stand-in redirect them
  itself: both fetches that dial the configured base, the PayPal client
  (`lib/paypal-http.ts`) and the recording proxy
  (`app/api/paypal/[...path]/route.ts`), refuse a 3xx instead of following it,
  and report it as a refused redirect rather than as a network failure.
- `PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID` seeds the registered-webhook id the receive route
  verifies against, which normally only exists after a real tunnel
  registration. It only names an endpoint id; every signature is still
  checked against whatever the API base answers.

Both are environment variables: a browser session, or anything that reaches
PayPal Emulator's unauthenticated UI, can never set them. Neither skips verification;
they only decide who is asked.

## Secret scanning

**GitHub secret scanning and push protection are enabled on this
repository.** On a public repository GitHub scans for its partners' credential
formats automatically
([About secret scanning](https://docs.github.com/en/code-security/secret-scanning/introduction/about-secret-scanning));
alerts for users and push protection are settings, both free on a public
repository
([GitHub security features](https://docs.github.com/en/code-security/getting-started/github-security-features)).
GitHub turns those two on by default only for a repository created public, and
says existing public repositories are not affected
([changelog, 2024-03-11](https://github.blog/changelog/2024-03-11-secret-scanning-and-push-protection-are-enabled-by-default-on-new-public-repositories)),
so the maintainer checked them when this repository went public and turned on
whichever was off. Only a repository admin can read either setting
(`gh api repos/eddiejaoude/paypal-emulator --jq .security_and_analysis`); no
public endpoint reports them.

Secret scanning raises an alert for a credential it recognizes anywhere in the
history. Push protection blocks a push that adds one, unless the pusher gives a
bypass reason, which raises an alert instead. Both run on GitHub's side, once
the commit has already left your machine, and both cover pushes to this
repository only, not to a fork. GitHub recognizes no PayPal credential, so
neither sees a sandbox client secret or access token.

The first control is the two git hooks, which run
[gitleaks](https://github.com/gitleaks/gitleaks) with `.gitleaks.toml` (#834):

- `.husky/pre-commit` scans the staged changes, so a secret never enters a
  commit.
- `.husky/pre-push` scans every commit the push would publish, before any
  other check, so a commit pre-commit never saw (`--no-verify`, a rebase, a
  cherry-pick, a merge) is still looked at once before it leaves the machine.
  A merge commit is read with `--remerge-diff`, so what its conflict
  resolution added is scanned too.

Both refuse, with the install instruction, when gitleaks is not installed.
What they cannot stop is a contributor who passes `--no-verify` to both
`git commit` and `git push`, or who never ran `npm install` and so has no
hooks wired: that gap is the cost of a local control. Push protection stands
behind it for the provider formats GitHub recognizes, and the pusher can bypass
a block by giving a reason, which raises an alert. CI stands behind both for a
pull request: `npm run test:unit` runs `tests/unit/secret-scan.test.ts` on
every pull request and every push to `main`, and its case `finds nothing in
HEAD's history, merge resolutions included` scans the whole history of the
checked-out commit with the same config. That scan runs after the commit has
reached GitHub, so it finds a leak rather than preventing one, and the rotation
rule below applies. The `main` ruleset requires the
`Format, docs, lint, typecheck, build` job, which runs `npm run test:unit`, so
a pull request whose history scan finds a leak cannot merge. On a first-time
contributor's pull request that job waits for a maintainer's approval, and the
pull request cannot merge until it has run and passed. GitHub
recognizes no PayPal credential, so for a sandbox client secret or access token
the hooks and the CI scan are the only automated controls. A secret that
reaches a commit is treated as compromised and rotated, not just deleted,
because the history keeps it. How to handle a hit is in
[CONTRIBUTING.md](./CONTRIBUTING.md#secret-scanning).

## Reporting a vulnerability

If you find a way to defeat any of the above (reach PayPal Emulator's pages or
actions through the tunnel, extract credentials, make a forged webhook mutate
data as verified, or get an unverified delivery forwarded to
`PAYPAL_EMULATOR_FORWARD_URL` with the bypass off), please report it privately rather
than opening a public issue:

- Use GitHub's **"Report a vulnerability"** (Security → Advisories) on this
  repository, or
- Email the maintainer at
  [eddie@jaoudestudios.com](mailto:eddie@jaoudestudios.com).

Please include reproduction steps. You should get an acknowledgement within
a few days. Fixes ship in the next release with credit unless you prefer
otherwise.

## Out of scope

- Anything requiring an attacker who already has code execution or shell
  access on your machine (they can read `.paypal-emulator/state.json` directly, and
  0600 does not stop your own account).
- Denial of service against your own local instance.
- Vulnerabilities in PayPal's own APIs or in cloudflared itself (report
  upstream).
