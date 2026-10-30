# Next.js login example

A small app, Juniper Notes, that adds Log in with PayPal to a separate Next.js application with [Better Auth](https://www.better-auth.com/docs/plugins/generic-oauth) 1.7.14. It signs in against PayPal Emulator's mock Log in with PayPal provider, offline, and switches to PayPal's sandbox by changing configuration, not code.

This project is deliberately independent from the parent PayPal Emulator application. It has its own dependencies, lockfile, configuration, source, and validation commands. It imports nothing from the parent repository.

Better Auth owns the users and sessions. They live in a SQLite file per PayPal target under `.data/` (Node's built-in `node:sqlite`, so nothing native is installed), and a sandbox account never meets a synthetic identity in one user table.

## Run the example

Two terminals, from a cold clone. Install PayPal Emulator's dependencies once with `npm ci` at the repository root.

### Register the example in PayPal Emulator

PayPal Emulator answers Log in with PayPal only for the apps you register, in `PAYPAL_EMULATOR_LOGIN_CLIENTS`: a JSON array of clients, each with its id, its secret, and the exact redirect URIs it may return to. This example's entry is its documented demo client and its callback:

```json
[
  {
    "client_id": "nextjs-login-demo",
    "client_secret": "nextjs-login-demo-secret",
    "redirect_uris": ["http://127.0.0.1:2997/api/auth/callback/paypal"]
  }
]
```

The demo pair is not a secret: PayPal Emulator answers it only after you register it, and only on loopback. Redirect URIs are compared as exact strings, so `localhost` and `127.0.0.1` are different URIs. If you change the example's origin with `BETTER_AUTH_URL`, register the new callback, which is that origin followed by `/api/auth/callback/paypal`.

### Start PayPal Emulator

From the repository root:

```bash
PAYPAL_EMULATOR_OFFLINE=1 \
PAYPAL_EMULATOR_LOGIN_CLIENTS='[{"client_id":"nextjs-login-demo","client_secret":"nextjs-login-demo-secret","redirect_uris":["http://127.0.0.1:2997/api/auth/callback/paypal"]}]' \
npm run dev
```

PayPal Emulator opens at [http://127.0.0.1:2999](http://127.0.0.1:2999). Its mock sign-in is offline only: on the sandbox target its consent page explains that and sends nothing to your app.

### Start the example

From this directory:

```bash
npm ci
npm run dev
```

The example opens at [http://127.0.0.1:2997](http://127.0.0.1:2997). Open it on `127.0.0.1`, not `localhost`: Better Auth accepts requests from its configured origin only.

The offline defaults need no environment file. Copy `.env.example` to `.env.local` only to change the target, the PayPal Emulator address, the app origin, the credentials, or the data directory. Never commit `.env.local`.

`npm run dev` signs Better Auth's cookies with its development default secret. `npm run start` is a production server and refuses to boot without `BETTER_AUTH_SECRET`; generate one with `openssl rand -base64 32`.

`npm run start` also turns on Better Auth's rate limit, which allows 3 sign-in attempts per 10 seconds from one client. A fourth is refused, and the page says to wait about 10 seconds before trying again. `npm run dev` has no rate limit.

The first request creates the user tables in the SQLite file, before Better Auth starts, so a fresh `.data/` needs no migrate command.

## Try the flow

1. Select **Log in with PayPal**.
2. PayPal Emulator's consent page lists three synthetic identities. Choose one and select **Share identity and continue**, or select **Deny and return to app**.
3. Back in the example, the page shows the name, email and PayPal id PayPal Emulator shared. **Log out** ends the session.
4. Sign in again as the same identity and you are the same user. A different identity is a different user.
5. Open PayPal Emulator's **API Requests** screen to inspect the token exchange and user-info call: the example sends both through the recording proxy at `/api/paypal`.

A denied consent, or a sign-in that could not finish, returns you to the signed-out page with a message that says what happened, and the **Log in with PayPal** button is right there to try again.

The synthetic identities are for development only. They are not PayPal accounts and prove no PayPal account ownership, so the example never links a PayPal identity to an existing user by email (`accountLinking` is off in `src/lib/auth.ts`).

## Switch to PayPal sandbox

Everything that differs between the two targets is in `src/lib/paypal-login.ts`, and `PAYPAL_LOGIN_TARGET` selects one. Restart the example after changing it.

| Setting               | PayPal Emulator (default)                                             | PayPal sandbox                                                                                                                            |
| --------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `PAYPAL_LOGIN_TARGET` | `emulator`, or blank                                                  | `sandbox`                                                                                                                                 |
| Authorization URL     | `http://127.0.0.1:2999/connect`                                       | `https://www.sandbox.paypal.com/connect`                                                                                                  |
| Token URL             | `http://127.0.0.1:2999/api/paypal/v1/oauth2/token`                    | `https://api-m.sandbox.paypal.com/v1/oauth2/token`                                                                                        |
| User-info URL         | `http://127.0.0.1:2999/api/paypal/v1/identity/openidconnect/userinfo` | `https://api-m.sandbox.paypal.com/v1/identity/openidconnect/userinfo`                                                                     |
| Client id and secret  | Blank uses `nextjs-login-demo` and `nextjs-login-demo-secret`         | `PAYPAL_CLIENT_ID` and `PAYPAL_CLIENT_SECRET` from your sandbox app. Required: the sandbox target refuses to start without them           |
| Callback (return URL) | Registered in `PAYPAL_EMULATOR_LOGIN_CLIENTS`                         | Registered on your sandbox app in the PayPal developer dashboard                                                                          |
| Scopes                | `openid profile email`                                                | `openid profile email`, each also enabled on your sandbox app                                                                             |
| PKCE                  | S256, accepted                                                        | S256 is sent; whether the sandbox accepts it is not verified. If it refuses the challenge, set `pkce: false` in `src/lib/paypal-login.ts` |

`PAYPAL_EMULATOR_URL` moves the three emulator URLs together, and has to be a loopback `http` address.

Credentials alone are not enough. In the [PayPal developer dashboard](https://developer.paypal.com/dashboard/applications/sandbox), open your sandbox app, turn on Log in with PayPal, add this app's callback as a return URL, and choose the information the app requests so that it covers the three scopes, as PayPal's [integration guide](https://developer.paypal.com/log-in/build/) describes. Then sign in with a sandbox personal account from the same dashboard. A sandbox sign-in has not yet been run end to end with this example.

## Which PayPal field identifies the user

PayPal's [Identity v1 schema](https://developer.paypal.com/api/identity/v1/) lists two identifiers in the user-info response, `user_id` and `sub`, and does not say which one PayPal's sandbox returns or whether they are equal. That is not verified yet: see [issue #1172](https://github.com/eddiejaoude/paypal-emulator/issues/1172). PayPal Emulator returns both, with the same value.

This example keys each account on `user_id` (`paypalSubject` in `src/lib/paypal-login.ts`, passed to Better Auth as `accountSubject`) and refuses a profile without it rather than falling back to `sub`, because switching fields would give a returning user a second account. If #1172 shows the sandbox returns only `sub`, change that one function before any real user signs in.

## Validate independently

```bash
npm run format:check
npm run lint
npm run typecheck
npm run build
npm run test
```

`npm run test` runs the unit tests and then the end-to-end suite. The end-to-end suite needs PayPal Emulator's dependencies installed at the repository root (`npm ci` there): it builds and starts the real PayPal Emulator from the root on port 4997 with this example's client registered, starts the example on port 4996, and keeps both servers' data under `.data-test/`. Both servers run with every connection off this machine refused, and the browser is held to loopback too, so the suite proves the sign-in needs no network. No auth response is mocked and no session is injected.

The suite signs in several times within a few seconds, faster than the production rate limit allows, so it starts the example with `LOGIN_DISABLE_RATE_LIMIT=1`. That variable is a test seam: leave it unset for anything a person signs in to.

`npm run dev` and `npm run start` both bind to `127.0.0.1:2997`.
