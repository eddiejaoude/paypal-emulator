---
name: Bug report
about: Something in PayPal Emulator doesn't work the way it should
labels: bug
---

**What happened?**

<!-- What did you do, what did you expect, what happened instead? -->

**Mode**

<!-- offline (no credentials) / sandbox / live: the badge in the sidebar footer -->

**Steps to reproduce**

1.
2.
3.

**Environment**

- OS:
- Node version (`node -v`):
- Fresh clone or existing `.paypal-emulator/` data?

**Anything relevant from the terminal or the Sync History page?**

<!-- Sync failures are recorded on /dashboard/logs with their error text.
     Never paste a sandbox app's client secret: PayPal Emulator keeps it in
     .paypal-emulator/state.json and only ever shows you a masked client id.
     Settings → Diagnostic bundle builds a support-ready snapshot instead
     (version, mode, which variables are set but never their values, recent
     syncs, health checks, requests and deliveries), and shows you the exact
     bytes before anything is saved. -->
