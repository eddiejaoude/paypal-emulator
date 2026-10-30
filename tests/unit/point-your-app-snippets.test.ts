/**
 * The "Point your app at it" guide shows the same snippets Connect does
 * (#1233): one source, so the docs and the dashboard cannot drift.
 *
 * Three links in the chain, each held here:
 *
 *   1. Connect renders each snippet from a template in
 *      components/dashboard/connect-snippets.ts, and hands the templates
 *      that take a URL the `proxyUrl` its page reads from `getProxyBaseUrl`.
 *   2. The guide's module renders the same templates with the documented
 *      default URL, which is what `getProxyBaseUrl` answers on a default
 *      install (nothing overriding the port or the emulator URL).
 *   3. The guide's page renders every one of that module's snippets, and
 *      takes them from the module rather than from a copy.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DOCUMENTED_PROXY_URL,
  POINT_YOUR_APP_SNIPPETS,
} from "@/components/docs/point-your-app-snippets";
import { getProxyBaseUrl } from "@/lib/env";

const ROOT = resolve(__dirname, "../..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

/** Each guide card, and the expression Connect's wizard renders it from. */
const CONNECT_SOURCE: Record<keyof typeof POINT_YOUR_APP_SNIPPETS, string> = {
  env: "envOffline(proxyUrl)",
  sdkClient: "sdkInit",
  sdkPreload: "paypalEmulatorRedirect",
  sdkRun: "sdkOfflineRun(proxyUrl)",
  fetchClient: "fetchClient",
  serverAction: "serverAction",
  python: "pythonSdkOverride",
  http: "httpRecipe(proxyUrl)",
  sandboxEnv: "sandboxAppEnv(proxyUrl)",
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the point your app guide's snippets", () => {
  it("documents the proxy URL Connect hands out on a default install", () => {
    // lib/env reads both per call, so the stubs decide this answer rather
    // than whatever the shell exports.
    vi.stubEnv("PAYPAL_EMULATOR_MOCK_URL", undefined);
    vi.stubEnv("PORT", undefined);
    expect(DOCUMENTED_PROXY_URL).toBe(getProxyBaseUrl());
    expect(DOCUMENTED_PROXY_URL).toBe("http://localhost:2999/api/paypal");

    // And that is the URL Connect's page passes its wizard.
    expect(read("app/dashboard/connect/page.tsx")).toContain(
      "proxyUrl={getProxyBaseUrl()}",
    );
  });

  it("comes from templates Connect renders, with its own proxyUrl", () => {
    // The URL half is the test above; this is the template half.
    const wizard = read("components/dashboard/connect-wizard.tsx");
    for (const [key, expression] of Object.entries(CONNECT_SOURCE)) {
      expect(wizard, key).toContain(`code={${expression}}`);
    }
  });

  it("are all on the guide's page, read from the module", () => {
    const page = read("app/docs/guides/point-your-app/page.mdx");
    expect(page).toContain(
      'import { POINT_YOUR_APP_SNIPPETS as SNIPPETS } from "@/components/docs/point-your-app-snippets";',
    );
    const rendered = [...page.matchAll(/code=\{SNIPPETS\.(\w+)\}/g)].map(
      (match) => match[1],
    );
    expect(rendered.sort()).toEqual(
      Object.keys(POINT_YOUR_APP_SNIPPETS).sort(),
    );
    // No card on the page renders a snippet from anywhere else, which is how
    // a hand-edited copy would get in.
    expect(page.match(/<SnippetCard/g)).toHaveLength(rendered.length);
  });

  it("says plainly that PayPal's PHP, Java and .NET SDKs cannot be pointed at it", () => {
    const page = read("app/docs/guides/point-your-app/page.mdx");
    const section = page.slice(
      page.indexOf("## PHP, Java and .NET"),
      page.indexOf("## curl"),
    );
    expect(section).toMatch(/cannot be (pointed|redirected)/i);
    expect(section).toContain("/v1/oauth2/token");
    expect(section).toContain("Authorization: Bearer");
  });
});
