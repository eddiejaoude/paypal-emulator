import { existsSync } from "node:fs";
import { bin } from "cloudflared";
import { type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { at } from "@/tests/support/at";

/**
 * `startTunnel` / `stopTunnel` (#73 §2.4) as far as they can honestly be
 * driven: their refusal and no-op paths.
 *
 * The cloudflared download is opt-in (scripts/postinstall.cjs), so on CI —
 * and on any checkout that never ran `npm run tunnel:install` — the binary is
 * absent and startTunnel's refusal is the real behaviour. Where the binary IS
 * present these tests skip rather than spawn a public Quick Tunnel: a test
 * suite must not open a hole to the internet, and asserting the refusal there
 * would be asserting a fiction.
 *
 * A refused start leaves its error in the server's tunnel state, which every
 * later spec's header would render — so afterEach clears it through
 * stopTunnel, the only thing that resets that state.
 *
 * @action getTunnelStatus
 * @action startTunnel
 * @action stopTunnel
 * @action toggleMcp
 */

const CLOUDFLARED_INSTALLED = existsSync(bin);

interface ToolResult {
  isError?: boolean;
  content: Array<{ text: string }>;
}

/** Call one no-argument MCP tool, returning its result envelope. */
async function callTool(
  request: APIRequestContext,
  name: string,
): Promise<ToolResult> {
  const res = await request.post("/api/mcp", {
    data: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: {} },
    },
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { result: ToolResult };
  return body.result;
}

/**
 * Run `fn` with the MCP endpoint enabled, then put the flag back: it is
 * persisted in the shared state file, so leaving it on would change what
 * every later spec's Studio exposes.
 */
async function withMcp<T>(page: Page, fn: () => Promise<T>): Promise<T> {
  await page.goto("/dashboard");
  await page
    .getByRole("button", { name: "MCP endpoint", pressed: false })
    .click();
  await expect(
    page.getByRole("button", { name: "MCP endpoint", pressed: true }),
  ).toBeVisible();
  try {
    return await fn();
  } finally {
    await page.goto("/dashboard");
    const on = page.getByRole("button", {
      name: "MCP endpoint",
      pressed: true,
    });
    await on.waitFor();
    await on.click();
    await page.getByRole("button", { name: "Disable MCP endpoint" }).click();
    await expect(
      page.getByRole("button", { name: "MCP endpoint", pressed: false }),
    ).toBeVisible();
  }
}

test.describe("Tunnel lifecycle without cloudflared", () => {
  test.skip(
    CLOUDFLARED_INSTALLED,
    "cloudflared is installed here — refusing to spawn a real Quick Tunnel",
  );

  test.afterEach(async ({ page, request }) => {
    await withMcp(page, async () => {
      const stop = await callTool(request, "stop_tunnel");
      expect(stop.isError).toBeFalsy();
    });
    // Proven, not assumed: the next spec's header is back to idle.
    await page.goto("/dashboard");
    await expect(
      page.getByRole("button", { name: "Enable tunnel" }),
    ).toBeVisible();
  });

  test("Enable tunnel surfaces the missing binary and the error is dismissible", async ({
    page,
  }) => {
    await page.goto("/dashboard");

    // The idle chip: no tunnel, and the server render said so (#94) — there
    // is no mount fetch left to change its mind.
    const enable = page.getByRole("button", { name: "Enable tunnel" });
    await expect(enable).toBeVisible();

    await enable.click();

    // A refusal, not a fake "connecting" state that never resolves.
    const errorChip = page.getByRole("button", { name: /Tunnel error/ });
    await expect(errorChip).toBeVisible({ timeout: 30_000 });

    await errorChip.click();
    // The message has to name the opt-in command — this is the one failure a
    // developer can fix themselves.
    await expect(
      page.getByText(/cloudflared binary not installed/),
    ).toBeVisible();
    await expect(page.getByText(/npm run tunnel:install/)).toBeVisible();

    await page.getByRole("button", { name: "Dismiss" }).click();
    await expect(
      page.getByRole("button", { name: "Enable tunnel" }),
    ).toBeVisible();
  });

  test("an agent gets the same refusal, and stopping an idle tunnel is a no-op", async ({
    page,
    request,
  }) => {
    await withMcp(page, async () => {
      const start = await callTool(request, "start_tunnel");
      // The tool must FAIL, not return an inert state that reads as success.
      expect(start.isError).toBe(true);
      expect(at(start.content, 0).text).toMatch(/cloudflared/);

      // stopTunnel with nothing running: no webhook to delete, no process to
      // kill, and it reports the idle state rather than throwing.
      const stop = await callTool(request, "stop_tunnel");
      expect(stop.isError).toBeFalsy();
      const state = JSON.parse(at(stop.content, 0).text) as {
        active: boolean;
        url: string | null;
        webhookId: string | null;
      };
      expect(state.active).toBe(false);
      expect(state.url).toBeNull();
      expect(state.webhookId).toBeNull();
    });
  });
});
