/**
 * The emulator surface: PayPal Emulator's own `/api/mock` route, in process.
 *
 * WHY THE ROUTE AND NOT `handleEmulatorRequest`, and why not a real server.
 *
 * Three ways to reach the emulator exist, and the choice decides what the
 * drift comparison is actually comparing:
 *
 *   1. `handleEmulatorRequest` (lib/emulator/handlers) — the router. Cheapest,
 *      and what most unit tests use. But three of the contracts under test
 *      are not implemented there: `PayPal-Request-Id` replay (the cache lives
 *      in the route), the 200-instead-of-201 a replay answers with, and the
 *      HTTP status/headers themselves. A suite that compared the router with
 *      sandbox would report "no drift" on an idempotency bug a real client
 *      would hit.
 *   2. The route module, invoked with a real `Request` (this file). Identical
 *      code path to an HTTP call — host gate, origin gate, content-type gate,
 *      offline gate, idempotency cache, chaos hook, error envelopes — with the
 *      HTTP transport and a `next build` removed. This is what a developer's SDK
 *      reaches when it POSTs to `localhost:2999/api/mock`, and it is the
 *      precedent the repo already sets for exactly these contracts
 *      (tests/unit/emulator-idempotent-replay.test.ts,
 *      tests/unit/invoice-qr.test.ts).
 *   3. A real `next start` on a port. Adds a production build to every run
 *      and tests Next's own routing, which is not the subject; the e2e suite
 *      already owns that.
 *
 * So: (2). The one thing it does not cover is Next's request pipeline, which
 * e2e covers.
 *
 * The import is deferred so the caller sets `PAYPAL_EMULATOR_DATA_DIR` (via
 * `tests/support/temp-data-dir.ts`) before the route first reads the data
 * dir. Belt and braces since #285: the route resolves the dir per use. That
 * is why `create()` is async and why the import below is dynamic.
 */

import { Buffer } from "node:buffer";
import { paypalDebugId } from "@/lib/paypal-errors";
import {
  encodeRequest,
  parseBody,
  type ContractClient,
  type ContractExchange,
  type ContractRequest,
} from "./exchange";
import { redactHeaders } from "./redact";
import { loopbackRequest } from "../../support/loopback-request";

/** The five methods app/api/mock/[...path]/route.ts exports. */
interface MockRouteModule {
  GET(req: Request): Promise<Response>;
  POST(req: Request): Promise<Response>;
  PATCH(req: Request): Promise<Response>;
  DELETE(req: Request): Promise<Response>;
}

export class EmulatorClient implements ContractClient {
  readonly surface = "emulator" as const;

  private readonly route: MockRouteModule;
  private token: string | null = null;

  private constructor(route: MockRouteModule) {
    this.route = route;
  }

  /**
   * Load the route and hand back a client.
   *
   * The dynamic import is the exception the repo's own emulator tests make:
   * the temp data dir has to be in the environment before the route first
   * reads it. Belt and braces since #285: `lib/db` and `lib/state-store`
   * resolve their paths per use.
   */
  static async create(): Promise<EmulatorClient> {
    const route = await import("@/app/api/mock/[...path]/route");
    return new EmulatorClient(route);
  }

  /** A token minted by the emulator's own OAuth endpoint, cached per run. */
  private async bearer(): Promise<string> {
    if (this.token !== null) return this.token;
    const exchange = await this.send({
      method: "POST",
      path: "/v1/oauth2/token",
      auth: "basic",
      form: { grant_type: "client_credentials" },
    });
    const body = exchange.body;
    const token =
      typeof body === "object" && body !== null && "access_token" in body
        ? body.access_token
        : undefined;
    if (typeof token !== "string") {
      throw new Error(
        `The emulator refused a token exchange (${exchange.status}) — the ` +
          `contract suite cannot compare surfaces without one`,
      );
    }
    this.token = token;
    return token;
  }

  private async authorization(
    auth: ContractRequest["auth"],
  ): Promise<string | null> {
    switch (auth ?? "bearer") {
      case "none":
        return null;
      case "basic":
      case "basic-invalid":
        // Offline there are no credentials to verify, so the emulator accepts
        // any non-empty pair (lib/emulator/handlers/oauth.ts) — which is why
        // the `invalid_client` contract is marked sandbox-only in
        // scenarios.ts rather than compared here.
        return `Basic ${Buffer.from("contract-suite:offline").toString("base64")}`;
      case "bearer-invalid":
        return "Bearer never-minted-by-this-emulator";
      case "bearer":
        return `Bearer ${await this.bearer()}`;
    }
  }

  async send(request: ContractRequest): Promise<ContractExchange> {
    const { headers, body } = encodeRequest(
      request,
      await this.authorization(request.auth),
    );

    // Addressed to `localhost:2999`, PayPal Emulator's own dev origin, which the
    // route's Host gate accepts and the emulator's HATEOAS links are minted
    // against (lib/env.ts → getMockPublicUrl). No Origin header: a
    // server-side client sends none, and that is what the route's Origin gate
    // distinguishes from a browser drive-by.
    const httpRequest = loopbackRequest(
      `/api/mock${request.path}`,
      request.method,
      { headers, ...(body === undefined ? {} : { body }) },
    );

    const response = await this.route[request.method](httpRequest);
    const parsed = parseBody(await response.text());
    return {
      surface: this.surface,
      method: request.method,
      path: request.path,
      status: response.status,
      body: parsed,
      debugId: paypalDebugId(response.headers, parsed),
      requestId: request.requestId ?? null,
      requestHeaders: redactHeaders(headers),
    };
  }
}
