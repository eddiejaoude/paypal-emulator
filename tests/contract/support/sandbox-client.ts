/**
 * The sandbox surface: PayPal's own REST API over `fetch`.
 *
 * Why this is not `lib/paypal-http.ts`, the client Studio itself uses: that
 * module is `server-only`, resolves its base URL and its credentials from
 * Studio's environment (`lib/env.ts`), owns a process-wide token cache, and
 * retries a 401 by re-authenticating. Every one of those is right for the app
 * and wrong for a contract suite, which must (a) read a SEPARATE credential
 * pair so the developer's own `.env.local` is never touched, (b) pin the host
 * itself rather than inherit a mode, and (c) observe a 401 rather than
 * transparently recover from it — `invalid_token` is one of the contracts
 * under test. So this is a deliberately dumb client: one request, one
 * response, no retry, no recovery.
 *
 * It never throws on an HTTP status. A contract is an assertion about a
 * status, so every status has to reach the scenario.
 */

import { Buffer } from "node:buffer";
import {
  CLIENT_ID_VAR,
  CLIENT_SECRET_VAR,
  type ReadyContractConfig,
} from "./config";
import {
  extractDebugId,
  type ContractClient,
  type ContractExchange,
  type ContractRequest,
} from "./exchange";

/** Per-attempt timeout. PayPal's sandbox is slower than production. */
const TIMEOUT_MS = 30_000;

/** A token that was never minted — for the `invalid_token` contract. */
const UNMINTED_TOKEN =
  "A21AAcontractsuiteneverminted000000000000000000000000000000000";

export class SandboxClient implements ContractClient {
  readonly surface = "sandbox" as const;

  private readonly config: ReadyContractConfig;
  /** Cached for the run: one token exchange, many calls. */
  private token: string | null = null;

  constructor(config: ReadyContractConfig) {
    this.config = config;
  }

  /**
   * A bearer token for this run, minting one on first use.
   *
   * Deliberately separate from the token-exchange CONTRACT (scenarios.ts
   * asserts on that call's own response): if the suite's plumbing shared the
   * scenario's call, a change to the assertion would change the plumbing.
   */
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
    if (exchange.status !== 200 || typeof token !== "string") {
      // No body in the message: a failed token exchange echoes the request,
      // and the request is the credential.
      throw new Error(
        `PayPal sandbox refused the token exchange (${exchange.status}). ` +
          `Check that ${CLIENT_ID_VAR} / ${CLIENT_SECRET_VAR} belong to a ` +
          `SANDBOX app` +
          (exchange.debugId ? ` (paypal debug id ${exchange.debugId})` : ""),
      );
    }
    this.token = token;
    return token;
  }

  private async authorization(
    auth: ContractRequest["auth"],
  ): Promise<string | null> {
    const { clientId, clientSecret } = this.config;
    switch (auth ?? "bearer") {
      case "none":
        return null;
      case "basic":
        return `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
      case "basic-invalid":
        // The real client id with a corrupted secret: PayPal answers
        // `invalid_client`, which is the contract. A corrupted id answers the
        // same way, but through a different code path at PayPal's end.
        return `Basic ${Buffer.from(`${clientId}:${clientSecret}-not-the-secret`).toString("base64")}`;
      case "bearer-invalid":
        return `Bearer ${UNMINTED_TOKEN}`;
      case "bearer":
        return `Bearer ${await this.bearer()}`;
    }
  }

  async send(request: ContractRequest): Promise<ContractExchange> {
    const headers: Record<string, string> = { accept: "application/json" };
    const authorization = await this.authorization(request.auth);
    if (authorization !== null) headers.authorization = authorization;
    if (request.requestId) headers["paypal-request-id"] = request.requestId;
    Object.assign(headers, request.headers ?? {});

    let body: string | undefined;
    if (request.form) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(request.form).toString();
    } else if (request.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(request.json);
    }

    const response = await fetch(`${this.config.apiBase}${request.path}`, {
      method: request.method,
      headers,
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    const rawText = await response.text();
    let parsed: unknown = null;
    if (rawText !== "") {
      try {
        parsed = JSON.parse(rawText) as unknown;
      } catch {
        // A non-JSON body is a contract violation in itself; hand the text
        // through so the assertion can say what arrived.
        parsed = rawText;
      }
    }

    return {
      surface: this.surface,
      method: request.method,
      path: request.path,
      status: response.status,
      body: parsed,
      debugId: extractDebugId(response.headers, parsed),
      requestId: request.requestId ?? null,
      // PayPal marks nothing; a replayed create is recognised by its 200
      // where the original was a 201, which is what the scenario asserts.
      idempotentReplay: false,
    };
  }
}
