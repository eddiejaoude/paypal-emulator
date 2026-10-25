import { createServer } from "node:http";

const port = Number(process.argv[2]);
let nextOrder = 1;
const orders = new Map();

function json(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

async function requestJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function orderResponse(order) {
  const response = {
    id: order.id,
    status: order.status,
    links: [
      {
        rel: "approve",
        // `localhost`, while the demo is configured with `127.0.0.1`: the
        // real emulator hands out the other loopback name too, and a stub
        // that echoed the demo's own origin hid that the guard refused it.
        href: `http://localhost:${port}/approve?token=${order.id}`,
      },
    ],
  };

  if (order.capture) {
    response.purchase_units = [{ payments: { captures: [order.capture] } }];
  }

  return response;
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);

  if (request.method === "GET" && url.pathname === "/health") {
    response.writeHead(204).end();
    return;
  }

  if (request.method === "POST" && url.pathname === "/v1/oauth2/token") {
    json(response, 200, { access_token: "test-token", expires_in: 3_600 });
    return;
  }

  if (request.method === "POST" && url.pathname === "/v2/checkout/orders") {
    const body = await requestJson(request);
    const id = `ORDER-${nextOrder}`;
    nextOrder += 1;
    orders.set(id, {
      id,
      status: "CREATED",
      returnUrl: body.application_context.return_url,
      cancelUrl: body.application_context.cancel_url,
      capture: null,
    });
    json(response, 201, orderResponse(orders.get(id)));
    return;
  }

  const orderMatch = url.pathname.match(
    /^\/v2\/checkout\/orders\/(ORDER-\d+)$/,
  );
  if (request.method === "GET" && orderMatch) {
    const order = orders.get(orderMatch[1]);
    if (!order) {
      json(response, 404, { name: "RESOURCE_NOT_FOUND" });
      return;
    }
    json(response, 200, orderResponse(order));
    return;
  }

  const captureMatch = url.pathname.match(
    /^\/v2\/checkout\/orders\/(ORDER-\d+)\/capture$/,
  );
  if (request.method === "POST" && captureMatch) {
    const order = orders.get(captureMatch[1]);
    if (!order || order.status !== "APPROVED") {
      json(response, 422, { name: "ORDER_NOT_APPROVED" });
      return;
    }
    order.status = "COMPLETED";
    order.capture = {
      id: `CAPTURE-${order.id}`,
      status: "COMPLETED",
      amount: { currency_code: "USD", value: "48.00" },
    };
    json(response, 201, orderResponse(order));
    return;
  }

  if (request.method === "GET" && url.pathname === "/approve") {
    const order = orders.get(url.searchParams.get("token"));
    if (!order) {
      response.writeHead(404).end("Order not found");
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(
      `<!doctype html><html lang="en"><body><main><h1>Approve test payment</h1><a href="/approve/complete?token=${order.id}">Approve payment</a><a href="${order.cancelUrl}">Cancel checkout</a></main></body></html>`,
    );
    return;
  }

  if (request.method === "GET" && url.pathname === "/approve/complete") {
    const order = orders.get(url.searchParams.get("token"));
    if (!order) {
      response.writeHead(404).end("Order not found");
      return;
    }
    order.status = "APPROVED";
    response.writeHead(302, {
      Location: `${order.returnUrl}?token=${order.id}`,
    });
    response.end();
    return;
  }

  json(response, 404, { name: "RESOURCE_NOT_FOUND" });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`PayPal Emulator checkout stub ready on ${port}`);
});
