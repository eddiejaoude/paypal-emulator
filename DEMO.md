# Demo guide

How to demonstrate PayPal Emulator and the `examples/nextjs-checkout` storefront in about fifteen minutes: once against the built-in emulator with no PayPal account, then against PayPal's real sandbox. The second half reuses the first half's code unchanged, which is the point worth landing.

Two processes throughout. PayPal Emulator on `127.0.0.1:2999`, the storefront on `127.0.0.1:2998`.

## Before you present

| Check                                                                       | Why it matters                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nvm use` (or `fnm use`) in the repo root                                   | `.nvmrc` pins Node 24.20.0 and both `package.json` files require `>=24`. PayPal Emulator and the storefront each set `engine-strict` in their `.npmrc`, so on an older Node either install stops with `EBADENGINE` mid-demo.      |
| `PAYPAL_EMULATOR_FORWARD_URL` names the handler **path**, not the site root | Forwarding to `http://127.0.0.1:2998` gets a 200 from the storefront's page route, so PayPal Emulator records the delivery as forwarded and Handler Coverage reads "covered" while the real handler never ran. Use the full path. |
| `npm run tunnel:install` has been run once                                  | Only needed for the sandbox half. The `cloudflared` download is opt-in against a pinned SHA-256, so the tunnel button fails without it.                                                                                           |
| The sandbox app you plan to use still authenticates                         | Open [Settings → Sandbox](http://localhost:2999/dashboard/settings?tab=sandbox) and press **Test credentials**. It runs an uncached token exchange and explains a refusal in plain words.                                         |
| Transaction Search is enabled on that sandbox app                           | It is opt-in at developer.paypal.com. Without it **Sync sandbox data** returns no payment rows and the Payments page looks broken.                                                                                                |
| You know the sandbox personal account's password                            | PayPal has no API for listing sandbox accounts. Set or read it under Testing Tools in the developer portal before you are on a call. [Accounts](http://localhost:2999/dashboard/accounts) links straight there.                   |

## Part A: setup from a cold clone

The repository is private, so the clone needs a GitHub account the maintainer has given access to.

```bash
git clone https://github.com/eddiejaoude/paypal-dev-studio.git paypal-emulator
cd paypal-emulator
nvm use
npm install
npm run tunnel:install                    # only for the sandbox half
printf 'PAYPAL_EMULATOR_FORWARD_URL=http://127.0.0.1:2998/api/webhooks/paypal\n' > .env.local
npm run dev
```

PayPal Emulator serves [localhost:2999](http://localhost:2999). The first run lands on the four-step wizard at [/setup](http://localhost:2999/setup), because PayPal Emulator holds no credentials until it is given some. Click **Start offline instead**, which every step carries until a sandbox is connected. No PayPal account, and no credentials in the environment: PayPal Emulator reads none from there at all.

Second terminal:

```bash
cd examples/nextjs-checkout
npm ci
npm run dev
```

The storefront serves [127.0.0.1:2998](http://127.0.0.1:2998) and needs no environment file offline. Its defaults are PayPal Emulator's recording proxy at `http://127.0.0.1:2999/api/paypal`, the emulator's documented `paypal-emulator-mock` credential pair, and `http://127.0.0.1:2998` as the origin the buyer is returned to.

Say why the storefront exists while it boots: separate Next.js application, own `package.json`, own lockfile, own configuration, imports nothing from PayPal Emulator. It knows one base URL and nothing about which backend answers it.

## Part B: the offline demo

1. **Point an app at PayPal Emulator.** [Connect](http://localhost:2999/dashboard/connect) prints the three environment lines an integration needs. One base URL, no account, no internet.
2. **Buy something.** In the storefront, press **Continue to PayPal** on the $48.00 item. That server action mints a token with `POST /v1/oauth2/token`, creates the order with `POST /v2/checkout/orders` under a per-attempt `PayPal-Request-Id`, stores the order id in an `httpOnly` cookie, and redirects to the order's own approve link.
3. **Approve as the buyer.** PayPal Emulator's local buyer page offers **Approve payment** and **Cancel and return**. Mention that canceling lands on the storefront's `cancel_url`, the branch most integrations never rehearse.
4. **Capture.** Back on the storefront the capture button appears only for an `APPROVED` order whose id matches the cookie. Press **Capture payment**. The success page names the capture reference.
5. **Show the exchange in PayPal Emulator.**
   - [API Requests](http://localhost:2999/dashboard/requests): every call with method, path, status, latency and both bodies. Credentials are forwarded but masked on the way in, never stored.
   - [Payments](http://localhost:2999/dashboard/payments): the order and its timeline.
   - [Webhooks](http://localhost:2999/dashboard/webhooks): `PAYMENT.CAPTURE.COMPLETED` with "received", "verified", "forwarded" and "processed" tracked as four independent states, plus the **Handler Coverage** report. Each gap links to the Test Lab preseeded with that event type.
6. **Pick two of these, not five.**
   - **Failure simulation.** Change `PRODUCT.amountMinor` in `examples/nextjs-checkout/src/lib/product.ts` from `4800` to `4819`. The `.19` cents make every capture fail `422 INSTRUMENT_DECLINED`, and the storefront surfaces it as an error the buyer can act on. `4829` rate-limits the first attempt and succeeds on the retry.
   - **Real signature verification, offline.** `curl -X POST http://127.0.0.1:2998/api/webhooks/paypal -d '{}'` answers `401` with "Required PayPal signature headers are missing." Emulator deliveries are signed `SHA256withRSA` over PayPal's documented string with a per-install key, so PayPal's official verification snippet passes unmodified and fails the moment anything is tampered with.
   - **Journeys.** [Test Lab](http://localhost:2999/dashboard/sandbox) → **Scripted scenarios** → **Show** → **Run** on "A subscriber's first quarter". Six correctly ordered webhooks arrive at the handler. Emulator only.

Name the rest in one sentence and move on: catalog as code, disputes, cassettes, the MCP server.

## Part C: switching to the real sandbox

Two independent flips. PayPal Emulator first, then the storefront.

### PayPal Emulator side

1. **Store a sandbox app.** Header **+** opens "Add a sandbox app": name, client id, secret. PayPal Emulator exchanges the pair against PayPal's sandbox before storing anything, so a credential copied from the Live tab is refused there and then instead of failing hours later. Secrets go to `.paypal-emulator/state.json`, never to `.env.local`.
2. **Move the API target.** Sidebar foot: **API target**, reading **Local emulator**, with **Switch to the PayPal sandbox** under it. The header sync menu offers **Switch to PayPal sandbox & sync**, which switches and runs the first sync in one click. A toast offers **Undo**.
3. **Do not set `PAYPAL_EMULATOR_OFFLINE=1`** for a demo you intend to switch during. It pins the emulator and locks that control, and the UI prints the reason.
4. **Sync.** A freshly switched sandbox has empty pages, because each sandbox app owns its own database file and sample rows belong to the emulator. Use **Sync sandbox data** in the sync menu.
5. **Choose a webhook path.** Header **Enable tunnel** starts a Cloudflare Quick Tunnel and auto-registers it as a webhook endpoint on the app. Behind a firewall, the chevron beside it offers **Poll PayPal (no tunnel)**, which needs the sandbox target and a stored app, and refuses to start on the emulator.

Only the first-run wizard's add also moves the API target. A later add stores and selects the app and leaves the target alone, so adding credentials never reroutes a running demo.

### Storefront side: exactly three changes

```env
# examples/nextjs-checkout/.env.local
PAYPAL_API_BASE=                  # leave blank. It must stay loopback.
PAYPAL_CLIENT_ID=<sandbox client id>
PAYPAL_CLIENT_SECRET=<sandbox secret>
PAYPAL_WEBHOOK_ID=<the webhook id on the Webhooks page>
```

Restart `npm run dev` afterwards: the environment, the cached bearer token and the checkout cookie key are all process-local.

Why each one:

- **The base URL does not change, and cannot.** `examples/nextjs-checkout/src/lib/paypal.ts` refuses any `PAYPAL_API_BASE` that is not loopback HTTP with the message "Production PayPal access is not supported by this demo." The storefront keeps calling `http://127.0.0.1:2999/api/paypal`, and the recording proxy follows PayPal Emulator's own target: emulator before the switch, PayPal's sandbox after it. Nothing in the storefront knows which one answered, which is the property the proxy exists to give an application.
- **Credentials become yours.** `paypal-emulator-mock` authenticates against the emulator only. The proxy relays the `Authorization` header verbatim and never substitutes the selected app's, so the storefront has to send a real pair. Use the same app as the selected profile: `verify-webhook-signature` only recognizes a webhook id owned by the app whose token asks about it.
- **`PAYPAL_WEBHOOK_ID` becomes mandatory.** PayPal Emulator attaches `x-paypal-emulator-webhook-id` to a forwarded delivery only when the source delivery carried one. An emulator delivery does, a real PayPal delivery does not, so without the variable every forwarded sandbox delivery is rejected with "Required PayPal signature headers are missing." Read the id off the Webhooks page after the tunnel registers.

Nothing else changes. The create-order call still uses the deprecated top-level `application_context`, which sandbox honors, as a narrow PayPal Emulator compatibility exception recorded in the [example's docs page](http://localhost:2999/docs/examples/nextjs-checkout). The approval-link allowlist in the same file already accepts `https://www.sandbox.paypal.com`, and refuses a live `www.paypal.com` link.

## Part D: the sandbox demo

1. The sidebar now reads **API target: PayPal sandbox**, and the Test Lab's target card turns green, the color the sandbox wears everywhere in PayPal Emulator, and states that calls go to PayPal with your credentials and that no real money moves.
2. **Enable tunnel**, and the header chip settles on **Tunnel active**. Quick Tunnel URLs are ephemeral, so PayPal Emulator re-registers the fresh URL on the same webhook id after every restart.
3. Buy the same item again. Same code, same base URL. This time the redirect goes to PayPal's own sandbox checkout, where the buyer signs in with the sandbox personal account.
4. Capture in the storefront, then open [API Requests](http://localhost:2999/dashboard/requests). The same four calls, now against PayPal, with PayPal's `debug_id` on anything that failed.
5. On [Payments](http://localhost:2999/dashboard/payments) the order appears immediately, marked as one PayPal Emulator observed rather than one PayPal has reported, and stays out of the Overview figures until Transaction Search publishes it. That distinction is a feature, not a lag: it is why an order your app just created is inspectable hours before reporting catches up.
6. On [Webhooks](http://localhost:2999/dashboard/webhooks) the delivery arrives through the tunnel, is verified with PayPal's own API, and is then forwarded. Show that PayPal Emulator fails closed: a delivery whose verification fails is stored and shown with its reason and never forwarded, and "Blocked" is counted apart from handler failures.
7. Close on the Test Lab. The emulator-only tools are gone, replaced by PayPal's test cards and the `CCREJECT-*` rejection triggers. Same page, aware of its target. And there is no live mode to demo away from: `PAYPAL_ENVIRONMENT=live`, or `PAYPAL_EMULATOR_ALLOW_LIVE` set to anything at all, refuses to start.

## Known gotchas

- **Restarting the storefront mid-checkout** invalidates the in-flight order: the checkout cookie is signed with a per-process key, so the capture step reports that the checkout does not belong to this browser session. Start the purchase again.
- **Magic amounts are emulator-only.** Do not script `4819` or `4829` for the sandbox half, where they behave like any other amount.
- **The buyer approval surface differs by target.** Offline it is PayPal Emulator's own page on port 2999. On the sandbox it is PayPal's hosted checkout, so have the personal account's password to hand.
- **Both halves keep the storefront on `127.0.0.1:2998`.** The order carries return and cancel URLs naming that origin, so a different port breaks the return leg.
- **The demo loads no PayPal browser SDK.** That SDK validates order ids against paypal.com, which an emulator-created id cannot satisfy, so the flow follows the approval URL Orders v2 returns instead.
