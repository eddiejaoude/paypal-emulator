/**
 * `components/dashboard/requests-client` — the #523 motion contract as it
 * lands on the API Requests table.
 *
 * Four behaviours are asserted off the DOM rather than off a spec sheet:
 *
 *   - a row introduced by a prop update (the SSE-driven router.refresh())
 *     carries the arrival tint for its window, and rows already on screen —
 *     including the whole first render — never do;
 *   - expanding a row mounts the trace panel with its enter transition, and
 *     collapsing removes it again;
 *   - hover and the roving keyboard cursor share one row tint, with the
 *     row's copy chip quiet until hover or focus lands inside;
 *   - the request id in the correlation panel and the debug id in the row
 *     each carry a CopyButton that writes that id to the clipboard.
 *
 * jsdom does not animate, so the reduced-motion half of the contract is
 * asserted structurally: every moving part is gated `motion-safe:` or
 * `motion-reduce:transition-none`, which is what makes the same render
 * static when the OS asks for it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { ApiLogEntry } from "@/lib/api-log-store";
import { RequestsClient } from "@/components/dashboard/requests-client";
import { replayRecordedRequest } from "@/app/actions/requests";
import { checkPayPalSandboxStatus } from "@/app/actions/paypal-status";
import { CONNECTION_TEST_LOG_ID_PREFIX } from "@/lib/error-groups";

// The replay editor imports the Server Action module eagerly; it pulls in
// next/headers, which does not exist in jsdom. Only the replay test below
// stubs an answer; the rest never reach it.
vi.mock("@/app/actions/requests", () => ({
  replayRecordedRequest: vi.fn(),
}));
// The same for the row's "Add to workflow" form (#361).
vi.mock("@/app/actions/workflow", () => ({
  addStepToWorkflow: vi.fn(),
}));
// "Check PayPal status" (#1192): mocked, so a press is counted and a render
// that called it would be caught. Nothing here may reach the network.
vi.mock("@/app/actions/paypal-status", () => ({
  checkPayPalSandboxStatus: vi.fn(),
}));

/** A recorded call, with the fields the table reads filled in. */
function log(id: string, over: Partial<ApiLogEntry> = {}): ApiLogEntry {
  return {
    id,
    method: "GET",
    path: `/v2/checkout/orders/${id}`,
    status: 201,
    durationMs: 42,
    target: "emulator",
    requestHeaders: { "Content-Type": "application/json" },
    requestBody: "{}",
    responseBody: "{}",
    createdAt: "2026-09-20T10:00:00.000Z",
    ...over,
  };
}

/** The table as the page renders it, unfiltered. */
function table(logs: ApiLogEntry[]) {
  return render(
    <RequestsClient
      logs={logs}
      version="0.0.0-test"
      resourceRefs={{}}
      timelineRowKeys={{}}
      filter={{}}
      page={1}
      pageSize={20}
      total={logs.length}
    />,
  );
}

/** The tint class a fresh row wears for its window. */
const ARRIVAL = "bg-blue-900/40";

/** The clickable row for one recorded call. */
function rowFor(id: string): HTMLElement {
  return screen.getByRole("row", {
    name: `GET /v2/checkout/orders/${id}`,
  });
}

describe("arrival highlight", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("marks nothing on the first render, however many rows it has", () => {
    table([log("a"), log("b")]);

    for (const row of screen.getAllByRole("row")) {
      expect(row.className).not.toContain(ARRIVAL);
    }
  });

  it("tints the row a prop update introduces, and only that row", () => {
    const view = table([log("a"), log("b")]);
    view.rerender(
      <RequestsClient
        logs={[log("new"), log("a"), log("b")]}
        version="0.0.0-test"
        resourceRefs={{}}
        timelineRowKeys={{}}
        filter={{}}
        page={1}
        pageSize={20}
        total={3}
      />,
    );

    expect(rowFor("new").className).toContain(ARRIVAL);
    expect(rowFor("a").className).not.toContain(ARRIVAL);
    expect(rowFor("b").className).not.toContain(ARRIVAL);
  });

  it("holds the tint for the complete arrival window", () => {
    const view = table([log("a")]);
    view.rerender(
      <RequestsClient
        logs={[log("new"), log("a")]}
        version="0.0.0-test"
        resourceRefs={{}}
        timelineRowKeys={{}}
        filter={{}}
        page={1}
        pageSize={20}
        total={2}
      />,
    );
    expect(rowFor("new").className).toContain(ARRIVAL);

    act(() => void vi.advanceTimersByTime(1_199));
    expect(rowFor("new").className).toContain(ARRIVAL);
    act(() => void vi.advanceTimersByTime(1));
    expect(rowFor("new").className).not.toContain(ARRIVAL);
  });

  it("tints a call that lands on a table that was empty", () => {
    // The boundary case: the first render's baseline is the EMPTY set, not
    // an unset one — a call arriving while the developer stares at "No
    // requests recorded yet" is still an arrival.
    const view = table([]);
    view.rerender(
      <RequestsClient
        logs={[log("first")]}
        version="0.0.0-test"
        resourceRefs={{}}
        timelineRowKeys={{}}
        filter={{}}
        page={1}
        pageSize={20}
        total={1}
      />,
    );

    expect(rowFor("first").className).toContain(ARRIVAL);
  });

  it("tints nothing when an update carries no new ids", () => {
    const view = table([log("a"), log("b")]);
    // A refresh that only re-reads the same rows — the common case — must
    // not flash the table.
    view.rerender(
      <RequestsClient
        logs={[log("a"), log("b")]}
        version="0.0.0-test"
        resourceRefs={{}}
        timelineRowKeys={{}}
        filter={{}}
        page={1}
        pageSize={20}
        total={2}
      />,
    );

    expect(rowFor("a").className).not.toContain(ARRIVAL);
    expect(rowFor("b").className).not.toContain(ARRIVAL);
  });
});

describe("trace expansion", () => {
  it("opens the detail with its enter transition, all of it motion-gated", () => {
    const { container } = table([log("a")]);

    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand request GET /v2/checkout/orders/a",
      }),
    );

    expect(screen.getByText("Request headers")).toBeTruthy();
    // The animated wrapper: fades in and settles from a 4px rise over 200ms,
    // every declaration behind motion-safe so the same panel is static when
    // the OS asks for reduced motion.
    const panel = container.querySelector(
      ".motion-safe\\:starting\\:opacity-0",
    );
    expect(panel).not.toBeNull();
    // `translate`, not `transform`: Tailwind 4's translate utilities set the
    // standalone CSS property, so that is the one the transition lists.
    expect(panel!.className).toContain(
      "motion-safe:transition-[opacity,translate]",
    );
    expect(panel!.className).toContain("motion-safe:duration-200");
    expect(panel!.className).toContain("motion-safe:starting:-translate-y-1");
  });

  it("collapses on a second press", () => {
    table([log("a")]);
    const toggle = screen.getByRole("button", {
      name: "Expand request GET /v2/checkout/orders/a",
    });

    fireEvent.click(toggle);
    expect(screen.getByText("Request headers")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Collapse request GET /v2/checkout/orders/a",
      }),
    );
    expect(screen.queryByText("Request headers")).toBeNull();
  });
});

describe("row choreography", () => {
  it("gives hover and the keyboard cursor the same tint, gated for reduced motion", () => {
    table([log("a")]);

    const row = rowFor("a");
    expect(row.className).toContain("group");
    expect(row.className).toContain("hover:bg-zinc-800/40");
    expect(row.className).toContain("focus-visible:bg-zinc-800/40");
    expect(row.className).toContain("motion-reduce:transition-none");
  });

  it("keeps the copy chip quiet until hover or focus reaches the row", () => {
    table([log("a", { debugId: "dbg-1" })]);

    const chip = screen.getByRole("button", {
      name: "Copy debug id dbg-1",
    });
    const wrapper = chip.parentElement!;
    expect(wrapper.className).toContain("opacity-0");
    expect(wrapper.className).toContain("group-hover:opacity-100");
    expect(wrapper.className).toContain("group-focus-within:opacity-100");
    expect(wrapper.className).toContain("motion-reduce:transition-none");
  });
});

describe("copy affordances", () => {
  const writeText = vi.fn().mockResolvedValue(undefined);

  /**
   * Click a copy chip and let the copy promise settle, as
   * tests/component/copy-button.test.tsx does. The handler is async: the
   * "Copied" state lands after `writeText` resolves, as a React update the
   * scheduler runs on a later macrotask. Asserting after `waitFor` on the
   * `writeText` call raced that update against `waitFor`'s own
   * `setTimeout(0)` drain, which a loaded machine could lose (#939). `act`
   * flushes the update before it returns, so nothing here waits on time.
   */
  async function clickCopy(name: string) {
    const chip = screen.getByRole("button", { name });
    await act(async () => {
      fireEvent.click(chip);
    });
  }

  beforeEach(() => {
    writeText.mockClear();
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
  });

  it("copies the debug id from the row without opening it", async () => {
    table([log("a", { debugId: "dbg-42" })]);

    await clickCopy("Copy debug id dbg-42");

    expect(writeText).toHaveBeenCalledWith("dbg-42");
    // stopPropagation: copying an id is not a request to open the trace.
    expect(screen.queryByText("Request headers")).toBeNull();
  });

  it("says 'not reported' where PayPal sent no debug id, and offers no chip", () => {
    table([log("a")]);

    expect(screen.getByText("not reported")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Copy debug id/ })).toBeNull();
  });

  it("copies the request id from the correlation panel", async () => {
    table([log("a", { requestId: "req-9" })]);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand request GET /v2/checkout/orders/a",
      }),
    );

    await clickCopy("Copy request id req-9");

    expect(writeText).toHaveBeenCalledWith("req-9");
    expect(screen.getByText("Copied")).toBeTruthy();
  });

  it("copies the debug id a replay answer carries", async () => {
    vi.mocked(replayRecordedRequest).mockResolvedValue({
      success: true,
      status: 202,
      responseBody: "{}",
      debugId: "dbg-replay-1",
    });
    table([log("a")]);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand request GET /v2/checkout/orders/a",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Replay" }));
    fireEvent.click(screen.getByRole("button", { name: "Send replay" }));

    await screen.findByRole("button", {
      name: "Copy debug id dbg-replay-1",
    });
    await clickCopy("Copy debug id dbg-replay-1");

    expect(writeText).toHaveBeenCalledWith("dbg-replay-1");
  });
});

describe("the test scenario a call was sent under (#351)", () => {
  function expand(id: string) {
    fireEvent.click(
      screen.getByRole("button", {
        name: `Expand request GET /v2/checkout/orders/${id}`,
      }),
    );
  }

  it("links the recorded call back to its scenario, on the operation it called", () => {
    table([log("ORD-7", { scenarioId: "mock-INVALID_RESOURCE_ID" })]);
    expand("ORD-7");

    const link = screen.getByRole("link", {
      name: "Open the scenario INVALID_RESOURCE_ID in the API Explorer",
    });
    expect(link.getAttribute("href")).toBe(
      "/dashboard/explorer?op=GET%20%2Fv2%2Fcheckout%2Forders%2F%7Bid%7D&scenario=mock-INVALID_RESOURCE_ID",
    );
  });

  it("says so when this build no longer lists the scenario, rather than linking nowhere", () => {
    table([log("ORD-8", { scenarioId: "mock-RETIRED_CODE" })]);
    expand("ORD-8");

    expect(
      screen.getByText(/which this version of PayPal Emulator no longer lists/),
    ).toBeTruthy();
    expect(
      screen.queryByRole("link", { name: /Open the scenario/ }),
    ).toBeNull();
  });

  it("says nothing about scenarios for a call sent under none", () => {
    table([log("ORD-9")]);
    expand("ORD-9");
    expect(screen.queryByText(/test scenario/)).toBeNull();
  });
});

describe("the answer's recorded headers (#1220)", () => {
  function expanded(entry: ApiLogEntry): string {
    table([entry]);
    fireEvent.click(
      screen.getByRole("button", {
        name: `Expand request GET /v2/checkout/orders/${entry.id}`,
      }),
    );
    const label = screen.getByText("Response headers");
    return label.closest("section")?.querySelector("pre")?.textContent ?? "";
  }

  it("lists the headers the row recorded, right after the request's", () => {
    const text = expanded(
      log("ORD-429", {
        status: 429,
        responseHeaders: {
          "content-type": "application/json",
          "retry-after": "1",
        },
      }),
    );
    expect(text).toBe("content-type: application/json\nretry-after: 1");

    // Directly after the request headers, as the section beside it.
    const request = screen.getByText("Request headers").closest("section");
    expect(request?.nextElementSibling).toBe(
      screen.getByText("Response headers").closest("section"),
    );
  });

  it("says an answer carried none of them", () => {
    expect(expanded(log("ORD-NONE", { responseHeaders: {} }))).toBe(
      "(none of the recorded headers were sent)",
    );
  });

  it("says an older row never recorded them", () => {
    expect(expanded(log("ORD-OLD"))).toBe(
      "Not recorded: this call was logged before PayPal Emulator stored response headers.",
    );
  });

  it("says PayPal Emulator's own credential check never stores them, rather than calling the row old", () => {
    expect(expanded(log(`${CONNECTION_TEST_LOG_ID_PREFIX}abc`))).toBe(
      "Not recorded: PayPal Emulator's own credential checks do not store response headers.",
    );
  });
});

describe("why a verification answered FAILURE (#1268)", () => {
  function open(entry: ApiLogEntry): void {
    table([entry]);
    fireEvent.click(
      screen.getByRole("button", {
        name: `Expand request GET /v2/checkout/orders/${entry.id}`,
      }),
    );
  }

  it("writes the reason header out as a sentence, above the response body", () => {
    open(
      log("VERIFY-FAILED", {
        responseBody: '{"verification_status":"FAILURE"}',
        responseHeaders: {
          "content-type": "application/json",
          "x-paypal-emulator-verification-reason": "body-modified",
        },
      }),
    );
    const line = screen.getByTestId("verification-reason");
    expect(line.textContent).toBe(
      "Why FAILURE: webhook_event is not the body you received, byte for byte. Post it back exactly as received: parsing and re-serializing it can change it.",
    );
    // Read before the body it explains.
    const body = screen.getByText("Response body").closest("section");
    expect(line.nextElementSibling).toBe(body);
  });

  it("says nothing for a row without the header, or with a code this build does not know", () => {
    open(log("VERIFY-OK", { responseHeaders: {} }));
    expect(screen.queryByTestId("verification-reason")).toBeNull();
    cleanup();
    open(
      log("VERIFY-NEWER", {
        responseHeaders: {
          "x-paypal-emulator-verification-reason": "from-a-newer-build",
        },
      }),
    );
    expect(screen.queryByTestId("verification-reason")).toBeNull();
  });
});

describe("who sent the call (#1239, #1243)", () => {
  function correlation(entry: ApiLogEntry): string {
    table([entry]);
    fireEvent.click(
      screen.getByRole("button", {
        name: `Expand request GET /v2/checkout/orders/${entry.id}`,
      }),
    );
    const label = screen.getByText("Correlation");
    return label.closest("section")?.textContent ?? "";
  }

  it.each([
    ["mcp", "MCP tool"],
    ["dashboard", "Dashboard action"],
  ] as const)("names a %s row as PayPal Emulator's own", (origin, label) => {
    expect(correlation(log("ORD-SENDER", { origin }))).toContain(
      `Sent by PayPal Emulator (${label}), not by your app, so Health and the Overview's first session card do not count it.`,
    );
  });

  it("shows the User-Agent the caller sent", () => {
    expect(
      correlation(log("ORD-UA", { userAgent: "PayPal-Node-SDK/1.0" })),
    ).toContain("User-Agent: PayPal-Node-SDK/1.0");
  });

  it("reads a readable assertion back as the merchant it named, and links the forwarded headers", () => {
    const text = correlation(
      log("ORD-ASSERT", {
        authAssertion: {
          alg: "none",
          signed: false,
          iss: "client_id",
          payer_id: "merchant_payer_id",
        },
      }),
    );
    expect(text).toContain(
      "Sent with PayPal-Auth-Assertion for payer_id merchant_payer_id, issued by client_id (unsigned). The proxy does not forward this header, so the call was answered as the account that owns the access token, not as that merchant.",
    );
    expect(
      screen
        .getByRole("link", { name: "See which headers are forwarded" })
        .getAttribute("href"),
    ).toBe("/docs/api-proxy#forwarded-headers");
  });

  it("names the email when the assertion carries no payer_id, and a signed one's alg", () => {
    expect(
      correlation(
        log("ORD-EMAIL", {
          authAssertion: {
            alg: "HS256",
            signed: true,
            email: "merchant@example.com",
          },
        }),
      ),
    ).toContain(
      "Sent with PayPal-Auth-Assertion for email merchant@example.com (signed, HS256).",
    );
  });

  it("says for no merchant when the assertion names neither", () => {
    expect(
      correlation(
        log("ORD-NOBODY", { authAssertion: { alg: "none", signed: false } }),
      ),
    ).toContain("Sent with PayPal-Auth-Assertion for no merchant (unsigned).");
  });

  it("says an unreadable assertion is not a readable JWT", () => {
    const text = correlation(
      log("ORD-GARBLED", { authAssertion: { unreadable: true } }),
    );
    expect(text).toContain(
      "Sent with a PayPal-Auth-Assertion that is not a readable JWT. The proxy does not forward this header.",
    );
    expect(
      screen.getByRole("link", { name: "See which headers are forwarded" }),
    ).toBeTruthy();
  });

  it("shows neither line for a row that recorded neither", () => {
    const text = correlation(log("ORD-PLAIN"));
    expect(text).not.toContain("User-Agent");
    expect(text).not.toContain("PayPal-Auth-Assertion");
    expect(
      screen.queryByRole("link", { name: "See which headers are forwarded" }),
    ).toBeNull();
  });
});

describe("PayPal's sandbox status page on a failure that may be PayPal's (#1033)", () => {
  const STATUS_PAGE = "https://www.paypal-status.com/product/sandbox";
  const statusLink = () =>
    screen.queryByRole("link", {
      name: "PayPal sandbox status (opens in a new tab)",
    });

  /** One failed call, expanded so its explanation renders. */
  function expandFailed(over: Partial<ApiLogEntry>) {
    table([log("F", over)]);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand request GET /v2/checkout/orders/F",
      }),
    );
    expect(screen.getByText("What this error means")).toBeTruthy();
  }

  it.each([
    ["a 503 with no PayPal body", 503, "<html>Service Unavailable</html>"],
    [
      "a 500 naming INTERNAL_SERVICE_ERROR",
      500,
      JSON.stringify({ name: "INTERNAL_SERVICE_ERROR", debug_id: "f00d" }),
    ],
    ["no answer at all (status 0)", 0, "Target did not answer within 30s"],
  ])(
    "links it once for a sandbox call with %s, in a new tab",
    (_, status, responseBody) => {
      expandFailed({ target: "sandbox", status, responseBody });

      const link = statusLink();
      expect(link?.getAttribute("href")).toBe(STATUS_PAGE);
      expect(link?.getAttribute("target")).toBe("_blank");
      expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
      // The button sits beside the link, and rendering it asks nothing.
      expect(
        screen.getAllByRole("button", { name: "Check PayPal status" }),
      ).toHaveLength(1);
      expect(checkPayPalSandboxStatus).not.toHaveBeenCalled();
    },
  );

  it("boundary: links it once for a call whose body names two catalogued issues", () => {
    expandFailed({
      target: "sandbox",
      status: 500,
      responseBody: JSON.stringify({
        name: "INTERNAL_SERVICE_ERROR",
        details: [{ issue: "INSTRUMENT_DECLINED" }],
      }),
    });

    // Two explanation cards, each with PayPal's docs, and one status link.
    expect(
      screen.getAllByRole("link", {
        name: "PayPal docs (opens in a new tab)",
      }),
    ).toHaveLength(2);
    expect(
      screen.getAllByRole("link", {
        name: "PayPal sandbox status (opens in a new tab)",
      }),
    ).toHaveLength(1);
  });

  it.each([
    ["sandbox", 499],
    ["sandbox", 422],
    ["sandbox", 403],
    ["emulator", 503],
    ["emulator", 500],
    ["emulator", 0],
    ["cassette", 503],
    ["cassette", 0],
    // A target this build does not know: the row still renders, unlinked.
    ["unknown-target", 503],
  ])(
    "boundary: no link for a %s call answered %i, and the explanation still renders",
    (target, status) => {
      expandFailed({ target, status, responseBody: "{}" });

      expect(statusLink()).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Check PayPal status" }),
      ).toBeNull();
    },
  );
});

describe("the inspector's invalid_client card on a sandbox exchange (#1192)", () => {
  function expandExchange(over: Partial<ApiLogEntry>) {
    table([
      log("T", {
        method: "POST",
        path: "/v1/oauth2/token",
        status: 401,
        target: "sandbox",
        responseBody: JSON.stringify({
          error: "invalid_client",
          error_description: "Client Authentication failed",
        }),
        ...over,
      }),
    ]);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand request POST /v1/oauth2/token",
      }),
    );
  }

  it("names the emulator pair in its cause and fix when the row was stamped with it", () => {
    expandExchange({ credentialKind: "emulator-pair" });
    expect(
      screen.getByText(
        "Your app sent PayPal Emulator's paypal-emulator-mock pair, which only the local emulator accepts.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Put your sandbox app's client id and secret in your app's .env, restart it, and mint a new token through the proxy.",
      ),
    ).toBeTruthy();
  });

  it("boundary: a row recorded before the stamp keeps the catalog's cause", () => {
    expandExchange({});
    expect(
      screen.getByText(/or the emulator's paypal-emulator-mock pair still in/),
    ).toBeTruthy();
  });
});
