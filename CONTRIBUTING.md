# Contributing to PayPal Studio

Thanks for wanting to help! Studio is a local developer dashboard + PayPal
API emulator; the bar for changes is that they keep the zero-setup offline
promise intact and never make the emulator lie about how real PayPal behaves.

## Getting started

```bash
git clone <repo-url> && cd studio
npm install
npm run tunnel:install   # optional — only needed to work on the tunnel feature
npm run dev          # http://localhost:2999 — works with no credentials
```

No PayPal account is needed for most development: offline mode seeds a full
sample dataset and serves the emulator at `/api/mock`.

## Before you open a PR

Run the same checks CI runs:

```bash
npm run format:check   # prettier
npm run lint           # eslint
npm run typecheck      # tsc --noEmit
npm run build          # next build
npm test               # Playwright e2e suite (offline, port 3999, throwaway DB)
```

The pre-commit hook runs the first three automatically.

## Guidelines

- **Emulator fidelity is the product.** If real PayPal returns
  `422 ORDER_NOT_APPROVED`, the emulator must too. Never add happy-path
  shortcuts that production would refuse — and add an e2e test for every
  lifecycle rule you touch (`e2e/emulator-api.spec.ts`).
- **Honest UI.** Errors surface; sample data is always visibly labeled
  (violet = offline/mock everywhere); "live" is styled as the dangerous mode.
- **Security posture.** Anything reachable through the tunnel is
  internet-facing: keep the `proxy.ts` allowlist to exactly one route, and
  keep the webhook route fail-closed. Server-side modules that touch
  credentials import `server-only`.
- **Tests double as docs.** New features need e2e coverage; the suite runs
  fully offline against `.studio-e2e/` and must never require credentials,
  network, or a PayPal account.
- Match the existing code style — the linter and prettier settle formatting
  arguments.

## Releases

Studio is released from the default branch; there are no LTS branches, and
only the latest release receives fixes (see
[SECURITY.md](./SECURITY.md#supported-versions)). Maintainers cut releases by
tagging `main` once CI (format, lint, typecheck, build, e2e) is green.

## Code of Conduct

Participation in this project is covered by the
[Code of Conduct](./CODE_OF_CONDUCT.md).

## Reporting bugs / requesting features

Use the issue templates. For anything security-sensitive, see
[SECURITY.md](./SECURITY.md) instead of opening a public issue.
