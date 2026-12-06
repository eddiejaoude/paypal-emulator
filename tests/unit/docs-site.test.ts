/**
 * The public docs site's address, which links it keeps, and what it tells
 * search engines (#1434).
 *
 * The base path decides every URL the export writes, and isLocalOnlyRoute
 * decides which docs links survive on a site that has no dashboard. A wrong
 * answer in either is a site full of 404s, so the boundaries are pinned here:
 * the address forms a maintainer can type, and the hrefs that only look like
 * a docs route. The sitemap and robots routes answer differently in the
 * local app and on the site, and both halves are held.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import robots from "@/app/robots";
import sitemap from "@/app/sitemap";
import {
  docsSite,
  docsSiteForBuild,
  docsSiteFromUrl,
  isLocalOnlyRoute,
  withBasePath,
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

describe("docsSiteForBuild", () => {
  it("builds the docs site from the export's copy, which has no proxy.ts", () => {
    vi.stubEnv("PAYPAL_EMULATOR_DOCS_SITE_URL", "https://a.example/docs/");
    expect(docsSiteForBuild(false)?.basePath).toBe("/docs");
  });

  it("refuses the variable beside proxy.ts, where it would export the app itself", () => {
    vi.stubEnv("PAYPAL_EMULATOR_DOCS_SITE_URL", "https://a.example/docs/");
    expect(() => docsSiteForBuild(true)).toThrow(
      "only `npm run docs:export` may set it",
    );
  });

  it("leaves the app alone when the variable is unset", () => {
    vi.stubEnv("PAYPAL_EMULATOR_DOCS_SITE_URL", "");
    expect(docsSiteForBuild(true)).toBeNull();
  });
});

describe("withBasePath", () => {
  it.each([
    ["the local app", "", "/images/docs/a.png"],
    ["a domain root", "https://docs.example.com/", "/images/docs/a.png"],
    [
      "a GitHub Pages project site",
      "https://eddiejaoude.github.io/paypal-emulator/",
      "/paypal-emulator/images/docs/a.png",
    ],
  ])("prefixes a public file for %s", (_case, site, expected) => {
    vi.stubEnv("PAYPAL_EMULATOR_DOCS_SITE_URL", site);
    expect(withBasePath("/images/docs/a.png")).toBe(expected);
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

describe("sitemap.xml", () => {
  it("is empty in the local app, which has nothing to crawl", () => {
    vi.stubEnv("PAYPAL_EMULATOR_DOCS_SITE_URL", "");
    expect(sitemap()).toEqual([]);
  });

  it("lists the landing page and every docs page once, under the site's path", () => {
    vi.stubEnv(
      "PAYPAL_EMULATOR_DOCS_SITE_URL",
      "https://eddiejaoude.github.io/paypal-emulator",
    );
    const urls = sitemap().map((entry) => entry.url);
    const pages = readdirSync(join(process.cwd(), "app", "docs"), {
      recursive: true,
      encoding: "utf8",
    }).filter((file) => file.endsWith("page.mdx"));

    expect(urls[0]).toBe("https://eddiejaoude.github.io/paypal-emulator/");
    expect(urls).toContain(
      "https://eddiejaoude.github.io/paypal-emulator/docs/",
    );
    expect(urls).toContain(
      "https://eddiejaoude.github.io/paypal-emulator/docs/guides/run-in-ci/",
    );
    expect(urls).toHaveLength(pages.length + 1);
    expect(new Set(urls).size).toBe(urls.length);
    for (const url of urls) {
      expect(url).toMatch(
        /^https:\/\/eddiejaoude\.github\.io\/paypal-emulator\/(docs\/([a-z0-9-]+\/)*)?$/,
      );
    }
  });

  it("starts at the domain root when the site has no base path", () => {
    vi.stubEnv("PAYPAL_EMULATOR_DOCS_SITE_URL", "https://docs.example.com");
    const urls = sitemap().map((entry) => entry.url);

    expect(urls[0]).toBe("https://docs.example.com/");
    expect(urls).toContain("https://docs.example.com/docs/modes/");
  });
});

describe("robots.txt", () => {
  it("asks crawlers to stay out of the local app", () => {
    vi.stubEnv("PAYPAL_EMULATOR_DOCS_SITE_URL", "");
    expect(robots()).toEqual({ rules: { userAgent: "*", disallow: "/" } });
  });

  it("lets crawlers into the docs site and names its sitemap", () => {
    vi.stubEnv(
      "PAYPAL_EMULATOR_DOCS_SITE_URL",
      "https://eddiejaoude.github.io/paypal-emulator/",
    );
    expect(robots()).toEqual({
      rules: { userAgent: "*", allow: "/" },
      sitemap: "https://eddiejaoude.github.io/paypal-emulator/sitemap.xml",
    });
  });
});
