# PayPal Studio

A local developer dashboard for your PayPal integration. Think Prisma Studio, but for PayPal — run it alongside your app to inspect orders, subscriptions, webhooks, and sandbox tooling without leaving your terminal.

---

## Getting started

### 1. Clone or copy the project

```bash
git clone <your-repo-url> paypal-studio
cd paypal-studio
npm install
```

### 2. Add your credentials

```bash
cp .env.example .env.local
```

```env
PAYPAL_CLIENT_ID=your_client_id_here
PAYPAL_CLIENT_SECRET=your_client_secret_here
PAYPAL_ENVIRONMENT=sandbox   # or "live"
```

Get your credentials at [developer.paypal.com/dashboard](https://developer.paypal.com/dashboard) → Apps & Credentials → your app.

### 3. Start the dev server

```bash
npm run dev
```

Open [localhost:2999](http://localhost:2999). On first run you'll see a "Viewing mock data" banner — click **Sync** in the header to pull your live data from PayPal.

---

## How sync works

Studio fetches data from the PayPal REST API and writes it to a local SQLite database at `.studio/events.db`. This file is gitignored and persists across restarts so the dashboard loads instantly without hitting the API every time.

To reset and re-sync from scratch:

```bash
rm -rf .studio
```

Then click **Sync** in the header.

---

## Tunnel (webhook testing)

The header includes a **Tunnel** toggle that spins up a [Cloudflare Quick Tunnel](https://developers.cloudflare.com/cloudflared/connections/connect-apps/do-more-with-tunnels/trycloudflare/) via the bundled `cloudflared` binary — no Cloudflare account needed. When active, it:

1. Opens a public HTTPS URL pointing at `localhost:2999`
2. Registers that URL as a PayPal webhook endpoint
3. Shows incoming webhook events in real time on the Webhooks page

The `cloudflared` binary is downloaded automatically during `npm install` — no manual system install required.

---

## Project structure

```
studio/
├── app/
│   ├── actions/
│   │   ├── sync.ts         # Server Actions: syncAll, getSyncStatus
│   │   └── tunnel.ts       # Server Actions: startTunnel, stopTunnel
│   └── dashboard/
│       ├── layout.tsx      # Auth guard, mock data banner, activity feed
│       ├── page.tsx        # Overview with stats
│       ├── orders/         # One-off payments + expandable timeline
│       ├── subscriptions/  # Billing plans + subscriber list
│       ├── webhooks/       # Event feed, payload inspector, resend
│       ├── logs/           # API request log + cURL copy
│       ├── health/         # 7-point integration health check
│       ├── sandbox/        # Test card numbers + sandbox tools
│       └── settings/       # Credentials, sync controls, env toggle
├── components/
│   ├── layout/
│   │   ├── sidebar.tsx     # Nav + live activity feed
│   │   └── header.tsx      # Sync button, tunnel toggle, Cmd+K search
│   ├── dashboard/
│   │   ├── webhooks-client.tsx
│   │   ├── orders-client.tsx
│   │   └── logs-client.tsx
│   └── ui/
│       ├── badge.tsx
│       └── stat-card.tsx
├── lib/
│   ├── db.ts               # LibSQL (SQLite) singleton
│   ├── env.ts              # Credential helpers (server-only)
│   ├── paypal.ts           # Data layer — reads from SQLite after sync
│   ├── paypal-api.ts       # PayPal REST API client (real HTTP calls)
│   ├── sync-store.ts       # SQLite read/write + sync_meta tracking
│   ├── tunnel.ts           # cloudflared process manager
│   ├── webhook-store.ts    # Tunnel event persistence
│   └── mock.ts             # Fallback mock data (pre-sync only)
├── scripts/
│   └── postinstall.cjs     # Downloads cloudflared binary on npm install
└── types/
    └── index.ts            # Shared TypeScript types
```

---

## Features

| Feature                                                | Status |
| ------------------------------------------------------ | ------ |
| Credential setup + environment toggle (Sandbox / Live) | ✅     |
| One-click sync from PayPal API                         | ✅     |
| Overview dashboard with live stats                     | ✅     |
| Orders list with expandable payment timeline           | ✅     |
| Billing plans + subscriber list                        | ✅     |
| Webhook event feed + payload inspector drawer          | ✅     |
| Webhook endpoint viewer                                | ✅     |
| Webhook event resend (replay to all endpoints)         | ✅     |
| API request log with error explainer + cURL copy       | ✅     |
| Integration health check (7 checks)                    | ✅     |
| Global Cmd+K search across orders, events, subscribers | ✅     |
| Local tunnel (auto-register webhook URL with PayPal)   | ✅     |
| Sandbox test card reference                            | ✅     |
| Mock data fallback (pre-sync UX)                       | ✅     |

---

## Tech stack

- [Next.js 16](https://nextjs.org) — App Router, Server Components, Server Actions
- [React 19](https://react.dev)
- [TypeScript 5](https://typescriptlang.org) — strict mode
- [Tailwind CSS v4](https://tailwindcss.com)
- [@libsql/client](https://github.com/tursodatabase/libsql-client-ts) — local SQLite via LibSQL
- [cloudflared](https://github.com/JacobLinCool/node-cloudflared) — tunnel binary, auto-downloaded on install

No external database. No auth service. Credentials stay on your machine in `.env.local`.

---

## PayPal API reference

| Feature             | API                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------- |
| One-off payments    | [Orders v2](https://developer.paypal.com/docs/api/orders/v2/)                         |
| Transaction history | [Transaction Search v1](https://developer.paypal.com/docs/api/transaction-search/v1/) |
| Recurring billing   | [Subscriptions v1](https://developer.paypal.com/docs/api/subscriptions/v1/)           |
| Webhook events      | [Webhooks Management v1](https://developer.paypal.com/docs/api/webhooks/v1/)          |
| Disputes            | [Disputes v1](https://developer.paypal.com/docs/api/customer-disputes/v1/)            |
| Payouts             | [Payouts v1](https://developer.paypal.com/docs/api/payments.payouts-batch/v1/)        |

---

## Roadmap

- [ ] Capture / refund a payment
- [ ] Subscriber suspend / cancel
- [ ] Add / delete webhook endpoint
- [ ] Webhook event simulator
- [ ] Test payment generator (one click)
- [ ] Transaction search + filters
- [ ] Dispute viewer
