import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { buildCurlCommand, type RecordedRequest } from "@/lib/curl";

/**
 * Run the command exactly as a developer pastes it, through a real POSIX
 * shell, with `curl` stubbed to print each argument it receives on its own
 * line. What comes back is what curl would have been handed after the shell
 * did its quoting and expansion.
 */
function argsCurlReceives(req: RecordedRequest, env: Record<string, string>) {
  const script = `curl() { printf '%s\\n' "$@"; }\n${buildCurlCommand(req)}`;
  return execFileSync("sh", ["-c", script], {
    // Inherited, so the child keeps the quarantine data dir tests/setup.ts
    // set; it reads no data, and the guard refuses a hand-built environment.
    env: { ...process.env, ...env },
    encoding: "utf8",
  })
    .trimEnd()
    .split("\n");
}

describe("buildCurlCommand", () => {
  it("renders a GET without -X or --data", () => {
    const cmd = buildCurlCommand({
      method: "GET",
      url: "http://localhost:2999/api/paypal/v1/billing/plans?page=1",
      headers: { accept: "application/json" },
    });
    expect(cmd).toContain(
      "curl 'http://localhost:2999/api/paypal/v1/billing/plans?page=1'",
    );
    expect(cmd).not.toContain("-X");
    expect(cmd).not.toContain("--data");
    expect(cmd).toContain("-H 'accept: application/json'");
  });

  it("renders a POST with method, headers, and body", () => {
    const cmd = buildCurlCommand({
      method: "POST",
      url: "http://localhost:2999/api/paypal/v2/checkout/orders",
      headers: {
        "content-type": "application/json",
        "paypal-request-id": "abc-123",
      },
      body: '{"intent":"CAPTURE"}',
    });
    expect(cmd).toContain("curl -X POST");
    expect(cmd).toContain("-H 'content-type: application/json'");
    expect(cmd).toContain("-H 'paypal-request-id: abc-123'");
    expect(cmd).toContain(`--data '{"intent":"CAPTURE"}'`);
    // multi-line with continuations
    expect(cmd).toContain(" \\\n  ");
  });

  it("swaps the redacted Authorization value for a shell variable", () => {
    const cmd = buildCurlCommand({
      method: "POST",
      url: "http://localhost:2999/api/paypal/v2/checkout/orders",
      headers: { authorization: "Bearer ••••••••" },
    });
    expect(cmd).toContain(`-H "Authorization: Bearer $PAYPAL_ACCESS_TOKEN"`);
    expect(cmd).not.toContain("••");
  });

  it.each(["Basic", "basic", "BASIC"])(
    "replays a redacted %s credential as the client credentials, never the token",
    (scheme) => {
      // A Basic credential is base64(client_id:secret) (RFC 7617), so the
      // access token in its place is answered 401 (#705). Schemes are
      // case-insensitive, so every spelling gets the same treatment.
      const cmd = buildCurlCommand({
        method: "POST",
        url: "http://localhost:2999/api/paypal/v1/oauth2/token",
        headers: { authorization: `${scheme} ••••••••` },
        body: "grant_type=client_credentials",
      });
      expect(cmd).toContain(`-u "$PAYPAL_CLIENT_ID:$PAYPAL_CLIENT_SECRET"`);
      expect(cmd).not.toContain("PAYPAL_ACCESS_TOKEN");
      expect(cmd).not.toMatch(/authorization/i);
    },
  );

  it("hands curl client_id:secret for a Basic credential, and the token nowhere", () => {
    // The secret carries a colon and shell syntax: curl splits -u at the
    // FIRST colon, and a variable's value is never expanded a second time.
    const args = argsCurlReceives(
      {
        method: "POST",
        url: "http://localhost:2999/api/paypal/v1/oauth2/token",
        headers: {
          authorization: "Basic ••••••••",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials",
      },
      {
        PAYPAL_CLIENT_ID: "client-id",
        PAYPAL_CLIENT_SECRET: "se:cret-$HOME",
        PAYPAL_ACCESS_TOKEN: "A21AAtoken",
      },
    );
    expect(args).toEqual([
      "-X",
      "POST",
      "http://localhost:2999/api/paypal/v1/oauth2/token",
      "-u",
      "client-id:se:cret-$HOME",
      "-H",
      "content-type: application/x-www-form-urlencoded",
      "--data",
      "grant_type=client_credentials",
    ]);
  });

  it("hands curl the token's value, and every recorded value verbatim", () => {
    // Every recorded value carries shell syntax that would change if the
    // shell expanded it; only the token variable may expand (#632).
    const args = argsCurlReceives(
      {
        method: "POST",
        url: "http://localhost:2999/api/paypal/v2/checkout/orders?q=$HOME",
        headers: {
          authorization: "Bearer ••••••••",
          "paypal-request-id": "$PAYPAL_ACCESS_TOKEN-`id`",
        },
        body: `{"note":"$(echo pwned) it's $HOME"}`,
      },
      { PAYPAL_ACCESS_TOKEN: "A21AAtoken", HOME: "/home/dev" },
    );
    expect(args).toEqual([
      "-X",
      "POST",
      "http://localhost:2999/api/paypal/v2/checkout/orders?q=$HOME",
      "-H",
      "Authorization: Bearer A21AAtoken",
      "-H",
      "paypal-request-id: $PAYPAL_ACCESS_TOKEN-`id`",
      "--data",
      `{"note":"$(echo pwned) it's $HOME"}`,
    ]);
  });

  it("never expands an unusual recorded scheme, only the token", () => {
    // The scheme is the first word of whatever the client sent, so it is
    // recorded input like any other value.
    const args = argsCurlReceives(
      {
        method: "GET",
        url: "http://localhost:2999/api/paypal/x",
        headers: { authorization: "$(id)'s ••••••••" },
      },
      { PAYPAL_ACCESS_TOKEN: "A21AAtoken" },
    );
    expect(args).toEqual([
      "http://localhost:2999/api/paypal/x",
      "-H",
      "Authorization: $(id)'s A21AAtoken",
    ]);
  });

  it("shell-escapes single quotes in bodies", () => {
    const cmd = buildCurlCommand({
      method: "POST",
      url: "http://localhost:2999/api/paypal/x",
      headers: {},
      body: `{"note":"it's fine"}`,
    });
    expect(cmd).toContain(`--data '{"note":"it'\\''s fine"}'`);
  });

  it("emits --data from the stored body even once it has been masked", () => {
    // Bodies reach the log already redacted (lib/api-log-store.ts). The curl
    // command reproduces what was RECORDED, mask and all — the developer
    // swaps their own secret in, exactly as they do for the Authorization
    // header. Dropping the flag instead would silently change the request.
    const cmd = buildCurlCommand({
      method: "POST",
      url: "http://localhost:2999/api/paypal/v1/oauth2/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=client_credentials&client_secret=••••••••",
    });
    expect(cmd).toContain(
      `--data 'grant_type=client_credentials&client_secret=••••••••'`,
    );
  });

  it("skips empty header values", () => {
    const cmd = buildCurlCommand({
      method: "GET",
      url: "http://localhost:2999/api/paypal/x",
      headers: { accept: "" },
    });
    expect(cmd).not.toContain("accept");
  });
});
