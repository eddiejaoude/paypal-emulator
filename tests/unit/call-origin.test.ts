/**
 * Which part of PayPal Emulator a recorded write comes from (#1239): an MCP
 * tool inside `withCallOrigin("mcp", …)`, the dashboard everywhere else. The
 * answer has to survive awaits and must not leak between two calls running
 * at once, which is what AsyncLocalStorage is for and a module variable is
 * not. The interleaving is driven by promises each side resolves for the
 * other, so the test needs no clock.
 */
import { describe, expect, it } from "vitest";
import { currentCallOrigin, withCallOrigin } from "@/lib/call-origin";

describe("call origin", () => {
  it("is the dashboard outside any MCP tool", () => {
    expect(currentCallOrigin()).toBe("dashboard");
  });

  it("is mcp inside withCallOrigin, and the dashboard again after it", async () => {
    const inside = await withCallOrigin("mcp", async () => currentCallOrigin());
    expect(inside).toBe("mcp");
    expect(currentCallOrigin()).toBe("dashboard");
  });

  it("is kept across an await that something outside the tool resolves", async () => {
    const gate = Promise.withResolvers<void>();
    const tool = withCallOrigin("mcp", async () => {
      await gate.promise;
      return currentCallOrigin();
    });
    gate.resolve();
    expect(await tool).toBe("mcp");
  });

  it("keeps a tool call and a dashboard click running at once apart", async () => {
    const toolTurn = Promise.withResolvers<void>();
    const clickTurn = Promise.withResolvers<void>();
    const seen: string[] = [];
    const tool = withCallOrigin("mcp", async () => {
      seen.push(`tool:${currentCallOrigin()}`);
      await toolTurn.promise;
      seen.push(`tool:${currentCallOrigin()}`);
      clickTurn.resolve();
    });
    const click = (async () => {
      seen.push(`click:${currentCallOrigin()}`);
      toolTurn.resolve();
      await clickTurn.promise;
      seen.push(`click:${currentCallOrigin()}`);
    })();
    await Promise.all([tool, click]);
    expect(seen).toEqual([
      "tool:mcp",
      "click:dashboard",
      "tool:mcp",
      "click:dashboard",
    ]);
  });
});
