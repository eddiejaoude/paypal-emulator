# PayPal Studio

A local developer dashboard for your PayPal integration. Think Prisma Studio, but for PayPal — run it alongside your app during development to manage orders, subscriptions, webhooks, and sandbox tooling without leaving your terminal.

---

## Getting started

### 1. Clone or copy this project

```bash
git clone <your-repo-url>
cd studio
npm install
```

### 2. Add your credentials

Copy the example env file and fill in your PayPal app credentials:

```bash
cp .env.example .env.local
```

```env
PAYPAL_CLIENT_ID=your_client_id_here
PAYPAL_CLIENT_SECRET=your_client_secret_here
PAYPAL_ENVIRONMENT=sandbox
```

**Where to find these:** [developer.paypal.com/dashboard](https://developer.paypal.com/dashboard) → Apps & Credentials → your app.

### 3. Start the dev server

```bash
npm run dev
```

Open [localhost:3000](http://localhost:3000). If no credentials are configured, the setup wizard will guide you through the process.

---

## Project structure

```
studio/
├── app/
│   ├── setup/          # First-run setup wizard
│   └── dashboard/
│       ├── page.tsx            # Overview
│       ├── orders/             # One-off payments + timeline view
│       ├── subscriptions/      # Plans + subscribers
│       ├── webhooks/           # Event feed, drawer inspector, resend
│       ├── logs/               # API request log with error explainer
│       ├── health/             # Integration health check
│       └── sandbox/            # Test tools + card numbers
├── components/
│   ├── layout/
│   │   ├── sidebar.tsx
│   │   └── header.tsx          # Cmd+K search + tunnel toggle
│   ├── dashboard/
│   │   ├── webhooks-client.tsx # Drawer + resend (client)
│   │   ├── orders-client.tsx   # Expandable timeline rows (client)
│   │   └── logs-client.tsx     # Log rows + cURL copy (client)
│   └── ui/
│       ├── badge.tsx           # Status badges
│       └── stat-card.tsx       # Metric cards
├── lib/
│   ├── env.ts          # Credential checking (server-only)
│   ├── mock.ts         # Mock data (replace with real API calls)
│   └── paypal.ts       # PayPal API client (stubbed, ready to wire up)
└── types/
    └── index.ts        # Shared TypeScript types
```

---

## Wiring up real API calls

All data fetching goes through `lib/paypal.ts`. Each function is async and currently returns mock data — swap in real `fetch` calls without touching any component.

```ts
// lib/paypal.ts — example of wiring up a real call
export async function listOrders(): Promise<Order[]> {
  const token = await getAccessToken()
  const base  = getApiBase()

  const res = await fetch(`${base}/v2/checkout/orders`, {
    headers: { Authorization: `Bearer ${token}` },
  })

  const data = await res.json()
  return data.purchase_units ?? []
}
```

---

## Feature roadmap

Features are ordered by developer impact — what you need on day one vs. what can wait.

| # | Feature | Category | Status |
|---|---------|----------|--------|
| 1 | Credential setup wizard | Setup | 🎭 UI only |
| 2 | Dashboard overview with stats | Overview | 🎭 UI only |
| 3 | Orders list with expandable payment timeline | Payments | 🎭 UI only |
| 4 | Subscriptions: plans + subscribers | Subscriptions | 🎭 UI only |
| 5 | Webhook event feed + payload inspector drawer | Webhooks | 🎭 UI only |
| 6 | Webhook endpoint viewer | Webhooks | 🎭 UI only |
| 7 | Webhook resend (replay to all endpoints) | Webhooks | 🎭 UI only |
| 8 | API request log with error explainer + cURL copy | Dev Tools | 🎭 UI only |
| 9 | Integration health check (7 checks) | Dev Tools | 🎭 UI only |
| 10 | Global Cmd+K search across orders, events, subscribers | Dev Tools | 🎭 UI only |
| 11 | Local tunnel toggle in header (auto-register with PayPal) | Dev Tools | 🎭 UI only |
| 12 | Sandbox test card reference | Sandbox | ✅ Done |
| 13 | Environment toggle (Sandbox ↔ Live) | Setup | 🔜 Planned |
| 14 | Capture / refund a payment | Payments | 🔜 Planned |
| 15 | Subscriber suspend / cancel | Subscriptions | 🔜 Planned |
| 16 | Add / delete webhook endpoint | Webhooks | 🔜 Planned |
| 17 | Webhook event simulator | Dev Tools | 🔜 Planned |
| 18 | Test payment generator (one click) | Dev Tools | 🔜 Planned |
| 19 | Transaction search + filters | Payments | 🔜 Planned |
| 20 | Dispute viewer | Payments | 🔜 Planned |

**Status key:**
- ✅ Done — fully implemented
- 🎭 UI only — designed with mock data, ready to wire up
- 🔜 Planned — scoped for a future release

---

## Tech stack

- [Next.js 16](https://nextjs.org) — App Router, Server Components
- [React 19](https://react.dev)
- [TypeScript 5](https://typescriptlang.org)
- [Tailwind CSS v4](https://tailwindcss.com)
- [Geist](https://vercel.com/font) — sans + mono

No database. No external auth. Credentials stay on your machine.

---

## PayPal API reference

| Feature | API |
|---------|-----|
| One-off payments | [Orders v2](https://developer.paypal.com/docs/api/orders/v2/) |
| Recurring billing | [Subscriptions v1](https://developer.paypal.com/docs/api/subscriptions/v1/) |
| Webhook events | [Webhooks Management v1](https://developer.paypal.com/docs/api/webhooks/v1/) |
| Transaction history | [Transaction Search v1](https://developer.paypal.com/docs/api/transaction-search/v1/) |
| Disputes | [Disputes v1](https://developer.paypal.com/docs/api/customer-disputes/v1/) |
| Payouts | [Payouts v1](https://developer.paypal.com/docs/api/payments.payouts-batch/v1/) |
