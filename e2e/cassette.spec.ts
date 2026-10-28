import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";
import { CASSETTE_REPLAY_PORT } from "./support/ports";
import { settingsUrl } from "./support/settings";
import type { CassetteMode } from "@/lib/cassette";
import { MODE_CONTROL_LABEL, MODE_LABEL } from "@/lib/mode-copy";
import { at, key } from "@/tests/support/at";

/**
 * Cassette record & replay (#44).
 *
 * The acceptance criterion is a round trip across TWO PayPal Emulator instances, which is why
 * this spec drives both: a sandbox-mode server records a create → capture →
 * refund session (plus the token exchange, so redaction-on-write is proven on
 * real credentials-bearing traffic) against the fake PayPal, the cassette file
 * is copied into an offline PayPal Emulator's data dir exactly as a developer would
 * commit it, and that PayPal Emulator replays it byte-for-byte with no PayPal in reach.
 *
 * Serial: every step is the next one's precondition.
 *
 * Cassette record & replay is on the Settings page's Testing tab, on both
 * PayPal Emulator instances — the tab has to be named, or the radio group is not mounted.
 *
 * @action updateCassetteMode
 * @action updateCassetteStrict
 * @action removeCassette
 */

test.describe.configure({ mode: "serial" });

/** The two servers' data dirs (e2e/support/data-dirs.mjs), relative to the repo. */
const RECORD_DIR = E2E_DATA_DIRS["cassette-record"];
const REPLAY_DIR = E2E_DATA_DIRS["cassette-replay"];

const REPLAY_URL = `http://localhost:${CASSETTE_REPLAY_PORT}`;

/** A recorded answer, as the spec captured it during the sandbox phase. */
interface Answer {
  status: number;
  body: string;
  contentType: string | null;
}
/** The fake's capture answer, as far as this spec reads it. */
interface CapturedOrder {
  purchase_units: [{ payments: { captures: [{ id: string }] } }];
}

const recorded: Record<string, Answer> = {};
let orderId = "";
let captureId = "";
let cassetteName = "";

async function answer(
  request: APIRequestContext,
  method: "GET" | "POST",
  url: string,
  options: { data?: string; contentType?: string; token?: string } = {},
): Promise<Answer & { cassette: string | null }> {
  const res = await request.fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${options.token ?? "e2e-cassette-token"}`,
      ...(options.contentType ? { "content-type": options.contentType } : {}),
    },
    ...(options.data === undefined ? {} : { data: options.data }),
  });
  return {
    status: res.status(),
    body: await res.text(),
    contentType: res.headers()["content-type"] ?? null,
    cassette: res.headers()["x-paypal-emulator-cassette"] ?? null,
  };
}

/**
 * Wait for the server to answer a cassette mode pick, registered BEFORE the
 * pick that fires it. Resolves once updateCassetteMode has answered 200.
 *
 * Answered is not accepted: a refusal answers 200 too (`fail(...)` in
 * app/actions/cassette.ts is a returned result, not a throw), and the panel
 * then rolls the radio back. So every caller still checks the pick was
 * accepted: the group enabled again with the picked radio checked, or for
 * Record the `Recording to` line, which settings-cassette.tsx renders only
 * once `onSuccess` has set the open session. That check, after this answer,
 * is what proves the mode is stored.
 *
 * The radio is checked optimistically, so neither checked nor a re-enabled
 * group on its own proves the action ran: a click that lands before React
 * owns the page checks the native radio and fires no updateCassetteMode at
 * all, and then nothing is ever disabled for an "enabled again" wait to wait
 * on. The proof the action ran is its own answer, which Next sends only
 * after the action has run (executeActionAndPrepareForRender in next/dist/
 * server/app-render/action-handler.js awaits it before rendering the reply).
 * Same method as e2e/search.spec.ts `paletteAction` (#398): the POST is
 * identified by `next-action` on the page's own path, narrowed here to the
 * one whose argument is this mode, so no other action on the page can
 * satisfy it.
 * Without it, the serial tests after a pick fire proxied calls at a PayPal Emulator
 * still in the previous mode and report "create was not served from the
 * cassette" with no hint of why (#477, #499).
 */
function modeAnswered(page: Page, mode: CassetteMode) {
  const { pathname } = new URL(page.url());
  const argument = JSON.stringify(mode);
  const answered = page.waitForResponse(
    (response) => {
      const request = response.request();
      return (
        new URL(response.url()).pathname === pathname &&
        request.method() === "POST" &&
        request.headers()["next-action"] !== undefined &&
        (request.postData() ?? "").includes(argument)
      );
    },
    { timeout: 15_000 },
  );
  return async (): Promise<void> => {
    // waitForResponse rejects on its own timeout with Playwright's generic
    // "waiting for event \"response\"", which names neither the action nor
    // the mode. Both failures this waiter exists to catch (a pick swallowed
    // before hydration, or React encoding the argument differently) land
    // here, so name them. Caught at the await, not at registration, so the
    // registration stays a bare waitForResponse, as `paletteAction` in
    // e2e/search.spec.ts has it.
    const response = await answered.catch((error: unknown) => {
      throw new Error(
        `updateCassetteMode(${argument}) was not answered within 15s: no next-action POST on ${pathname} carried that argument`,
        { cause: error },
      );
    });
    expect(
      response.status(),
      `updateCassetteMode(${argument}) did not answer 200`,
    ).toBe(200);
  };
}

/** The radio labels settings-cassette.tsx renders, and the mode each picks. */
const MODE_OF_LABEL = {
  Off: "off",
  Record: "record",
  Replay: "replay",
} as const satisfies Record<string, CassetteMode>;

/**
 * Pick a cassette mode on a Settings page that is already open, and return
 * once the server has answered the pick (modeAnswered above). The caller
 * still checks the pick was accepted rather than rolled back.
 *
 * `data-hydrated` on the header's search trigger first, because a pick
 * swallowed before hydration would otherwise surface only as that waiter's
 * timeout (e2e/payment-actions.spec.ts and e2e/settings-tabs.spec.ts gate on
 * the same attribute).
 */
async function chooseMode(
  page: Page,
  label: keyof typeof MODE_OF_LABEL,
): Promise<void> {
  await expect(page.getByRole("button", { name: /Search/ })).toHaveAttribute(
    "data-hydrated",
    "true",
  );
  const answered = modeAnswered(page, MODE_OF_LABEL[label]);
  await page
    .getByRole("radio", { name: new RegExp(`^${label}`) })
    .check({ force: true });
  await answered();
}

/**
 * A token the EMULATOR accepts, minted straight at /api/mock so the exchange
 * never touches the proxy. Needed only for the fall-through call: a cassette
 * hit is served before any auth check, but a miss lands on the emulator, which
 * checks the bearer like PayPal does.
 */
async function emulatorToken(request: APIRequestContext): Promise<string> {
  const res = await request.post(`${REPLAY_URL}/api/mock/v1/oauth2/token`, {
    headers: {
      authorization: `Basic ${Buffer.from("e2e-client:e2e-secret").toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    data: "grant_type=client_credentials",
  });
  const token = JSON.parse(await res.text()) as { access_token: string };
  return token.access_token;
}

function cassetteFiles(dir: string): string[] {
  return readdirSync(join(dir, "cassettes")).filter((f) => f.endsWith(".json"));
}

test.describe("Recording a sandbox session", () => {
  test("switching to Record opens a cassette", async ({ page }) => {
    await page.goto(settingsUrl("testing"));
    const section = page.getByRole("group", { name: "Cassette mode" });
    await expect(section).toBeVisible();

    // Sandbox mode, so Replay is the unavailable one — and says why. The
    // hint is composed from lib/mode-copy, the same way the component builds
    // it, so #298's rename of the modes after their API target cannot leave
    // a hand-copied sentence behind here again.
    await expect(page.getByRole("radio", { name: /^Replay/ })).toBeDisabled();
    await expect(section).toContainText(
      `Set ${MODE_CONTROL_LABEL} to ${MODE_LABEL.offline} to replay.`,
    );

    await chooseMode(page, "Record");
    await expect(page.getByText(/Recording to/)).toContainText(".json");
  });

  test("records the money path and the token exchange", async ({ request }) => {
    const token = await answer(request, "POST", "/api/paypal/v1/oauth2/token", {
      data: "grant_type=client_credentials",
      contentType: "application/x-www-form-urlencoded",
    });
    expect(token.status).toBe(200);
    expect(token.cassette).toBe("recorded");

    const create = await answer(
      request,
      "POST",
      "/api/paypal/v2/checkout/orders",
      {
        data: JSON.stringify({
          intent: "CAPTURE",
          purchase_units: [
            { amount: { currency_code: "USD", value: "42.00" } },
          ],
        }),
        contentType: "application/json",
      },
    );
    expect(create.status).toBe(201);
    expect(create.cassette).toBe("recorded");
    // The fake's canned answers, whose shape this spec pins itself.
    const created = JSON.parse(create.body) as { id: string };
    orderId = created.id;
    expect(orderId).toMatch(/^ORD-FAKE-/);

    const capture = await answer(
      request,
      "POST",
      `/api/paypal/v2/checkout/orders/${orderId}/capture`,
      { data: "{}", contentType: "application/json" },
    );
    expect(capture.status).toBe(201);
    const captured = JSON.parse(capture.body) as CapturedOrder;
    captureId = captured.purchase_units[0].payments.captures[0].id;

    const refund = await answer(
      request,
      "POST",
      `/api/paypal/v2/payments/captures/${captureId}/refund`,
      {
        data: JSON.stringify({
          amount: { currency_code: "USD", value: "42.00" },
        }),
        contentType: "application/json",
      },
    );
    expect(refund.status).toBe(201);

    recorded.create = create;
    recorded.capture = capture;
    recorded.refund = refund;
  });

  test("the cassette on disk holds the session with credentials masked", async () => {
    const files = cassetteFiles(RECORD_DIR);
    expect(files).toHaveLength(1);
    cassetteName = at(files, 0);
    const raw = readFileSync(
      join(RECORD_DIR, "cassettes", cassetteName),
      "utf8",
    );

    // The minted token never reaches disk — redactForStorage runs before the
    // write, and the key is computed from those same redacted bytes.
    expect(raw).not.toContain("FAKE-TOKEN");
    expect(raw).toContain("••••••••");

    const file = JSON.parse(raw) as {
      version: number;
      environment: string;
      entries: Array<{
        key: string;
        method: string;
        path: string;
        status: number;
      }>;
    };
    expect(file.version).toBe(1);
    expect(file.environment).toBe("sandbox");
    expect(file.entries.map((e) => `${e.method} ${e.path}`)).toEqual([
      "POST /v1/oauth2/token",
      "POST /v2/checkout/orders",
      `POST /v2/checkout/orders/${orderId}/capture`,
      `POST /v2/payments/captures/${captureId}/refund`,
    ]);
    // The key carries the normalised body, so a cassette is greppable.
    expect(
      file.entries.find((e) => e.path === "/v2/checkout/orders")?.key,
    ).toBe(
      'POST /v2/checkout/orders {"intent":"CAPTURE","purchase_units":' +
        '[{"amount":{"currency_code":"USD","value":"42.00"}}]}',
    );
  });

  test("switching to Off closes the session", async ({ page }) => {
    await page.goto(settingsUrl("testing"));
    const offRadio = page.getByRole("radio", { name: /^Off/ });
    await chooseMode(page, "Off");
    await expect(offRadio).toBeEnabled();
    await expect(offRadio).toBeChecked();
    await expect(page.getByText(/Recording to/)).toHaveCount(0);
    await expect(page.getByText(cassetteName)).toBeVisible();
  });
});

test.describe("Replaying it offline", () => {
  test("the cassette copies into the offline PayPal Emulator and replay turns on", async ({
    page,
  }) => {
    // A cassette is a file: moving one between PayPal Emulator instances (or committing it) is
    // the whole point, so the spec moves it the way a developer would.
    mkdirSync(join(REPLAY_DIR, "cassettes"), { recursive: true });
    copyFileSync(
      join(RECORD_DIR, "cassettes", cassetteName),
      join(REPLAY_DIR, "cassettes", cassetteName),
    );

    await page.goto(`${REPLAY_URL}${settingsUrl("testing")}`);
    // Offline, so Record is the unavailable one.
    await expect(page.getByRole("radio", { name: /^Record/ })).toBeDisabled();
    await expect(page.getByText("4 exchanges")).toBeVisible();
    const replayRadio = page.getByRole("radio", { name: /^Replay/ });
    // chooseMode returns once updateCassetteMode has answered. A refusal
    // answers 200 too, and the panel then puts the previous mode back once
    // the group re-enables, so enabled and still checked is what proves the
    // pick was accepted: together they mean the mode is stored before the
    // serial tests below fire a proxied call (#477, #499).
    await chooseMode(page, "Replay");
    await expect(replayRadio).toBeEnabled();
    await expect(replayRadio).toBeChecked();
  });

  test("replays the recorded session byte-for-byte", async ({ request }) => {
    for (const [name, path, data] of [
      ["create", "/v2/checkout/orders", key(recorded, "create")],
      [
        "capture",
        `/v2/checkout/orders/${orderId}/capture`,
        key(recorded, "capture"),
      ],
      [
        "refund",
        `/v2/payments/captures/${captureId}/refund`,
        key(recorded, "refund"),
      ],
    ] as const) {
      const requestBody =
        name === "create"
          ? JSON.stringify({
              intent: "CAPTURE",
              purchase_units: [
                { amount: { currency_code: "USD", value: "42.00" } },
              ],
            })
          : name === "capture"
            ? "{}"
            : JSON.stringify({
                amount: { currency_code: "USD", value: "42.00" },
              });
      const replayed = await answer(
        request,
        "POST",
        `${REPLAY_URL}/api/paypal${path}`,
        { data: requestBody, contentType: "application/json" },
      );
      expect(
        replayed.cassette,
        `${name} was not served from the cassette`,
      ).toBe("replay");
      expect(replayed.status).toBe(data.status);
      expect(replayed.body).toBe(data.body);
      expect(replayed.contentType).toBe(data.contentType);
    }
  });

  test("a reordered body with a fresh timestamp still matches", async ({
    request,
  }) => {
    // The normaliser's contract, end to end: object key order and a
    // create_time the client stamped per run must not change the key.
    const replayed = await answer(
      request,
      "POST",
      `${REPLAY_URL}/api/paypal/v2/checkout/orders`,
      {
        data: JSON.stringify({
          purchase_units: [
            { amount: { value: "42.00", currency_code: "USD" } },
          ],
          intent: "CAPTURE",
        }),
        contentType: "application/json",
      },
    );
    expect(replayed.cassette).toBe("replay");
    expect(replayed.body).toBe(key(recorded, "create").body);
  });

  test("the replayed token exchange serves the masked body", async ({
    request,
  }) => {
    const replayed = await answer(
      request,
      "POST",
      `${REPLAY_URL}/api/paypal/v1/oauth2/token`,
      {
        data: "grant_type=client_credentials",
        contentType: "application/x-www-form-urlencoded",
      },
    );
    expect(replayed.cassette).toBe("replay");
    expect(replayed.status).toBe(200);
    expect(replayed.body).toContain("••••••••");
    expect(replayed.body).not.toContain("FAKE-TOKEN");
  });

  test("the Requests page marks a replayed row as cassette", async ({
    page,
  }) => {
    await page.goto(`${REPLAY_URL}/dashboard/requests`);
    await expect(page.getByText("cassette").first()).toBeVisible();
  });

  test("a miss falls through to the emulator", async ({ request }) => {
    const missed = await answer(
      request,
      "GET",
      `${REPLAY_URL}/api/paypal/v2/checkout/orders/ORD-NEVER-RECORDED`,
      { token: await emulatorToken(request) },
    );
    expect(missed.cassette).toBe(null);
    // The emulator answered, not the cassette and not a refusal.
    expect(missed.status).toBe(404);
    expect(missed.body).toContain("RESOURCE_NOT_FOUND");
  });
});

test.describe("Strict replay", () => {
  test("refuses an unrecorded request with 599 PAYPAL_EMULATOR_CASSETTE_MISS", async ({
    page,
    request,
  }) => {
    await page.goto(`${REPLAY_URL}${settingsUrl("testing")}`);
    const strictSwitch = page.getByRole("checkbox", { name: /Strict replay/ });
    await strictSwitch.check();
    await expect(strictSwitch).toBeChecked();
    // #430, in the browser that drops the focus: the switch disables itself
    // for the round trip, so enabled again is the settled action and focused
    // is the place the panel handed back. Chromium is where the loss was
    // measured, and the component spec can only simulate it (jsdom leaves
    // focus on a disabled control).
    await expect(strictSwitch).toBeEnabled();
    await expect(strictSwitch).toBeFocused();

    const refused = await answer(
      request,
      "GET",
      `${REPLAY_URL}/api/paypal/v2/checkout/orders/ORD-NEVER-RECORDED`,
    );
    expect(refused.status).toBe(599);
    expect(refused.cassette).toBe("miss");
    const body = JSON.parse(refused.body) as {
      name: string;
      message: string;
      details: Array<{ issue: string; field: string; value: string }>;
    };
    expect(body.name).toBe("PAYPAL_EMULATOR_CASSETTE_MISS");
    expect(body.details[0]).toEqual({
      issue: "CASSETTE_MISS",
      field: "key",
      value: "GET /v2/checkout/orders/ORD-NEVER-RECORDED",
    });

    // A RECORDED call still replays with strict on — strict changes the miss,
    // nothing else.
    const hit = await answer(
      request,
      "POST",
      `${REPLAY_URL}/api/paypal/v1/oauth2/token`,
      {
        data: "grant_type=client_credentials",
        contentType: "application/x-www-form-urlencoded",
      },
    );
    expect(hit.status).toBe(200);
    expect(hit.cassette).toBe("replay");
  });

  test("an unreadable entry is listed with its reason and deletable, and replay survives", async ({
    page,
    request,
  }) => {
    // #254: a dangling symlink beside the cassettes used to 500 every replay
    // request AND stay hidden in Settings. Seed one and prove both halves on a
    // real browser: the panel names it with the reason and a working Delete,
    // and a recorded call still replays rather than 500ing.
    const brokenName = "2020-01-01T00-00-00-000Z.json";
    const broken = join(REPLAY_DIR, "cassettes", brokenName);
    rmSync(broken, { force: true });
    symlinkSync(join(process.cwd(), "no-such-cassette-254.json"), broken);

    await page.goto(`${REPLAY_URL}${settingsUrl("testing")}`);
    const brokenRow = page
      .getByRole("listitem")
      .filter({ hasText: brokenName });
    await expect(
      brokenRow.getByText(/Unreadable: it points at a file that is not there/),
    ).toBeVisible();

    // Replay survives the bad entry: a recorded call answers rather than 500ing.
    const stillReplays = await answer(
      request,
      "POST",
      `${REPLAY_URL}/api/paypal/v1/oauth2/token`,
      {
        data: "grant_type=client_credentials",
        contentType: "application/x-www-form-urlencoded",
      },
    );
    expect(stillReplays.status).toBe(200);

    // The bad row's own Delete removes it; the real cassette is left for the
    // next test, which is this describe's serial precondition.
    await brokenRow.getByRole("button", { name: "Delete" }).click();
    // The row goes; asserting on its name text would match the polite status
    // region, which announces "Deleted unreadable entry <name>".
    await expect(brokenRow).toHaveCount(0);
    expect(cassetteFiles(REPLAY_DIR)).toEqual([cassetteName]);
  });

  test("deleting the cassette makes every call a strict miss", async ({
    page,
    request,
  }) => {
    await page.goto(`${REPLAY_URL}${settingsUrl("testing")}`);
    await page.getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText("None yet")).toBeVisible();
    // #430: the only press whose control leaves with its row, so focus lands
    // on the list's label rather than on <body>.
    await expect(page.getByText("Cassettes", { exact: true })).toBeFocused();

    const gone = await answer(
      request,
      "POST",
      `${REPLAY_URL}/api/paypal/v1/oauth2/token`,
      {
        data: "grant_type=client_credentials",
        contentType: "application/x-www-form-urlencoded",
      },
    );
    expect(gone.status).toBe(599);
    expect(cassetteFiles(REPLAY_DIR)).toEqual([]);
  });
});

/**
 * Ordered replay (#283 item 3). A call made twice is recorded twice and
 * replays in order, which is the whole point offline: the fake voids an
 * authorization once and refuses the second attempt, exactly as PayPal does,
 * so a developer's "void, then handle the refusal" path is reproducible with
 * no sandbox in reach. Strict replay is still on from the describe above, so
 * an unrecorded call here would be refused rather than quietly answered.
 */
test.describe("Ordered replay", () => {
  /** The fake's authorize answer, as far as this spec reads it. */
  interface AuthorizedOrder {
    purchase_units: [{ payments: { authorizations: [{ id: string }] } }];
  }

  let voidPath = "";
  let orderedCassette = "";

  test("records both attempts at the same call", async ({ page, request }) => {
    await page.goto(settingsUrl("testing"));
    await chooseMode(page, "Record");
    await expect(page.getByText(/Recording to/)).toContainText(".json");

    const created = await answer(
      request,
      "POST",
      "/api/paypal/v2/checkout/orders",
      {
        data: JSON.stringify({
          intent: "AUTHORIZE",
          purchase_units: [{ amount: { currency_code: "USD", value: "7.00" } }],
        }),
        contentType: "application/json",
      },
    );
    expect(created.status).toBe(201);
    const order = JSON.parse(created.body) as { id: string };

    const authorized = await answer(
      request,
      "POST",
      `/api/paypal/v2/checkout/orders/${order.id}/authorize`,
      { data: "{}", contentType: "application/json" },
    );
    expect(authorized.status).toBe(201);
    const authorizedOrder = JSON.parse(authorized.body) as AuthorizedOrder;
    const authorization =
      authorizedOrder.purchase_units[0].payments.authorizations[0].id;
    voidPath = `/v2/payments/authorizations/${authorization}/void`;

    const first = await answer(request, "POST", `/api/paypal${voidPath}`, {
      data: "{}",
      contentType: "application/json",
    });
    expect(first.status).toBe(204);
    const second = await answer(request, "POST", `/api/paypal${voidPath}`, {
      data: "{}",
      contentType: "application/json",
    });
    expect(second.status).toBe(422);

    // The session this describe opened, not the one the first describe closed.
    orderedCassette = at(
      cassetteFiles(RECORD_DIR).filter((name) => name !== cassetteName),
      0,
    );
    const file = JSON.parse(
      readFileSync(join(RECORD_DIR, "cassettes", orderedCassette), "utf8"),
    ) as { entries: Array<{ key: string; status: number }> };
    const voids = file.entries.filter((entry) => entry.key.includes("/void"));
    // Both takes are on disk under ONE key: before ordering, the refusal
    // overwrote the void and only the 422 survived.
    expect(voids.map((entry) => entry.status)).toEqual([204, 422]);
    expect(new Set(voids.map((entry) => entry.key)).size).toBe(1);

    await page.goto(settingsUrl("testing"));
    const offRadio = page.getByRole("radio", { name: /^Off/ });
    await chooseMode(page, "Off");
    await expect(offRadio).toBeEnabled();
    await expect(offRadio).toBeChecked();
  });

  test("replays the void and the refusal in the order they happened", async ({
    page,
    request,
  }) => {
    copyFileSync(
      join(RECORD_DIR, "cassettes", orderedCassette),
      join(REPLAY_DIR, "cassettes", orderedCassette),
    );

    const voidOnce = async (): Promise<string> => {
      const replayed = await answer(
        request,
        "POST",
        `${REPLAY_URL}/api/paypal${voidPath}`,
        { data: "{}", contentType: "application/json" },
      );
      return `${replayed.cassette} ${replayed.status}`;
    };

    const served: string[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1)
      served.push(await voidOnce());
    // Third call: the takes are exhausted, so the settled answer repeats.
    expect(served).toEqual(["replay 204", "replay 422", "replay 422"]);

    // The OTHER rewind, and the only place it can be told apart from the
    // directory-signature one: nothing on disk changes here, the mode is
    // simply picked again in Settings. That runs in the Settings page's
    // module instance, which is not the proxy route's, so this fails unless
    // the cursors are shared across instances.
    await page.goto(`${REPLAY_URL}${settingsUrl("testing")}`);
    const offRadio = page.getByRole("radio", { name: /^Off/ });
    const replayRadio = page.getByRole("radio", { name: /^Replay/ });
    await chooseMode(page, "Off");
    // chooseMode has waited for the server's answer. The group still has to
    // finish its settle render (it disables itself for the round trip,
    // settings-cassette.tsx), and enabled again with Off still checked is
    // what proves Off was accepted and keeps the next pick off a disabled
    // input.
    await expect(replayRadio).toBeEnabled();
    await expect(offRadio).toBeChecked();
    // #430: the pick above left focus on Off, the disable took it away, and
    // the panel gave it back, so the second mode change is made from the
    // keyboard rather than after hunting for the group with Tab. ArrowDown
    // skips Record, which is disabled offline.
    await expect(offRadio).toBeFocused();
    const replayAnswered = modeAnswered(page, "replay");
    await offRadio.press("ArrowDown");
    await replayAnswered();
    await expect(replayRadio).toBeChecked();
    await expect(replayRadio).toBeEnabled();
    await expect(replayRadio).toBeFocused();

    expect(await voidOnce()).toBe("replay 204");
  });
});
