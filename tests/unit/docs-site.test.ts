/**
 * The public docs site's address and which links it keeps (#1434).
 *
 * The base path decides every URL the export writes, and isLocalOnlyRoute
 * decides which docs links survive on a site that has no dashboard. A wrong
 * answer in either is a site full of 404s, so the boundaries are pinned here:
 * the address forms a maintainer can type, and the hrefs that only look like
 * a docs route.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  docsSite,
  docsSiteFromUrl,
  isLocalOnlyRoute,
  isPublishedPath,
} from "../../lib/docs-site.mjs";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("docsSiteFromUrl", () => {
  it.each([
    [
      "a GitHub Pages project site",
      "https://eddiejaoude.github.io/paypal-emulator/",
      "https://eddiejaoude.github.io/paypal-emulator/",
      "/paypal-emulator",
    ],
    [
      "a project site written without its trailing slash",
      "https://eddiejaoude.github.io/paypal-emulator",
      "https://eddiejaoude.github.io/paypal-emulator/",
      "/paypal-emulator",
    ],
    [
      "repeated trailing slashes",
      "https://eddiejaoude.github.io/paypal-emulator///",
      "https://eddiejaoude.github.io/paypal-emulator/",
      "/paypal-emulator",
    ],
    [
      "a domain root, which has no base path",
      "https://docs.example.com",
      "https://docs.example.com/",
      "",
    ],
    [
      "a local preview with a port",
      "http://127.0.0.1:8080/",
      "http://127.0.0.1:8080/",
      "",
    ],
    [
      "a host in capitals",
      "https://EddieJaoude.github.io/paypal-emulator/",
      "https://eddiejaoude.github.io/paypal-emulator/",
      "/paypal-emulator",
    ],
  ])("reads %s", (_case, raw, url, basePath) => {
    expect(docsSiteFromUrl(raw)).toEqual({ url, basePath });
  });

  it.each([
    ["an empty string", "", "is not a URL"],
    ["a bare host", "eddiejaoude.github.io/paypal-emulator", "is not a URL"],
    ["another scheme", "ftp://example.com/docs/", "must be http or https"],
    ["a query", "https://example.com/docs/?ref=x", "query or a fragment"],
    ["a fragment", "https://example.com/docs/#top", "query or a fragment"],
  ])("refuses %s, naming the value", (_case, raw, reason) => {
    expect(() => docsSiteFromUrl(raw)).toThrow(reason);
  });
});

describe("docsSite", () => {
  it("is null in the local app, where the variable is unset or empty", () => {
    vi.stubEnv("PAYPAL_EMULATOR_DOCS_SITE_URL", "");
    expect(docsSite()).toBeNull();
  });

  it("answers from the variable on every call, not from the first", () => {
    vi.stubEnv("PAYPAL_EMULATOR_DOCS_SITE_URL", "https://a.example/one/");
    expect(docsSite()?.basePath).toBe("/one");
    vi.stubEnv("PAYPAL_EMULATOR_DOCS_SITE_URL", "https://a.example/two/");
    expect(docsSite()?.basePath).toBe("/two");
  });
});

describe("isPublishedPath", () => {
  it.each([
    ["/", true],
    ["/docs", true],
    ["/docs/", true],
    ["/docs/modes", true],
    ["/docs/guides/run-in-ci#on-github-actions", true],
    ["/docs/catalog?from=readme", true],
    ["/#quick-start", true],
    ["/dashboard", false],
    ["/dashboard/settings?tab=webhooks", false],
    ["/setup", false],
    ["/docsearch", false],
    ["/api/mock/v2/checkout/orders", false],
  ])("%s → %s", (href, published) => {
    expect(isPublishedPath(href)).toBe(published);
  });
});

describe("isLocalOnlyRoute", () => {
  it("keeps every link in the local app, the dashboard's included", () => {
    vi.stubEnv("PAYPAL_EMULATOR_DOCS_SITE_URL", "");
    expect(isLocalOnlyRoute("/dashboard/webhooks")).toBe(false);
    expect(isLocalOnlyRoute("/docs/modes")).toBe(false);
  });

  it("drops only the local app's routes on the docs site", () => {
    vi.stubEnv(
      "PAYPAL_EMULATOR_DOCS_SITE_URL",
      "https://eddiejaoude.github.io/paypal-emulator/",
    );
    expect(isLocalOnlyRoute("/dashboard/webhooks")).toBe(true);
    expect(isLocalOnlyRoute("/setup")).toBe(true);
    expect(isLocalOnlyRoute("/docs/modes#offline")).toBe(false);
    expect(isLocalOnlyRoute("/")).toBe(false);
  });
});
