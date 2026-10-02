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

  it("keeps the Basic scheme when that was redacted", () => {
    const cmd = buildCurlCommand({
      method: "POST",
      url: "http://localhost:2999/api/paypal/v1/oauth2/token",
      headers: { authorization: "Basic ••••••••" },
      body: "grant_type=client_credentials",
    });
    // Pins today's output, which is known wrong: a Basic credential is
    // base64(client_id:secret), never the access token (#705).
    expect(cmd).toContain(`-H "Authorization: Basic $PAYPAL_ACCESS_TOKEN"`);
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
