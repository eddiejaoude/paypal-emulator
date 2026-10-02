/**
 * Studio's v6 web SDK shim (lib/sdk-shim/browser.ts).
 *
 * One test runs the RENDERED script through an indirect eval, which sees only
 * the global scope: that is what a developer's page gives it, so a reference
 * the serialized function makes to anything in its module fails there. The
 * rest call the function itself, so a failure points at a line.
 *
 * The popup here is an iframe's window, which is a real Window that jsdom
 * can post from; it cannot navigate, so the approve page itself is
 * e2e/sdk-shim.spec.ts's job. What this file holds is every rule the page
 * and the shim agree on: what is eligible, what createInstance refuses,
 * what an unimplemented component says, which start() calls fail before a
 * window opens, which messages are ignored, and that the callback that
 * fires is the one Studio's record says.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installPayPalShim,
  renderShimScript,
  type ShimConfig,
} from "@/lib/sdk-shim/browser";

const CONFIG: ShimConfig = {
  revision: "1",
  shimId: "v6/1",
  studioOrigin: "http://localhost:2999",
  approvePath: "/approve",
  approvalUrl: "http://localhost:2999/api/sdk-shim/v6/1/approval",
  messageSource: "paypal-studio-sdk-shim",
  params: { shim: "studio_sdk_shim", openerOrigin: "studio_opener_origin" },
  unavailable: null,
};

interface Eligibility {
  isEligible: (method: string) => boolean;
  getDetails: (method: string) => { canBeVaulted: boolean };
}

interface Session {
  start: (
    presentation?: { presentationMode: string },
    pending?: Promise<unknown>,
  ) => Promise<void>;
  cancel: () => void;
  destroy: () => void;
}

interface Instance {
  findEligibleMethods: (options?: object) => Promise<Eligibility>;
  hydrateEligibleMethods: (response: object) => Eligibility;
  createPayPalOneTimePaymentSession: (options: object) => Session;
  createPayPalSavePaymentSession: (options: object) => Session;
  createVenmoOneTimePaymentSession: (options: object) => Session;
  createPayPalSubscriptionPaymentSession: (options: object) => Session;
}

interface Namespace {
  version: string;
  createInstance: (options: object) => Promise<Instance>;
}

function isNamespace(value: unknown): value is Namespace {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "createInstance") === "function"
  );
}

function installed(): Namespace {
  const ns: unknown = Reflect.get(window, "paypal");
  if (!isNamespace(ns))
    throw new Error("the shim did not install window.paypal");
  return ns;
}

function install(config: ShimConfig = CONFIG): Namespace {
  installPayPalShim(config);
  return installed();
}

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  Reflect.deleteProperty(window, "paypal");
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("loading the script", () => {
  it("runs as served, with nothing but browser globals around it", async () => {
    // Indirect eval: global scope only, exactly as a <script> runs.
    (0, eval)(renderShimScript(CONFIG));
    const instance = await installed().createInstance({
      clientId: "studio-mock",
      components: ["paypal-payments"],
    });
    expect((await instance.findEligibleMethods()).isEligible("paypal")).toBe(
      true,
    );
  });

  it("installs window.paypal with a version that names the shim, and says so in the console", () => {
    const ns = install();
    expect(ns.version).toBe("6.0.0-studio.1");
    expect(vi.mocked(console.info).mock.calls.flat().join(" ")).toContain(
      "not PayPal's SDK",
    );
  });

  it("keeps the first copy when the page loads it twice", () => {
    install();
    const first = Reflect.get(window, "paypal");
    install();
    expect(Reflect.get(window, "paypal")).toBe(first);
  });
});

describe("createInstance", () => {
  it.each([
    ["clientId", { clientId: "studio-mock" }],
    ["clientToken", { clientToken: "any-token" }],
  ])("accepts any non-empty %s", async (_, credential) => {
    const instance = await install().createInstance({
      ...credential,
      components: ["paypal-payments"],
    });
    expect(typeof instance.findEligibleMethods).toBe("function");
  });

  it.each([
    ["neither credential", { components: ["paypal-payments"] }],
    ["an empty clientId", { clientId: "", components: ["paypal-payments"] }],
    [
      "both credentials",
      { clientId: "a", clientToken: "b", components: ["paypal-payments"] },
    ],
    ["no components", { clientId: "a" }],
    ["an empty components list", { clientId: "a", components: [] }],
  ])("refuses %s", async (_, options) => {
    await expect(install().createInstance(options)).rejects.toMatchObject({
      name: "StudioSdkShimError",
      code: "ERR_INVALID_OPTIONS",
    });
  });

  it("refuses with Studio's reason when Studio is not offline", async () => {
    const ns = install({
      ...CONFIG,
      unavailable: "Studio shows sandbox data.",
    });
    await expect(
      ns.createInstance({ clientId: "a", components: ["paypal-payments"] }),
    ).rejects.toMatchObject({
      code: "ERR_STUDIO_NOT_OFFLINE",
      message: "Studio shows sandbox data.",
    });
  });
});

describe("eligibility", () => {
  it.each(["paypal-payments", "paypal-subscriptions"])(
    "reports paypal eligible, and nothing else, with %s loaded",
    async (component) => {
      const instance = await install().createInstance({
        clientId: "a",
        components: [component],
      });
      const methods = await instance.findEligibleMethods({
        currencyCode: "USD",
      });
      expect(methods.isEligible("paypal")).toBe(true);
      expect(methods.getDetails("paypal")).toEqual({ canBeVaulted: true });
      for (const other of [
        "paylater",
        "credit",
        "venmo",
        "applepay",
        "googlepay",
        "advanced_cards",
        "ideal",
      ]) {
        expect(methods.isEligible(other)).toBe(false);
      }
    },
  );

  it("reports paypal ineligible when only unimplemented components are loaded, and still answers getDetails", async () => {
    const instance = await install().createInstance({
      clientToken: "a",
      components: ["paypal-saved-payment-methods", "paypal-messages"],
    });
    const methods = await instance.findEligibleMethods();
    expect(methods.isEligible("paypal")).toBe(false);
    // PayPal's savedPaymentMethods example destructures this before it
    // checks eligibility, so an undefined here would throw on its page.
    expect(methods.getDetails("paypal")).toEqual({ canBeVaulted: false });
  });

  it("hydrates paypal only when the server's response lists it", async () => {
    const instance = await install().createInstance({
      clientId: "a",
      components: ["paypal-payments"],
    });
    expect(
      instance
        .hydrateEligibleMethods({ eligible_methods: { paypal: {} } })
        .isEligible("paypal"),
    ).toBe(true);
    expect(
      instance
        .hydrateEligibleMethods({ eligible_methods: { venmo: {} } })
        .isEligible("paypal"),
    ).toBe(false);
  });
});

describe("unimplemented components", () => {
  it("throws an error naming the method and the sandbox SDK, not a TypeError", async () => {
    const instance = await install().createInstance({
      clientId: "a",
      components: ["venmo-payments"],
    });
    expect(() => instance.createVenmoOneTimePaymentSession({})).toThrow(
      expect.objectContaining({
        name: "StudioSdkShimError",
        code: "ERR_COMPONENT_UNSUPPORTED",
        message: expect.stringContaining(
          "https://www.sandbox.paypal.com/web-sdk/v6/core",
        ),
      }),
    );
  });

  it("names the missing component when a supported session is asked for without it", async () => {
    const instance = await install().createInstance({
      clientId: "a",
      components: ["paypal-payments"],
    });
    expect(() => instance.createPayPalSubscriptionPaymentSession({})).toThrow(
      /needs the "paypal-subscriptions" component/,
    );
  });
});

describe("start() failures before any window opens", () => {
  async function session(): Promise<Session> {
    const instance = await install().createInstance({
      clientId: "a",
      components: ["paypal-payments"],
    });
    return instance.createPayPalOneTimePaymentSession({});
  }

  it.each(["redirect", "payment-handler", "direct-app-switch"])(
    "refuses presentationMode %s and opens nothing",
    async (presentationMode) => {
      const open = vi.spyOn(window, "open");
      await expect(
        (await session()).start(
          { presentationMode },
          Promise.resolve({ orderId: "ORD-1" }),
        ),
      ).rejects.toMatchObject({ code: "ERR_PRESENTATION_MODE_UNSUPPORTED" });
      expect(open).not.toHaveBeenCalled();
    },
  );

  it("refuses a start() without the create promise", async () => {
    const open = vi.spyOn(window, "open");
    await expect(
      (await session()).start({ presentationMode: "auto" }),
    ).rejects.toMatchObject({ code: "ERR_MISSING_PROMISE" });
    expect(open).not.toHaveBeenCalled();
  });

  it("says how to fix a blocked popup", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    await expect(
      (await session()).start(
        { presentationMode: "popup" },
        Promise.resolve({ orderId: "ORD-1" }),
      ),
    ).rejects.toMatchObject({
      code: "ERR_POPUP_BLOCKED",
      message: expect.stringContaining("inside the click handler"),
    });
  });
});

describe("the approval round trip", () => {
  /** A real Window to stand for the popup: an iframe's, which jsdom can post from. */
  function popupWindow(): Window {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const popup = frame.contentWindow;
    if (!popup) throw new Error("jsdom gave the iframe no window");
    vi.spyOn(window, "open").mockReturnValue(popup);
    return popup;
  }

  function studioSays(body: object, status = 200) {
    return vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json(body, { status }));
  }

  function choose(popup: Window, token: string): void {
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: CONFIG.studioOrigin,
        source: popup,
        data: { source: CONFIG.messageSource, token },
      }),
    );
  }

  async function instance(): Promise<Instance> {
    return install().createInstance({
      clientId: "a",
      components: ["paypal-payments", "paypal-subscriptions"],
    });
  }

  it.each([
    ["one-time", "createPayPalOneTimePaymentSession", "orderId", "ORD-1"],
    ["save", "createPayPalSavePaymentSession", "vaultSetupToken", "SETUP-1"],
    [
      "subscription",
      "createPayPalSubscriptionPaymentSession",
      "subscriptionId",
      "I-1",
    ],
  ] as const)(
    "%s: onApprove gets the id back once Studio says the buyer approved it",
    async (_, factory, field, id) => {
      const fetched = studioSays({ approved: true, status: "APPROVED" });
      const popup = popupWindow();
      const onApprove = vi.fn();
      const onComplete = vi.fn();
      const session = (await instance())[factory]({ onApprove, onComplete });

      const started = session.start(
        { presentationMode: "auto" },
        Promise.resolve({ [field]: id }),
      );
      await vi.waitFor(() => {
        choose(popup, id);
        expect(onApprove).toHaveBeenCalled();
      });
      await started;

      expect(fetched).toHaveBeenCalledWith(
        `${CONFIG.approvalUrl}?token=${id}`,
        expect.objectContaining({ credentials: "omit" }),
      );
      expect(onApprove).toHaveBeenCalledWith({
        [field]: id,
        fundingSource: "paypal",
      });
      expect(onComplete).toHaveBeenCalledWith({
        paymentSessionState: "approved",
      });
    },
  );

  it("runs onCancel, not onApprove, when Studio says the buyer did not approve", async () => {
    studioSays({ approved: false, status: "PENDING" });
    popupWindow();
    const onApprove = vi.fn();
    const onCancel = vi.fn();
    const onComplete = vi.fn();
    const session = (await instance()).createPayPalOneTimePaymentSession({
      onApprove,
      onCancel,
      onComplete,
    });

    const started = session.start(
      { presentationMode: "popup" },
      Promise.resolve({ orderId: "ORD-2" }),
    );
    await vi.waitFor(() => {
      session.cancel();
      expect(onCancel).toHaveBeenCalled();
    });
    await started;

    expect(onCancel).toHaveBeenCalledWith({ orderId: "ORD-2" });
    expect(onApprove).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledWith({
      paymentSessionState: "canceled",
    });
  });

  it("asks Studio when the buyer closes the popup without choosing", async () => {
    studioSays({ approved: false, status: "PENDING" });
    const popup = popupWindow();
    let closed = false;
    Object.defineProperty(popup, "closed", { get: () => closed });
    const onCancel = vi.fn();
    const session = (await instance()).createPayPalOneTimePaymentSession({
      onCancel,
    });

    const started = session.start(
      { presentationMode: "auto" },
      Promise.resolve({ orderId: "ORD-3" }),
    );
    closed = true;
    await started;
    expect(onCancel).toHaveBeenCalledWith({ orderId: "ORD-3" });
  });

  it("ignores a message from another origin, another window, or about another token", async () => {
    const fetched = studioSays({ approved: true, status: "APPROVED" });
    const popup = popupWindow();
    const onApprove = vi.fn();
    const listening = vi.spyOn(window, "addEventListener");
    const session = (await instance()).createPayPalOneTimePaymentSession({
      onApprove,
    });
    const started = session.start(
      { presentationMode: "auto" },
      Promise.resolve({ orderId: "ORD-4" }),
    );
    await vi.waitFor(() =>
      expect(listening).toHaveBeenCalledWith("message", expect.any(Function)),
    );

    const data = { source: CONFIG.messageSource, token: "ORD-4" };
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "http://localhost:6666",
        source: popup,
        data,
      }),
    );
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: CONFIG.studioOrigin,
        source: window,
        data,
      }),
    );
    choose(popup, "ORD-OTHER");
    session.destroy();
    await started;

    expect(fetched).not.toHaveBeenCalled();
    expect(onApprove).not.toHaveBeenCalled();
  });

  it("hands an onApprove failure to onError, and Studio's refusal too", async () => {
    studioSays({ approved: true, status: "APPROVED" });
    let popup = popupWindow();
    const captureFailed = new Error("Order capture failed");
    const onError = vi.fn();
    const onComplete = vi.fn();
    const failing = (await instance()).createPayPalOneTimePaymentSession({
      onApprove: () => Promise.reject(captureFailed),
      onError,
      onComplete,
    });
    let started = failing.start(
      { presentationMode: "auto" },
      Promise.resolve({ orderId: "ORD-5" }),
    );
    await vi.waitFor(() => {
      choose(popup, "ORD-5");
      expect(onError).toHaveBeenCalledWith(captureFailed);
    });
    await started;
    expect(onComplete).toHaveBeenCalledWith({ paymentSessionState: "error" });

    vi.restoreAllMocks();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    studioSays(
      { name: "STUDIO_TOKEN_NOT_FOUND", message: "Studio holds no ORD-6." },
      404,
    );
    popup = popupWindow();
    const refused = vi.fn();
    const session = (await instance()).createPayPalOneTimePaymentSession({
      onError: refused,
    });
    started = session.start(
      { presentationMode: "auto" },
      Promise.resolve({ orderId: "ORD-6" }),
    );
    await vi.waitFor(() => {
      choose(popup, "ORD-6");
      expect(refused).toHaveBeenCalled();
    });
    await started;
    expect(refused).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "ERR_APPROVAL_UNREADABLE",
        message: "Studio holds no ORD-6.",
      }),
    );
  });

  it("closes the popup and rejects start() when the create promise fails or carries no id", async () => {
    const popup = popupWindow();
    const close = vi.spyOn(popup, "close");
    const session = (await instance()).createPayPalOneTimePaymentSession({});
    const createFailed = new Error("Order creation failed");

    await expect(
      session.start({ presentationMode: "auto" }, Promise.reject(createFailed)),
    ).rejects.toBe(createFailed);
    await expect(
      session.start(
        { presentationMode: "auto" },
        Promise.resolve({ id: "ORD-7" }),
      ),
    ).rejects.toMatchObject({ code: "ERR_MISSING_ID" });
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("refuses a second start() while the popup is open, and brings it forward", async () => {
    studioSays({ approved: false, status: "PENDING" });
    const popup = popupWindow();
    const focus = vi.spyOn(popup, "focus").mockImplementation(() => undefined);
    const listening = vi.spyOn(window, "addEventListener");
    const session = (await instance()).createPayPalOneTimePaymentSession({});
    const first = session.start(
      { presentationMode: "auto" },
      Promise.resolve({ orderId: "ORD-8" }),
    );
    await vi.waitFor(() =>
      expect(listening).toHaveBeenCalledWith("message", expect.any(Function)),
    );
    await expect(
      session.start(
        { presentationMode: "auto" },
        Promise.resolve({ orderId: "ORD-9" }),
      ),
    ).rejects.toMatchObject({ code: "ERR_SESSION_ACTIVE" });
    expect(focus).toHaveBeenCalled();
    session.destroy();
    await first;
  });
});

describe("<paypal-button>", () => {
  function button(attributes: Record<string, string>): HTMLElement {
    install();
    const host = document.createElement("paypal-button");
    for (const [name, value] of Object.entries(attributes)) {
      host.setAttribute(name, value);
    }
    document.body.append(host);
    return host;
  }

  function inner(host: HTMLElement): HTMLButtonElement {
    const found = host.shadowRoot?.querySelector("button");
    if (!found) throw new Error("no button rendered");
    return found;
  }

  it.each([
    ["pay", "Pay with PayPal"],
    ["subscribe", "Subscribe with PayPal"],
    ["", "PayPal"],
  ])("labels type=%j as %s and says it is Studio's", (type, label) => {
    const text = inner(button({ type })).textContent;
    expect(text).toContain(label);
    expect(text).toContain("Studio offline checkout");
  });

  it("delivers a click on its button to the page's listener on the element", () => {
    const host = button({ type: "pay" });
    const clicked = vi.fn();
    host.addEventListener("click", clicked);
    inner(host).click();
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it("stays hidden while the page's hidden attribute is set", () => {
    const host = button({ type: "pay", hidden: "" });
    const rule = host.shadowRoot?.querySelector("style")?.textContent ?? "";
    // jsdom computes no layout, so the contract is the rule itself: without
    // it, :host{display:block} would beat the UA's [hidden] rule.
    expect(rule).toContain(":host([hidden]){display:none}");
  });

  it("disables its button with the disabled attribute", () => {
    const host = button({ type: "pay", disabled: "" });
    expect(inner(host).disabled).toBe(true);
    host.removeAttribute("disabled");
    expect(inner(host).disabled).toBe(false);
  });
});
