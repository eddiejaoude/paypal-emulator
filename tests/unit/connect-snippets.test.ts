/**
 * Connect step 2's webhook handlers (#1240), one per framework.
 *
 * Two halves. The first holds every handler to the four things a copied
 * handler gets wrong (components/dashboard/connect-snippets.ts names them):
 * fail closed without PAYPAL_WEBHOOK_ID, read the raw body, verify with the
 * postback, and switch on the capture, the activation, the renewal and the
 * failed renewal, with the framework's CSRF exemption beside it.
 *
 * The second RUNS the Next.js handler, transpiled from the exact string the
 * page shows, against deliveries the emulator really signs and the
 * emulator's real verify-webhook-signature: the pasted-handler acceptance
 * criteria, minus the copy and paste. Only the app-side helpers
 * (`markOrderPaid` and friends) are stand-ins, because they are the
 * developer's own. The Laravel and Django handlers have no PHP or Django
 * runtime here, so they are held by the first half.
 */
import { runInNewContext } from "node:vm";
import ts from "typescript";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { at } from "../support/at";
import { recordFetch } from "../support/fetch-recorder";
import { WEBHOOK_EVENTS } from "@/types";
import {
  djangoUrls,
  djangoWebhookHandler,
  laravelCsrfExempt,
  laravelServicesConfig,
  laravelWebhookHandler,
  nextWebhookHandler,
} from "@/components/dashboard/connect-snippets";
import type * as SandboxActions from "@/app/actions/sandbox";
import type * as AuthModule from "@/lib/emulator/auth";
import type * as HandlersModule from "@/lib/emulator/handlers";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// The fire action refuses a non-local caller (assertLocalRequest, #525).
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

tempDataDir("connect-snippets", { environment: "offline", credentials: false });

const HANDLERS = {
  "Next.js": nextWebhookHandler,
  Laravel: laravelWebhookHandler,
  Django: djangoWebhookHandler,
} as const;

const EVENT_TYPES = [
  "PAYMENT.CAPTURE.COMPLETED",
  "BILLING.SUBSCRIPTION.ACTIVATED",
  "PAYMENT.SALE.COMPLETED",
  "BILLING.SUBSCRIPTION.PAYMENT.FAILED",
] as const;

/** How each handler reads the body PayPal sent, before parsing it. */
const RAW_BODY_READ = {
  "Next.js": "await req.text()",
  Laravel: "$request->getContent()",
  Django: "request.body.decode()",
} as const;

describe("every step 2 handler", () => {
  it.each(Object.entries(HANDLERS))(
    "%s reads the raw body, verifies with the postback and handles all four events",
    (name, code) => {
      expect(code).toContain(RAW_BODY_READ[name as keyof typeof RAW_BODY_READ]);
      expect(code).toContain("/v1/oauth2/token");
      expect(code).toContain("/v1/notifications/verify-webhook-signature");
      expect(code).toContain("PAYPAL_WEBHOOK_ID");
      // The raw body spliced in, never re-serialised.
      expect(code).toContain(`"webhook_event":`);
      for (const header of [
        "paypal-auth-algo",
        "paypal-cert-url",
        "paypal-transmission-id",
        "paypal-transmission-sig",
        "paypal-transmission-time",
      ]) {
        expect(code).toContain(header);
      }
      // Only SUCCESS lets the event through.
      expect(code).toMatch(/(===|!==|!=) ["']SUCCESS["']/);
      for (const type of EVENT_TYPES) expect(code).toContain(type);
      expect(code).toContain("billing_agreement_id");
      // The unset id answers 500 naming the variable, and a failed check 400.
      expect(code).toMatch(
        /PAYPAL_WEBHOOK_ID is not set["'],?\s*(\{ status: )?(status=)?500/,
      );
      expect(code).toMatch(
        /Signature did not verify["'],?\s*(\{ status: )?(status=)?400/,
      );
      // Redelivery repeats the id, so every helper is told to be idempotent,
      // once, above the switch (#1337 review).
      expect(code).toContain(
        "PayPal redelivers an unacknowledged event with the same id",
      );
    },
  );

  it("Laravel exempts the route from CSRF, and Django the view", () => {
    expect(laravelCsrfExempt).toContain(
      "$middleware->validateCsrfTokens(except: ['webhooks/paypal']);",
    );
    expect(laravelWebhookHandler).toContain("Route::post('/webhooks/paypal'");
    expect(djangoWebhookHandler).toMatch(
      /@csrf_exempt\n@require_POST\ndef paypal_webhook\(request\):/,
    );
    expect(djangoUrls).toContain(
      'path("webhooks/paypal", views.paypal_webhook)',
    );
  });

  it("Laravel reads its values through config(), which survives config:cache", () => {
    // env() outside a config file answers null once `php artisan
    // config:cache` has run (laravel.com/docs/12.x/configuration
    // #configuration-caching), so the route never calls it (#1337 review).
    expect(laravelWebhookHandler).not.toMatch(/\benv\('/);
    for (const key of [
      "api_base",
      "client_id",
      "client_secret",
      "webhook_id",
    ]) {
      expect(laravelWebhookHandler).toContain(
        `config('services.paypal.${key}')`,
      );
    }
    expect(laravelServicesConfig).toMatch(
      /'paypal' => \[\n\s+'api_base' => env\('PAYPAL_API_BASE'\),\n\s+'client_id' => env\('PAYPAL_CLIENT_ID'\),\n\s+'client_secret' => env\('PAYPAL_CLIENT_SECRET'\),\n\s+'webhook_id' => env\('PAYPAL_WEBHOOK_ID'\),\n\s+\]/,
    );
  });

  it("boundary: a sale without billing_agreement_id takes no subscription action", () => {
    // Each renewal branch is guarded on the id, so a one-off sale falls
    // through. The Next.js one is also run below.
    expect(laravelWebhookHandler).toMatch(
      /if \(! empty\(\$resource\['billing_agreement_id'\]\)\) \{\n\s+extendSubscription/,
    );
    expect(djangoWebhookHandler).toMatch(
      /subscription_id = resource\.get\("billing_agreement_id"\)\n\s+if subscription_id:\n\s+extend_subscription/,
    );
  });

  it.each(
    Object.entries({
      ...HANDLERS,
      "Laravel CSRF": laravelCsrfExempt,
      "Laravel services": laravelServicesConfig,
      "Django urls": djangoUrls,
    }),
  )(
    "%s carries no dash a reader sees and no lowercase product verb",
    (_name, code) => {
      expect(code).not.toMatch(/[\u2013\u2014]/);
      expect(code).not.toMatch(/paypal-emulator [a-z]+s\b/);
    },
  );
});

// ─── The Next.js handler, run ────────────────────────────────────────────────

const FORWARD_URL = "http://127.0.0.1:59997/api/webhooks/paypal";
const API_BASE = "http://127.0.0.1:2999/api/paypal";

let sandbox: typeof SandboxActions;
let auth: typeof AuthModule;
let handlers: typeof HandlersModule;

beforeAll(async () => {
  process.env.PAYPAL_EMULATOR_FORWARD_URL = FORWARD_URL;
  sandbox = await import("@/app/actions/sandbox");
  auth = await import("@/lib/emulator/auth");
  handlers = await import("@/lib/emulator/handlers");
});

afterAll(() => {
  delete process.env.PAYPAL_EMULATOR_FORWARD_URL;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** What the handler's own helpers were called with. */
type HelperCalls = Record<string, unknown[][]>;

/**
 * The page's Next.js handler as a running route: transpiled from the shown
 * string and evaluated with the env a developer's `.env` gives it. Its
 * `fetch` reaches the emulator in-process: the token is one the emulator
 * minted, and verify-webhook-signature is the emulator's real handler, fed
 * the body the snippet built (so a body that is not JSON fails here).
 */
function nextHandler(env: Record<string, string>) {
  const calls: HelperCalls = {};
  const helper =
    (name: string) =>
    async (...args: unknown[]): Promise<void> => {
      (calls[name] ??= []).push(args);
    };
  const verifyCalls: string[] = [];
  const emulatorFetch = async (url: string, init: RequestInit) => {
    const path = url.slice(API_BASE.length);
    if (path === "/v1/oauth2/token") {
      return Response.json({ access_token: auth.issueToken().accessToken });
    }
    expect(path).toBe("/v1/notifications/verify-webhook-signature");
    const body = String(init.body);
    verifyCalls.push(body);
    const res = await handlers.handleEmulatorRequest(
      "POST",
      ["v1", "notifications", "verify-webhook-signature"],
      JSON.parse(body) as Record<string, unknown>,
      new URLSearchParams(),
      { headers: new Headers(init.headers) },
    );
    return Response.json(res.body, { status: res.status });
  };

  const js = ts.transpileModule(nextWebhookHandler, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  // The CommonJS `exports` the transpiled snippet writes its POST to.
  const routeExports: { POST?: (req: Request) => Promise<Response> } = {};
  runInNewContext(js, {
    exports: routeExports,
    process: { env },
    fetch: emulatorFetch,
    Buffer,
    Response,
    markOrderPaid: helper("markOrderPaid"),
    activateSubscription: helper("activateSubscription"),
    extendSubscription: helper("extendSubscription"),
    flagPaymentFailed: helper("flagPaymentFailed"),
  });
  const POST = routeExports.POST;
  if (!POST) throw new Error("The snippet exports no POST handler");
  return { POST, calls, verifyCalls };
}

const ENV = {
  PAYPAL_API_BASE: API_BASE,
  PAYPAL_CLIENT_ID: "paypal-emulator-mock",
  PAYPAL_CLIENT_SECRET: "paypal-emulator-mock",
  PAYPAL_WEBHOOK_ID: "WH-MOCK-EP-EMULATOR",
};

/**
 * Fire an event through the Test Lab's action and keep the delivery the
 * emulator signed and POSTed, as the request the developer's route gets.
 */
async function delivered(
  ...args: Parameters<typeof SandboxActions.sandboxFireMockWebhook>
): Promise<Request> {
  const sent = recordFetch(() => new Response("ok", { status: 200 }));
  await sandbox.sandboxFireMockWebhook(...args);
  vi.unstubAllGlobals();
  const forwarded = sent.filter((c) => c.url === FORWARD_URL);
  const call = at(forwarded, forwarded.length - 1);
  return new Request(FORWARD_URL, {
    method: "POST",
    headers: call.headers,
    body: call.body ?? "",
  });
}

const SUBSCRIPTION = {
  id: "I-CONNECTRENEW01",
  type: "subscription",
  amount: 29,
  currency: "USD",
  saleSequence: 2,
} as const;

describe("the Next.js handler, pasted and run", () => {
  it("verifies an emulator delivery and handles the capture", async () => {
    const { POST, calls, verifyCalls } = nextHandler(ENV);
    const res = await POST(await delivered(WEBHOOK_EVENTS.CAPTURE_COMPLETED));

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(verifyCalls).toHaveLength(1);
    expect(calls.markOrderPaid).toHaveLength(1);
  });

  it("extends the subscription named by billing_agreement_id on a renewal", async () => {
    const { POST, calls } = nextHandler(ENV);
    const res = await POST(
      await delivered(WEBHOOK_EVENTS.SALE_COMPLETED, SUBSCRIPTION),
    );

    expect(res.status).toBe(200);
    expect(calls.extendSubscription).toHaveLength(1);
    const [subscriptionId, { saleId }] = at(
      calls.extendSubscription ?? [],
      0,
    ) as [string, { saleId: string }];
    expect(subscriptionId).toBe(SUBSCRIPTION.id);
    // The sale's own id, which is not the subscription's.
    expect(saleId).not.toBe(SUBSCRIPTION.id);
    expect(saleId).toMatch(/\S/);
  });

  it("flags a failed renewal without revoking it", async () => {
    const { POST, calls } = nextHandler(ENV);
    const res = await POST(
      await delivered(WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED, SUBSCRIPTION),
    );

    expect(res.status).toBe(200);
    expect(calls.flagPaymentFailed).toEqual([[SUBSCRIPTION.id]]);
  });

  it("boundary: a one-off sale, with no billing_agreement_id, extends nothing", async () => {
    const { POST, calls } = nextHandler(ENV);
    // No resource: the stand-in sale carries parent_payment, not
    // billing_agreement_id (lib/emulator/events.ts).
    const req = await delivered(WEBHOOK_EVENTS.SALE_COMPLETED);
    const body = JSON.parse(await req.clone().text()) as {
      resource: Record<string, unknown>;
    };
    expect(body.resource).not.toHaveProperty("billing_agreement_id");

    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(calls.extendSubscription).toBeUndefined();
  });

  it("boundary: a tampered body answers 400 and acts on nothing", async () => {
    const { POST, calls } = nextHandler(ENV);
    const res = await POST(
      await delivered(WEBHOOK_EVENTS.CAPTURE_COMPLETED, undefined, {
        mode: "tampered-body",
      }),
    );

    expect(res.status).toBe(400);
    expect(calls).toEqual({});
  });

  it("boundary: without PAYPAL_WEBHOOK_ID it fails closed with a 500 naming it", async () => {
    const { PAYPAL_WEBHOOK_ID: _unset, ...rest } = ENV;
    const { POST, calls, verifyCalls } = nextHandler(rest);
    const res = await POST(await delivered(WEBHOOK_EVENTS.CAPTURE_COMPLETED));

    expect(res.status).toBe(500);
    expect(await res.text()).toBe("PAYPAL_WEBHOOK_ID is not set");
    expect(verifyCalls).toEqual([]);
    expect(calls).toEqual({});
  });
});
