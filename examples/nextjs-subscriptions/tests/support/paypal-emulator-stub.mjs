// A stand-in for PayPal Emulator's recording proxy, just large enough for the
// end-to-end specs: the plan read, create, read, cancel, activate and capture
// of a subscription, a buyer approval page, signature verification, and signed
// webhook deliveries to the app. The `/__test/*` routes stand in for the
// emulator's Simulate menu, which a real developer drives from the dashboard,
// plus one fault the menu cannot produce: `fail-next-activate` makes the next
// activate answer 500, and no menu item does that.
import { createServer } from "node:http";

const port = Number(process.argv[2]);
const webhookUrl = process.argv[3];
const PLAN_ID = "P-OFFLINE-PRO_MONTHLY-USD";
const PRICE = { currency_code: "USD", value: "20.00" };

let nextSubscription = 1;
let nextEvent = 1;
let planAvailable = true;
const subscriptions = new Map();

function json(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

function unprocessable(response, issue) {
  json(response, 422, {
    name: "UNPROCESSABLE_ENTITY",
    debug_id: "stub-debug-id",
    details: [{ issue }],
  });
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function plan() {
  return {
    id: PLAN_ID,
    product_id: "PROD-ACME_PRO",
    name: "Pro monthly",
    status: "ACTIVE",
    billing_cycles: [
      {
        tenure_type: "TRIAL",
        sequence: 1,
        total_cycles: 1,
        frequency: { interval_unit: "DAY", interval_count: 14 },
        pricing_scheme: { fixed_price: { currency_code: "USD", value: "0" } },
      },
      {
        tenure_type: "REGULAR",
        sequence: 2,
        total_cycles: 0,
        frequency: { interval_unit: "MONTH", interval_count: 1 },
        pricing_scheme: { fixed_price: PRICE },
      },
    ],
  };
}

function subscriptionResponse(subscription) {
  const approved = subscription.status !== "APPROVAL_PENDING";
  return {
    id: subscription.id,
    plan_id: subscription.planId,
    status: subscription.status,
    ...(approved
      ? {
          billing_info: {
            outstanding_balance: {
              currency_code: "USD",
              value: subscription.outstanding.toFixed(2),
            },
            next_billing_time: "2026-12-01T10:00:00Z",
          },
        }
      : {}),
    links: approved
      ? []
      : [
          {
            rel: "approve",
            // `localhost`, while the app is configured with `127.0.0.1`: the
            // real emulator hands out the other loopback name too.
            href: `http://localhost:${port}/approve?token=${subscription.id}`,
          },
        ],
  };
}

/** Sign and deliver one event to the app, the way PayPal Emulator forwards. */
async function deliver(event) {
  const transmissionId = `stub-transmission-${event.id}`;
  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "paypal-auth-algo": "SHA256withRSA",
      "paypal-cert-url": `http://localhost:${port}/certs/stub`,
      "paypal-transmission-id": transmissionId,
      "paypal-transmission-sig": `stub-signature-${transmissionId}`,
      "paypal-transmission-time": new Date().toISOString(),
      "x-paypal-emulator-webhook-id": "WH-STUB",
      "x-paypal-emulator-forwarded": "1",
    },
    body: JSON.stringify(event),
  });
  return response.status;
}

function event(eventType, resource) {
  const id = `WH-STUB-${nextEvent}`;
  nextEvent += 1;
  return { id, event_type: eventType, resource };
}

function subscriptionEvent(eventType, subscription) {
  return event(eventType, subscriptionResponse(subscription));
}

function saleEvent(subscription) {
  subscription.sales += 1;
  const suffix = subscription.id.slice("I-".length);
  return event("PAYMENT.SALE.COMPLETED", {
    id: `SALE-${suffix}-${subscription.sales}`,
    state: "completed",
    amount: { total: PRICE.value, currency: PRICE.currency_code },
    billing_agreement_id: subscription.id,
    create_time: new Date(
      Date.UTC(2026, 10 + subscription.sales, 1),
    ).toISOString(),
  });
}

async function deliverAndRemember(subscription, events) {
  for (const delivery of events) {
    subscription.lastEvent = delivery;
    await deliver(delivery);
  }
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
  const { pathname } = url;

  if (request.method === "GET" && pathname === "/health") {
    response.writeHead(204).end();
    return;
  }

  if (request.method === "POST" && pathname === "/v1/oauth2/token") {
    json(response, 200, { access_token: "test-token", expires_in: 3_600 });
    return;
  }

  if (request.method === "GET" && pathname.startsWith("/v1/billing/plans/")) {
    const id = decodeURIComponent(pathname.slice("/v1/billing/plans/".length));
    if (planAvailable && id === PLAN_ID) json(response, 200, plan());
    else json(response, 404, { name: "RESOURCE_NOT_FOUND" });
    return;
  }

  if (request.method === "POST" && pathname === "/v1/billing/subscriptions") {
    const body = await readBody(request);
    const id = `I-STUB${String(nextSubscription).padStart(6, "0")}`;
    nextSubscription += 1;
    const subscription = {
      id,
      planId: body.plan_id,
      status: "APPROVAL_PENDING",
      outstanding: 0,
      sales: 0,
      lastEvent: null,
      failNextActivate: false,
      returnUrl: body.application_context.return_url,
      cancelUrl: body.application_context.cancel_url,
    };
    subscriptions.set(id, subscription);
    json(response, 201, subscriptionResponse(subscription));
    return;
  }

  const match = pathname.match(
    /^\/v1\/billing\/subscriptions\/([A-Z0-9-]+)(\/cancel|\/capture|\/activate)?$/,
  );
  if (match) {
    const subscription = subscriptions.get(match[1]);
    if (!subscription) {
      json(response, 404, { name: "RESOURCE_NOT_FOUND" });
      return;
    }
    if (request.method === "GET" && !match[2]) {
      json(response, 200, subscriptionResponse(subscription));
      return;
    }
    if (request.method === "POST" && match[2] === "/cancel") {
      if (!["APPROVED", "ACTIVE", "SUSPENDED"].includes(subscription.status)) {
        unprocessable(response, "SUBSCRIPTION_STATUS_INVALID");
        return;
      }
      subscription.status = "CANCELLED";
      await deliverAndRemember(subscription, [
        subscriptionEvent("BILLING.SUBSCRIPTION.CANCELLED", subscription),
      ]);
      response.writeHead(204).end();
      return;
    }
    if (request.method === "POST" && match[2] === "/activate") {
      if (subscription.failNextActivate) {
        subscription.failNextActivate = false;
        json(response, 500, {
          name: "INTERNAL_SERVER_ERROR",
          debug_id: "stub-debug-id",
        });
        return;
      }
      if (subscription.status !== "SUSPENDED") {
        unprocessable(response, "SUBSCRIPTION_STATUS_INVALID");
        return;
      }
      subscription.status = "ACTIVE";
      await deliverAndRemember(subscription, [
        subscriptionEvent("BILLING.SUBSCRIPTION.ACTIVATED", subscription),
      ]);
      response.writeHead(204).end();
      return;
    }
    if (request.method === "POST" && match[2] === "/capture") {
      const body = await readBody(request);
      if (subscription.outstanding <= 0) {
        unprocessable(response, "ZERO_OUTSTANDING_BALANCE");
        return;
      }
      subscription.outstanding -= Number(body.amount.value);
      await deliverAndRemember(subscription, [saleEvent(subscription)]);
      response.writeHead(202).end();
      return;
    }
  }

  if (
    request.method === "POST" &&
    pathname === "/v1/notifications/verify-webhook-signature"
  ) {
    const body = await readBody(request);
    const valid =
      body.transmission_sig === `stub-signature-${body.transmission_id}` &&
      body.webhook_id === "WH-STUB";
    json(response, 200, { verification_status: valid ? "SUCCESS" : "FAILURE" });
    return;
  }

  if (request.method === "GET" && pathname === "/approve") {
    const subscription = subscriptions.get(url.searchParams.get("token"));
    if (!subscription) {
      response.writeHead(404).end("Subscription not found");
      return;
    }
    const cancel = new URL(subscription.cancelUrl);
    cancel.searchParams.set("subscription_id", subscription.id);
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(
      `<!doctype html><html lang="en"><body><main><h1>Approve test subscription</h1><a href="/approve/complete?token=${subscription.id}">Approve subscription</a> <a href="${cancel}">Cancel and return</a></main></body></html>`,
    );
    return;
  }

  if (request.method === "GET" && pathname === "/approve/complete") {
    const subscription = subscriptions.get(url.searchParams.get("token"));
    if (!subscription) {
      response.writeHead(404).end("Subscription not found");
      return;
    }
    subscription.status = "ACTIVE";
    await deliverAndRemember(subscription, [
      subscriptionEvent("BILLING.SUBSCRIPTION.ACTIVATED", subscription),
    ]);
    const back = new URL(subscription.returnUrl);
    const suffix = subscription.id.slice("I-".length);
    back.searchParams.set("subscription_id", subscription.id);
    back.searchParams.set("ba_token", `BA-${suffix}`);
    back.searchParams.set("token", `EC-${suffix}`);
    response.writeHead(302, { Location: back.toString() }).end();
    return;
  }

  // The emulator's Simulate menu, for the specs, plus the one fault it has no
  // item for (fail-next-activate).
  if (request.method === "POST" && pathname === "/__test/plan") {
    planAvailable = url.searchParams.get("available") === "1";
    response.writeHead(204).end();
    return;
  }

  const control = pathname.match(
    /^\/__test\/(renew|fail|suspend|redeliver|fail-next-activate)$/,
  );
  if (request.method === "POST" && control) {
    const subscription = subscriptions.get(url.searchParams.get("id"));
    if (!subscription) {
      json(response, 404, { name: "RESOURCE_NOT_FOUND" });
      return;
    }
    if (control[1] === "renew") {
      await deliverAndRemember(subscription, [saleEvent(subscription)]);
    } else if (control[1] === "fail") {
      subscription.status = "SUSPENDED";
      subscription.outstanding += Number(PRICE.value);
      await deliverAndRemember(subscription, [
        subscriptionEvent("BILLING.SUBSCRIPTION.PAYMENT.FAILED", subscription),
        subscriptionEvent("BILLING.SUBSCRIPTION.SUSPENDED", subscription),
      ]);
    } else if (control[1] === "suspend") {
      subscription.status = "SUSPENDED";
      await deliverAndRemember(subscription, [
        subscriptionEvent("BILLING.SUBSCRIPTION.SUSPENDED", subscription),
      ]);
    } else if (control[1] === "fail-next-activate") {
      // PayPal answering 500 to the activate after a capture it accepted.
      subscription.failNextActivate = true;
    } else if (subscription.lastEvent) {
      await deliver(subscription.lastEvent);
    }
    response.writeHead(204).end();
    return;
  }

  json(response, 404, { name: "RESOURCE_NOT_FOUND" });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`PayPal Emulator subscriptions stub ready on ${port}`);
});
