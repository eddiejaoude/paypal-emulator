# PayPal Emulator

[![CI status](https://github.com/eddiejaoude/paypal-emulator/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/eddiejaoude/paypal-emulator/actions/workflows/ci.yml?query=branch%3Amain)
[![License: MIT](https://img.shields.io/github/license/eddiejaoude/paypal-emulator)](./LICENSE)
[![Latest release](https://img.shields.io/github/v/release/eddiejaoude/paypal-emulator?include_prereleases&filter=v*)](https://github.com/eddiejaoude/paypal-emulator/releases)

A local developer dashboard for your PayPal integration. Run it alongside your
app to inspect payments, subscriptions, webhooks, and customers, fire real API
calls, and test your webhook handler without a deploy.

PayPal's [hosted webhook simulator](https://developer.paypal.com/api/rest/webhooks/simulator)
sends mock events only to a reachable HTTPS listener on port 443. You can
verify their signatures yourself, but you can't resend the events or verify
them through PayPal's `verify-webhook-signature` endpoint.

PayPal Emulator sends its own signed webhooks to localhost. You can resend
them and verify their signatures through the emulator's local
`verify-webhook-signature` endpoint.

> **Not affiliated with PayPal.** This is an independent, open-source,
> MIT-licensed developer tool. PayPal and the PayPal logo are trademarks of
> PayPal, Inc. This project is not endorsed by, sponsored by, or associated
> with PayPal, Inc.; it merely integrates with PayPal's public APIs.

> **Beta.** PayPal Emulator is in beta. Features may change between releases.

> **Runs on your machine.** PayPal Emulator binds to `127.0.0.1` and has no
> authentication, so do not expose it to a network. There is no hosted
> service, no account and no telemetry, and the database is a local SQLite
> file. There is no live mode: declaring live intent refuses to start. See
> [what leaves your machine](https://paypal-emulator.eddiejaoude.io/docs/modes/#what-leaves-your-machine)
> for each API target.

## Contents

- [See it](#see-it)
- [30-second start](#30-second-start)
- [Pick your path](#pick-your-path)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [License](#license)

## See it

https://github.com/user-attachments/assets/372da38c-0223-4600-a6b2-ac41a6d67100

A separate Next.js store, pointed at PayPal Emulator, sells a $48.00 item. The
buyer approves on the emulator's local page, the store captures the payment,
and PayPal Emulator's API Requests and Payments pages show every call. No
PayPal account and no network.

![PayPal Emulator's dashboard overview on its built-in sample data](public/images/docs/dashboard-overview.png)

The same checkout, call by call: the app's token and order requests, the
buyer's approval on the emulator's page, the capture, and the signed webhook
back to the app.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/images/offline-checkout-flow-dark.gif">
  <img alt="Sequence diagram of an offline checkout between your app, the buyer's browser and PayPal Emulator: token, order, approval, capture, then a signed PAYMENT.CAPTURE.COMPLETED webhook" src="public/images/offline-checkout-flow.gif">
</picture>

## 30-second start

You need Node.js 24 and npm 11. `.nvmrc` pins the exact version, so
`nvm use` (or `fnm use`) selects it.

```bash
git clone https://github.com/eddiejaoude/paypal-emulator.git paypal-emulator
cd paypal-emulator
npm install
npm run dev
```

1. Open [localhost:2999/dashboard](http://localhost:2999/dashboard) (the
   landing page at [localhost:2999](http://localhost:2999) links to it). The
   first run lands on a setup wizard: choose **Start offline instead**. The
   dashboard opens on sample data, served by the built-in PayPal API
   emulator: no PayPal account, no internet.
2. Point your app at it with three lines in **your app's** `.env`:

   ```env
   PAYPAL_API_BASE=http://localhost:2999/api/paypal
   PAYPAL_CLIENT_ID=paypal-emulator-mock
   PAYPAL_CLIENT_SECRET=paypal-emulator-mock
   ```

3. Make one PayPal call from your app, a token exchange or an order create.
   It is a row on **API Requests**
   ([localhost:2999/dashboard/requests](http://localhost:2999/dashboard/requests)),
   with its request and answer.

   The token exchange, the first call most apps make, offline:

   <picture>
     <source media="(prefers-color-scheme: dark)" srcset="public/images/offline-oauth-token-dark.gif">
     <img alt="Sequence diagram of the client credentials exchange against PayPal Emulator: any non-empty client id and secret get an access token, then the order create is answered with 201 CREATED" src="public/images/offline-oauth-token.gif">
   </picture>

`npm run dev` prints the same values when it starts, with the webhook id and
certificate URL a handler verifies deliveries with. `/api/paypal` is the
recording proxy: it follows PayPal Emulator's API target, so the base URL
stays the same when you move to PayPal's sandbox.

## Pick your path

### Build offline

You have no PayPal account yet, or you want a loop with no network in it. The
local emulator is stateful: an order must be approved before it can be
captured, magic amounts trigger declines, 429s and 500s, and a capture fires a
signed `PAYMENT.CAPTURE.COMPLETED` at the handler you name in **Connect**,
step 2. Start with
[point your app at it](https://paypal-emulator.eddiejaoude.io/docs/guides/point-your-app/), with
snippets for Node, Next.js, Python, PHP, Java, .NET and curl.

### Integrate with the PayPal sandbox

Your flow works offline and you want PayPal's own answers. Add a sandbox app
with **+** in the header (the Client ID and Secret from developer.paypal.com,
Apps & Credentials, Sandbox tab), switch the API target at the foot of the
sidebar, and give your app the same sandbox pair: the base URL does not
change. A Cloudflare tunnel or poll mode brings PayPal's webhooks to your
handler. Start with
[emulator to sandbox: the same code](https://paypal-emulator.eddiejaoude.io/docs/modes/#emulator-sandbox-the-same-code).

### Run in CI, or drive it from an agent

`PAYPAL_EMULATOR_OFFLINE=1` pins the local emulator and skips the first-run
wizard. A test suite resets the store, waits until it is ready and reads
webhook deliveries over HTTP routes under `/api/paypal-emulator/`, and
`PAYPAL_EMULATOR_MCP=1` turns on the MCP endpoint for a coding agent. Start
with [run in CI](https://paypal-emulator.eddiejaoude.io/docs/guides/run-in-ci/),
one shell script for any runner. From a JavaScript test suite, the
`@paypal-emulator/test` package starts an isolated PayPal Emulator and drives
it:
[use the emulator in your tests](https://paypal-emulator.eddiejaoude.io/docs/guides/use-in-your-tests/).

## Documentation

The docs are online at
[paypal-emulator.eddiejaoude.io/docs](https://paypal-emulator.eddiejaoude.io/docs/),
and PayPal Emulator serves the same pages under `/docs` while it runs; the
sources are under [`app/docs/`](app/docs). The docs sidebar has four groups:

- **Get started**: the
  [quick start](https://paypal-emulator.eddiejaoude.io/docs/),
  [modes](https://paypal-emulator.eddiejaoude.io/docs/modes/) (the local
  emulator, PayPal's sandbox and what leaves your machine) and
  [every feature](https://paypal-emulator.eddiejaoude.io/docs/features/).
- **Guides**: point your app at it,
  [test your webhook handler](https://paypal-emulator.eddiejaoude.io/docs/guides/test-your-webhook-handler/),
  [use the emulator in your tests](https://paypal-emulator.eddiejaoude.io/docs/guides/use-in-your-tests/),
  run in CI, a
  [VS Code recipe](https://paypal-emulator.eddiejaoude.io/docs/guides/vs-code/)
  that starts both dev servers,
  [troubleshooting](https://paypal-emulator.eddiejaoude.io/docs/guides/troubleshooting/),
  phones and simulators, and the examples: the
  [Next.js checkout](https://paypal-emulator.eddiejaoude.io/docs/examples/nextjs-checkout/)
  (`npm run demo` starts it beside PayPal Emulator),
  [Next.js subscriptions](https://paypal-emulator.eddiejaoude.io/docs/examples/nextjs-subscriptions/),
  [PayPal's v6 web SDK sample](https://paypal-emulator.eddiejaoude.io/docs/examples/paypal-v6-sample/),
  a
  [Next.js login](https://paypal-emulator.eddiejaoude.io/docs/examples/nextjs-login/)
  app with Better Auth, and
  [Supabase login](https://paypal-emulator.eddiejaoude.io/docs/examples/supabase-login/)
  on PayPal's sandbox.
- **Reference**:
  [configuration](https://paypal-emulator.eddiejaoude.io/docs/configuration/)
  (every environment variable), the
  [emulator's API coverage](https://paypal-emulator.eddiejaoude.io/docs/emulator/),
  [failure simulation](https://paypal-emulator.eddiejaoude.io/docs/failure-simulation/),
  [webhooks](https://paypal-emulator.eddiejaoude.io/docs/webhooks/),
  [workflows](https://paypal-emulator.eddiejaoude.io/docs/workflows/),
  [MCP server](https://paypal-emulator.eddiejaoude.io/docs/mcp/),
  [control API](https://paypal-emulator.eddiejaoude.io/docs/control-api/), and
  a page for each PayPal API beyond Orders: subscriptions, disputes,
  invoicing, payouts, the mock
  [Log in with PayPal](https://paypal-emulator.eddiejaoude.io/docs/log-in-with-paypal/)
  provider and the vault.
- **Internals**:
  [compatibility evidence](https://paypal-emulator.eddiejaoude.io/docs/compatibility/)
  and the
  [recording API proxy](https://paypal-emulator.eddiejaoude.io/docs/api-proxy/).

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) covers setup, the pre-push gate (the checks
CI runs on every pull request, plus the example apps' checks, run on your
machine before you push), the tests, the project structure and the
documentation checks.
[SECURITY.md](SECURITY.md) has the threat model and how to report a
vulnerability.

## License

PayPal Emulator is [MIT](./LICENSE) licensed. Some files in the repository
are third-party content under their own licenses:

| Path                                  | What it is                                                                                                                                                                                                                                                                 | License                                                                        |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `lib/emulator/openapi/specs/`         | Request contracts sliced from PayPal's OpenAPI documents in [paypal/paypal-rest-api-specifications](https://github.com/paypal/paypal-rest-api-specifications), modified as [the slices README](./lib/emulator/openapi/specs/README.md#license) says                        | Apache-2.0, [license text](./lib/emulator/openapi/specs/LICENSE)               |
| `lib/explorer/catalog/`               | The API Explorer's catalog, built from the same documents and modified as [its README](./lib/explorer/catalog/README.md#license) says                                                                                                                                      | Apache-2.0, the same license text                                              |
| `e2e/fixtures/paypal-v6-sample/`      | Pages from PayPal's [v6 web SDK sample](https://github.com/paypal-examples/v6-web-sdk-sample-integration) that the e2e suite runs; each changed `index.html` says what changed                                                                                             | Apache-2.0, [license text](./e2e/fixtures/paypal-v6-sample/LICENSE)            |
| `lib/sdk-code/paypal-server-sdk.json` | The request model of [`@paypal/paypal-server-sdk`](https://www.npmjs.com/package/@paypal/paypal-server-sdk), read from its published package. Its `package.json` says MIT, but the package ships PayPal's own SDK license, and this repository follows the shipped license | PayPal's SDK license, [license text](./lib/sdk-code/paypal-server-sdk.LICENSE) |
