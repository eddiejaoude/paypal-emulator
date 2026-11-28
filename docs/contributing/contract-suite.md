# PayPal sandbox contract suite: the reference

The detail behind
[PayPal sandbox contract suite](../../CONTRIBUTING.md#paypal-sandbox-contract-suite)
in CONTRIBUTING.md: what keeps a run safe, what it leaves in the sandbox
account, how it covers the money path without a buyer, and how to read a
drift failure. Setup, the required flag and the report stay in
CONTRIBUTING.md.

## Contents

- [Cost and safety](#cost-and-safety)
- [What a run leaves in the sandbox account](#what-a-run-leaves-in-the-sandbox-account)
- [The money path](#the-money-path)
- [Reading a drift failure](#reading-a-drift-failure)

## Cost and safety

- **Sandbox only.** The API base is hard-coded to
  `https://api-m.sandbox.paypal.com`. `PAYPAL_CONTRACT_API_BASE` exists for a
  local proxy and accepts nothing but a sandbox host: anything else throws in
  configuration resolution, **before any request is made**
  (`tests/unit/contract-config.test.ts` proves it with `fetch` stubbed to
  fail). Nothing about that is special to the suite: PayPal Emulator itself refuses to
  boot when live intent is declared (`PAYPAL_ENVIRONMENT=live`, or
  `PAYPAL_EMULATOR_ALLOW_LIVE` set to anything at all), so a shell that could aim the
  suite at live could not have started PayPal Emulator either.
- A sandbox client id and a live one are indistinguishable by inspection:
  both are opaque 80-character strings, so the **host** is the guard.
  Credentials from the live tab of the developer dashboard, sent to the
  sandbox host, earn a 401 and move nothing.
- **Credentials are never printed.** Everything the suite prints goes through
  `tests/contract/support/redact.ts`, which composes PayPal Emulator's two existing
  gates: `lib/redact.ts` (credentials, by key) and `lib/scrub.ts` (secrets and
  payer identity, by shape). `tests/unit/contract-redaction.test.ts` plants
  real-shaped tokens, card numbers, emails and addresses and asserts none of
  them reach the output.
- **Sandbox money only.** Every capture a run makes is paid with a sandbox
  test card and refunded in full in the same run: the card create's capture
  by two steps, a part and then the rest (and again in cleanup if the run
  stopped first), and the captures of two card authorizations, one whole and
  one in two parts, in cleanup. Two more card authorizations are voided.
  Nothing is paid out, and no sandbox call moves real money.
- **Local state is guarded, not trusted.** The runner loads the same policy
  the offline suites do: `tests/setup.ts` plus the anchored guard aliases in
  `vitest.contract.config.mts`. A contract file that reaches the developer's
  real `.paypal-emulator` is refused by name, rather than reading the credential
  profiles `state.json` holds in plaintext (#304). The suite's own
  `tempDataDir("contract", …)` used to be the only thing keeping it away, and
  a convention is not a guard.
  `tests/contract/data-dir-guards.contract.ts` provokes all three guards,
  needs no credentials, and fails when one is present but inert;
  `tests/unit/contract-suite-isolation.test.ts` fails when this runner's
  guard list drifts from `vitest.config.mts`.
- **No schedule.** Manual dispatch only, one run at a time.

## What a run leaves in the sandbox account

Every resource is named `emulator-contract-<runid>-…` and every
`PayPal-Request-Id` carries the same run id.

| Resource          | Cleanup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Webhook endpoint  | **Deleted** (`DELETE /v1/notifications/webhooks/{id}`). PayPal caps an app at ten, so this one matters.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Billing plan      | **Deactivated**, because PayPal has no plan delete.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Subscription      | Cancelled if it ever became ACTIVE; PayPal refuses to cancel an `APPROVAL_PENDING` one, so it stays until PayPal expires it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Catalog product   | **Cannot be removed.** Catalog Products v1 publishes no `DELETE`, so products accumulate (one per run, recognizable by the name prefix). This is the reason for a throwaway account.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Orders (10)       | **No cleanup API.** Each run leaves five orders the buyer never approved: four in `CREATED` (one CAPTURE, one AUTHORIZE, one CAPTURE created with a lower-case currency code, and one CAPTURE created with no `Prefer` header) and one CAPTURE naming `payment_source.paypal`, in `PAYER_ACTION_REQUIRED`; Orders v2 publishes no delete, and an unapproved order simply expires on its own. The sixth is the card order: captured, given one tracker that the run cancels, and refunded in full. The last four are card AUTHORIZE orders: two authorizations are captured, one whole and one in two parts, and those captures refunded in cleanup, and the other two are voided. |
| Draft invoice (4) | **Deleted** (`DELETE /v2/invoicing/invoices/{id}`). Each carries the run's name in `detail.note`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Cleanup runs in `afterAll`, newest first, and never throws: anything it could
not undo is printed as a warning instead of masking the failure you are
reading.

## The money path

Sandbox has no headless buyer approval, but a CAPTURE order that names a card
`payment_source` captures in its create call and answers `201 COMPLETED` with
the capture inside. The Orders v2 scenario follows that capture: it reads the
order and the capture back, refuses a second capture
(`422 ORDER_ALREADY_CAPTURED`), adds a tracker, patches and cancels it,
refuses two refunds on their decimals (JPY `"10.5"` is
`422 DECIMALS_NOT_SUPPORTED`, USD `"10.000"` is `422 DECIMAL_PRECISION`),
refunds a part of the capture and then the rest, reads the refund, and
refuses a second refund (`422 CAPTURE_FULLY_REFUNDED`).

An AUTHORIZE order that names a card authorizes in its create call the same
way, answering `201 COMPLETED` with a `CREATED` authorization inside. The
scenario refuses the `/authorize` PayPal's
[card testing page](https://developer.paypal.com/tools/sandbox/card-testing/#authorize-payment)
tells an integration to send next (`422 ORDER_ALREADY_AUTHORIZED`), reads the
authorization and captures it, then authorizes a second order and voids that
authorization, because a captured one cannot be voided.

The card is `4012888888881881`, a Visa from PayPal's
[sandbox test card list](https://developer.paypal.com/tools/sandbox/card-testing/#test-card-numbers),
expiry `2030-12`, with a US billing address (`CONTRACT_CARD` in
`tests/contract/support/scenarios.ts`). It is the first approved card in
`lib/test-cards.ts`, so the emulator treats it as a plain card: no 3D Secure
case and no rejection trigger.

Checked on **2026-10-01** against the contract app. Three card creates for
#433 and the requests sent by hand for #624 (a capture, a refund, a card
authorize, an authorization capture and a void) used `4111111111111111`, which
PayPal does not list; six runs of the scenario followed, the last four with the
card above. Sandbox captured, refunded, authorized and voided as asked every
time. Checked again on **2026-10-02** for #691 with the card above: the
authorization steps, and by hand a card carrying the `CCREJECT-REFUSED`
trigger, whose authorization sandbox answers `DENIED`.

What that does not settle is why. The API answers the same whether Advanced
Credit and Debit Card is enabled on the app or sandbox accepts a card without
it, and the app's dashboard settings were not read when it was checked. A
contributor's own throwaway app that refuses the card stops the scenario at
"create a CAPTURE order paid with a card"; enabling Advanced Credit and Debit
Card on the app in the developer dashboard is the first thing to try.

## Reading a drift failure

A failure names the surface, the field and both values, and prints both bodies
with ids, timestamps and hrefs normalized:

```text
Emulator drift — Orders v2 → create a CAPTURE order
  status
    sandbox : 201
    emulator: 200
```

Only five projected fields are compared: status, the response's key PATHS
(recursive: `purchase_units[].amount.currency_code`, arrays collapsed to `[]`
and their elements unioned), `error.name`,
the `details[].field`/`issue` set and the `links[].rel`/`method` set, because
those are what an integration branches on. Ids, timestamps, amounts and hrefs
differ by construction and are normalized, not compared.

The two list steps are the exception: sandbox returns every plan and endpoint
the account holds, so those steps narrow the comparison (`compareSubject`) to
the resource the run itself created and compare that at full depth. The
envelope (`plans[]`, `webhooks[]`) is asserted by the step on both surfaces.

Two ways to answer one:

1. **Fix the emulator** so it answers what PayPal answers. That is the point
   of the suite, and "Emulator fidelity is the product" under
   [Guidelines](../../CONTRIBUTING.md#guidelines) in CONTRIBUTING.md.
2. **Record it**, when the difference is deliberate: add a `knownDrift` entry
   for the step in `lib/emulator/known-drift.ts` (the step reads it back with
   `knownDriftFor`), or `sandboxOnly` on the step when the emulator serves no
   such call at all. An entry carries the field, its `sandbox` and `emulator`
   lines copied verbatim from the run's output, and the reason. It matches
   only that difference: if either surface's answer on that field changes,
   the run fails and prints the recorded lines beside the new ones, so an
   entry never absorbs a difference nobody has looked at. A `knownDrift` entry
   and a `sandboxOnly` skip are both printed on every run, so a recorded
   difference stays visible instead of disappearing. The entries live under
   `lib/` because the dashboard's sandbox comparison (API Requests, Compare
   with the emulator) classifies a developer's own recordings with them, and
   a second copy would disagree with the suite.
