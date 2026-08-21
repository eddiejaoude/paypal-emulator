# Security Policy

## Supported versions

Studio is a rolling-release developer tool: only the latest release on the
default branch receives security fixes. There are no maintained LTS branches
— update to the newest version to pick up fixes.

## Threat model

PayPal Studio is a **local-only developer tool**. Understanding what it does
and doesn't expose helps you judge what matters:

- **Studio has no authentication.** It is designed to run on `localhost` only
  and must never be deployed to a public host. Anyone who can reach the
  dashboard can read your synced PayPal data and fire API calls with your
  credentials. The `dev`/`start` scripts therefore bind to `127.0.0.1` —
  if you rebind to another interface, everyone on that network gets that
  access.
- **Live mode is double-gated.** With `PAYPAL_ENVIRONMENT=live`, Studio still
  refuses every write to the live PayPal API (orders, refunds, subscription
  actions, webhook management — via the shared client and the recording
  proxy) unless `STUDIO_ALLOW_LIVE=true` is also set in the server's
  environment. A browser session can never grant this — only whoever runs
  the process can. Reads (sync, health checks) work without it. Understand
  that once both are set, Studio's actions move real money.
- **The cloudflared binary is an opt-in download.** `npm install` does not
  fetch it; `npm run tunnel:install` downloads a pinned release from
  Cloudflare's GitHub releases via the `cloudflared` npm package, which
  performs no checksum verification — opt in only if that provenance is
  acceptable to you.
- **Credentials stay in `.env.local`.** They are read server-side only
  (`server-only` guards enforce this), never written to disk elsewhere, never
  sent to the browser (only masked values render), and never leave your
  machine except in requests to PayPal's API.
- **Poll mode exposes nothing.** The tunnel-free relay (polling PayPal's
  webhook-events API) makes outbound requests only — no public URL, no
  inbound surface at all. Polled forwards are signed with Studio's
  documented offline HMAC key (not a secret — it provides tamper-detection
  mechanics for local testing, no production security), and the proxy
  answers verification for them locally, clearly marked
  `x-studio-verified-by: studio-poll-signature`.
- **The Cloudflare tunnel exposes exactly one route.** When you enable the
  tunnel, the host gate (`proxy.ts`) rejects every tunnel-origin request
  except `POST /api/webhooks/paypal` with an empty 404. That route fails
  closed: deliveries are refused while no webhook is registered, replayed
  transmission ids are ignored, bodies are size-capped, and Studio only acts
  on events whose signature PayPal verified.
- **The emulator (`/api/mock`) is server-to-server only.** It sends no CORS
  headers, so browser pages cannot drive it, and it is unreachable through
  the tunnel.
- **Local data lives in `.studio/events.db`** (SQLite). Treat it like any
  other local dev data — it can contain real sandbox/live transaction
  metadata after a sync.

## Reporting a vulnerability

If you find a way to defeat any of the above — reach Studio's pages or
actions through the tunnel, extract credentials, or make a forged webhook
mutate data as verified — please report it privately rather than opening a
public issue:

- Use GitHub's **"Report a vulnerability"** (Security → Advisories) on this
  repository, or
- Email the maintainer listed in the repository profile.

Please include reproduction steps. You should get an acknowledgement within
a few days. Fixes ship in the next release with credit unless you prefer
otherwise.

## Out of scope

- Anything requiring an attacker who already has code execution or shell
  access on your machine (they can read `.env.local` directly).
- Denial of service against your own local instance.
- Vulnerabilities in PayPal's own APIs or in cloudflared itself (report
  upstream).
