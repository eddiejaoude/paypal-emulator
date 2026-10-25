/**
 * PayPal Emulator's offline stand-in for PayPal's v6 web SDK (#620).
 *
 * PayPal's bundle cannot run against the emulator: it insists on being
 * served from www.sandbox.paypal.com and, before it opens any checkout
 * window, looks the order up there, where an emulator order does not exist
 * (#308 has the traces). A page that swaps its one `<script src>` for
 * PayPal Emulator's shim gets this instead: the same `window.paypal.createInstance`
 * surface for the flows whose only paypal.com dependency is the buyer's
 * approval, with that approval on PayPal Emulator's own /approve page.
 *
 * What it implements, read against @paypal/paypal-js 11.2.0 `types/v6`
 * (the published types for the SDK's public surface):
 *
 *   - `createInstance` with `clientId` or `clientToken` (any non-empty value,
 *     the way the emulator accepts any credentials) and `components`.
 *   - `findEligibleMethods` / `hydrateEligibleMethods`: `paypal` is eligible
 *     when `paypal-payments` or `paypal-subscriptions` is loaded; every other
 *     funding source is ineligible, because each depends on a third party
 *     the shim could only fake (Apple, Google, Venmo, card networks) or on
 *     PayPal's own data about a real buyer (Pay Later, Credit).
 *   - `createPayPalOneTimePaymentSession`, `createPayPalSavePaymentSession`
 *     and `createPayPalSubscriptionPaymentSession`, whose `start()` takes
 *     the app's own create promise, opens PayPal Emulator's approve page as the
 *     popup, and calls `onApprove` / `onCancel` / `onError` / `onComplete`
 *     with the documented data shapes.
 *   - `<paypal-button>`, so the sample pages have something to click.
 *
 * Every other `create*` method throws a `PayPalEmulatorSdkShimError` that names the
 * method and says to test it against PayPal's sandbox, rather than
 * returning something that pretends.
 *
 * This function is SERIALIZED: the core route sends
 * `(${installPayPalShim.toString()})(config)` to the browser, so it runs on
 * the developer's page with nothing from this module around it. It must not
 * reference anything outside its own body except browser globals; everything
 * it needs from PayPal Emulator arrives in `config`. tests/component/sdk-shim.test.tsx
 * evaluates the rendered script in a scope with no access to this module, so
 * a stray reference fails there rather than on a developer's page.
 */

/** What the serving route tells the shim about the PayPal Emulator that served it. */
export interface ShimConfig {
  /** SDK_SHIM_REVISION. */
  revision: string;
  /** SDK_SHIM_ID, sent as the popup's `shim` parameter. */
  shimId: string;
  /** The origin the script was loaded from: where /approve and the approval endpoint live. */
  paypalEmulatorOrigin: string;
  /** "/approve". */
  approvePath: string;
  /** Absolute URL of the approval endpoint. */
  approvalUrl: string;
  /** SDK_SHIM_MESSAGE_SOURCE. */
  messageSource: string;
  /** SDK_SHIM_PARAMS. */
  params: { shim: string; openerOrigin: string };
  /** Why the shim cannot serve right now (PayPal Emulator is not offline), or null. */
  unavailable: string | null;
}

/** The callbacks a payment session's options may carry (types/v6 base-component.d.ts). */
interface SessionOptions {
  onApprove?: (data: Record<string, string>) => unknown;
  onCancel?: (data: Record<string, string>) => unknown;
  onComplete?: (data: {
    paymentSessionState: "approved" | "canceled" | "error";
  }) => unknown;
  onError?: (error: Error) => unknown;
  onShippingAddressChange?: unknown;
  onShippingOptionsChange?: unknown;
}

export function installPayPalShim(config: ShimConfig): void {
  const SANDBOX_SDK = "https://www.sandbox.paypal.com/web-sdk/v6/core";
  const SUPPORTED_COMPONENTS: Record<string, true> = {
    "paypal-payments": true,
    "paypal-subscriptions": true,
  };
  // "modal" opens the same popup: PayPal Emulator's pages refuse to be framed
  // (frame-ancestors 'none' in next.config.ts), and PayPal's own "auto"
  // already chooses between the two.
  const POPUP_MODES: Record<string, true> = {
    auto: true,
    popup: true,
    modal: true,
  };
  const POPUP_CLOSED_CHECK_MS = 500;
  const SESSION_METHODS: Record<string, string> = {
    createPayPalOneTimePaymentSession: "paypal-payments",
    createPayPalSavePaymentSession: "paypal-payments",
    createPayPalSubscriptionPaymentSession: "paypal-subscriptions",
  };

  type Kind = "order" | "save" | "subscription";
  /** The field the app's create promise resolves with, and onApprove carries back. */
  const ID_FIELD: Record<Kind, string> = {
    order: "orderId",
    save: "vaultSetupToken",
    subscription: "subscriptionId",
  };

  interface Active {
    popup: Window;
    id: string;
    resolve: () => void;
    timer: number;
    onMessage: (event: MessageEvent) => void;
  }

  const existing: unknown = Reflect.get(window, "paypal");
  if (
    typeof existing === "object" &&
    existing !== null &&
    Reflect.get(existing, "paypalEmulatorShim") !== undefined
  ) {
    return;
  }

  function notice(message: string): void {
    console.info(`[PayPal Emulator SDK shim] ${message}`);
  }

  function shimError(code: string, message: string): Error {
    return Object.assign(new Error(message), {
      name: "PayPalEmulatorSdkShimError",
      code,
      isRecoverable: false,
    });
  }

  function eligibility(paypal: boolean) {
    return {
      isEligible: (method: unknown) => paypal && method === "paypal",
      getDetails: (method: unknown) => ({
        canBeVaulted: paypal && method === "paypal",
      }),
    };
  }

  function createSession(kind: Kind, options: SessionOptions | undefined) {
    const field = ID_FIELD[kind];
    const callbacks: SessionOptions = options ?? {};
    let active: Active | null = null;

    for (const name of [
      "onShippingAddressChange",
      "onShippingOptionsChange",
    ] as const) {
      if (callbacks[name] !== undefined) {
        notice(
          `${name} is never called: PayPal Emulator's approve page offers the buyer ` +
            "no shipping choices.",
        );
      }
    }

    function teardown(current: Active): void {
      window.removeEventListener("message", current.onMessage);
      window.clearInterval(current.timer);
      if (!current.popup.closed) current.popup.close();
      active = null;
    }

    /**
     * The buyer chose, or closed the window: ask PayPal Emulator what the token's
     * status is now, and call the matching callback. The popup's message
     * only says WHEN to ask, so nothing but PayPal Emulator's own record can fire
     * onApprove.
     */
    async function settle(current: Active): Promise<void> {
      if (active !== current) return;
      teardown(current);
      let state: "approved" | "canceled" | "error";
      try {
        const res = await fetch(
          `${config.approvalUrl}?token=${encodeURIComponent(current.id)}`,
          { cache: "no-store", credentials: "omit" },
        );
        const body: unknown = await res.json();
        const answer = typeof body === "object" && body !== null ? body : {};
        if (!res.ok) {
          const message = Reflect.get(answer, "message");
          throw shimError(
            "ERR_APPROVAL_UNREADABLE",
            typeof message === "string"
              ? message
              : `PayPal Emulator answered ${res.status} when asked whether ${current.id} was approved.`,
          );
        }
        if (Reflect.get(answer, "approved") === true) {
          await callbacks.onApprove?.({
            [field]: current.id,
            fundingSource: "paypal",
          });
          state = "approved";
        } else {
          await callbacks.onCancel?.({ [field]: current.id });
          state = "canceled";
        }
      } catch (error) {
        state = "error";
        const failure =
          error instanceof Error
            ? error
            : shimError("ERR_CALLBACK_FAILED", String(error));
        if (callbacks.onError) callbacks.onError(failure);
        else console.error(failure);
      }
      callbacks.onComplete?.({ paymentSessionState: state });
      current.resolve();
    }

    async function start(
      presentation?: { presentationMode?: string },
      pending?: PromiseLike<unknown>,
    ): Promise<void> {
      // Everything up to window.open runs synchronously inside the buyer's
      // click, which is what lets the browser allow the popup. That is why
      // PayPal's samples pass the create PROMISE rather than awaiting it.
      const mode = presentation?.presentationMode ?? "auto";
      if (POPUP_MODES[mode] !== true) {
        throw shimError(
          "ERR_PRESENTATION_MODE_UNSUPPORTED",
          `PayPal Emulator's offline checkout opens as a popup, so presentationMode ` +
            `"${mode}" is not available. Use "auto", "popup" or "modal", or ` +
            `test "${mode}" against PayPal's sandbox with ${SANDBOX_SDK}.`,
        );
      }
      if (active) {
        active.popup.focus();
        throw shimError(
          "ERR_SESSION_ACTIVE",
          "This payment session already has a checkout window open. Finish " +
            "or close it, then start again.",
        );
      }
      if (!pending || typeof pending.then !== "function") {
        throw shimError(
          "ERR_MISSING_PROMISE",
          `start() needs the promise your create function returned, ` +
            `resolving to { ${field} }.`,
        );
      }
      const popup = window.open(
        "",
        "paypal-emulator-paypal-checkout",
        "popup,width=480,height=720",
      );
      if (!popup) {
        throw shimError(
          "ERR_POPUP_BLOCKED",
          "The browser blocked PayPal Emulator's checkout window. Call start() " +
            "inside the click handler without awaiting anything first, and " +
            "allow popups for this page.",
        );
      }
      popup.document.title = "PayPal Emulator offline checkout";
      popup.document.body.textContent =
        "Opening PayPal Emulator's offline checkout...";

      let resolved: unknown;
      try {
        resolved = await pending;
      } catch (error) {
        popup.close();
        throw error;
      }
      const id =
        typeof resolved === "object" && resolved !== null
          ? Reflect.get(resolved, field)
          : undefined;
      if (typeof id !== "string" || id === "") {
        popup.close();
        throw shimError(
          "ERR_MISSING_ID",
          `The promise passed to start() resolved without ${field}. ` +
            `Resolve it to { ${field}: "<id>" }.`,
        );
      }

      const url = new URL(config.approvePath, config.paypalEmulatorOrigin);
      url.searchParams.set("token", id);
      url.searchParams.set(config.params.shim, config.shimId);
      url.searchParams.set(config.params.openerOrigin, window.location.origin);
      popup.location.replace(url.href);

      return new Promise<void>((resolve) => {
        const current: Active = {
          popup,
          id,
          resolve,
          timer: 0,
          onMessage: (event: MessageEvent) => {
            if (event.origin !== config.paypalEmulatorOrigin) return;
            if (event.source !== popup) return;
            const data: unknown = event.data;
            if (typeof data !== "object" || data === null) return;
            if (Reflect.get(data, "source") !== config.messageSource) return;
            if (Reflect.get(data, "token") !== id) return;
            void settle(current);
          },
        };
        // PayPal's SDK reports a closed popup as a cancel too; this is the
        // only way to see it, and it asks nothing of the server until the
        // window has actually gone.
        current.timer = window.setInterval(() => {
          if (popup.closed) void settle(current);
        }, POPUP_CLOSED_CHECK_MS);
        window.addEventListener("message", current.onMessage);
        active = current;
      });
    }

    return {
      start,
      cancel(): void {
        if (active) void settle(active);
      },
      destroy(): void {
        const current = active;
        if (!current) return;
        teardown(current);
        current.resolve();
      },
      // Redirect mode is not offered (start() refuses it), so a page never
      // comes back from one.
      hasReturned: () => false,
      async resume(): Promise<void> {
        throw shimError(
          "ERR_PRESENTATION_MODE_UNSUPPORTED",
          `PayPal Emulator's offline checkout has no redirect mode. Test redirect ` +
            `against PayPal's sandbox with ${SANDBOX_SDK}.`,
        );
      },
    };
  }

  async function createInstance(options: unknown): Promise<object> {
    if (config.unavailable) {
      throw shimError("ERR_PAYPAL_EMULATOR_NOT_OFFLINE", config.unavailable);
    }
    const given =
      typeof options === "object" && options !== null ? options : {};
    const components: unknown = Reflect.get(given, "components");
    if (
      !Array.isArray(components) ||
      components.length === 0 ||
      !components.every((c): c is string => typeof c === "string")
    ) {
      throw shimError(
        "ERR_INVALID_OPTIONS",
        'createInstance needs components, for example ["paypal-payments"].',
      );
    }
    const clientId: unknown = Reflect.get(given, "clientId");
    const clientToken: unknown = Reflect.get(given, "clientToken");
    const hasId = typeof clientId === "string" && clientId !== "";
    const hasToken = typeof clientToken === "string" && clientToken !== "";
    if (hasId === hasToken) {
      throw shimError(
        "ERR_INVALID_OPTIONS",
        "createInstance needs exactly one of clientId or clientToken. Any " +
          "non-empty value works offline.",
      );
    }

    const paypal = components.some((c) => SUPPORTED_COMPONENTS[c] === true);
    const unsupported = components.filter(
      (c) => SUPPORTED_COMPONENTS[c] !== true,
    );
    if (unsupported.length > 0) {
      notice(
        `${unsupported.join(", ")}: not implemented offline, so their ` +
          `payment methods report ineligible. Test them against PayPal's ` +
          `sandbox with ${SANDBOX_SDK}.`,
      );
    }

    const methods: Record<string, unknown> = {
      findEligibleMethods: async () => eligibility(paypal),
      hydrateEligibleMethods: (response: unknown) => {
        const listed: unknown =
          typeof response === "object" && response !== null
            ? Reflect.get(response, "eligible_methods")
            : undefined;
        return eligibility(
          paypal &&
            typeof listed === "object" &&
            listed !== null &&
            Reflect.get(listed, "paypal") !== undefined,
        );
      },
      // PayPal Emulator's approve page is English only, so there is no locale to
      // switch. Accepted so a page that calls it keeps working.
      updateLocale: () => undefined,
    };
    if (components.includes("paypal-payments")) {
      methods.createPayPalOneTimePaymentSession = (o?: SessionOptions) =>
        createSession("order", o);
      methods.createPayPalSavePaymentSession = (o?: SessionOptions) =>
        createSession("save", o);
    }
    if (components.includes("paypal-subscriptions")) {
      methods.createPayPalSubscriptionPaymentSession = (o?: SessionOptions) =>
        createSession("subscription", o);
    }

    return new Proxy(methods, {
      get(target, prop) {
        if (
          typeof prop !== "string" ||
          prop in target ||
          !prop.startsWith("create")
        ) {
          return Reflect.get(target, prop);
        }
        const needs = SESSION_METHODS[prop];
        return () => {
          throw shimError(
            "ERR_COMPONENT_UNSUPPORTED",
            needs
              ? `${prop} needs the "${needs}" component: add it to the ` +
                  "components you pass to createInstance."
              : `${prop} is not implemented by PayPal Emulator's offline SDK shim. ` +
                  `Test it against PayPal's sandbox with ${SANDBOX_SDK}.`,
          );
        };
      },
    });
  }

  const LABELS: Record<string, string> = {
    buynow: "Buy now with PayPal",
    checkout: "Check out with PayPal",
    donate: "Donate with PayPal",
    pay: "Pay with PayPal",
    subscribe: "Subscribe with PayPal",
  };

  class PayPalEmulatorPayPalButton extends HTMLElement {
    static get observedAttributes(): string[] {
      return ["type", "disabled"];
    }

    private readonly button: HTMLButtonElement;
    private readonly label: HTMLSpanElement;

    constructor() {
      super();
      const root = this.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      // :host([hidden]) restates the UA rule, which `display: block` on
      // :host would otherwise beat: the sample pages hide every button
      // until findEligibleMethods says it may show.
      style.textContent =
        ":host{display:block}:host([hidden]){display:none}" +
        "button{box-sizing:border-box;width:100%;min-height:44px;" +
        "padding:6px 16px;border:0;border-radius:4px;background:#ffc439;" +
        "color:#111;font:600 16px/1.25 system-ui,sans-serif;cursor:pointer;" +
        "display:flex;flex-direction:column;align-items:center;gap:2px}" +
        "button:focus-visible{outline:3px solid #0070ba;outline-offset:2px}" +
        "button:disabled{opacity:.6;cursor:not-allowed}" +
        "small{font-weight:400;font-size:12px}";
      this.button = document.createElement("button");
      this.button.type = "button";
      this.button.setAttribute("part", "button");
      this.label = document.createElement("span");
      const origin = document.createElement("small");
      origin.textContent = "PayPal Emulator offline checkout";
      this.button.append(this.label, origin);
      root.append(style, this.button);
      this.render();
    }

    get type(): string {
      return this.getAttribute("type") ?? "";
    }

    set type(value: string) {
      this.setAttribute("type", value);
    }

    get disabled(): boolean {
      return this.hasAttribute("disabled");
    }

    set disabled(value: boolean) {
      this.toggleAttribute("disabled", Boolean(value));
    }

    attributeChangedCallback(): void {
      this.render();
    }

    private render(): void {
      this.label.textContent = LABELS[this.type] ?? "PayPal";
      this.button.disabled = this.disabled;
    }
  }

  if (!customElements.get("paypal-button")) {
    customElements.define("paypal-button", PayPalEmulatorPayPalButton);
  }

  if (existing !== undefined) {
    notice("Replaced an existing window.paypal. Load one PayPal SDK per page.");
  }
  Reflect.set(window, "paypal", {
    version: `6.0.0-paypal-emulator.${config.revision}`,
    createInstance,
    paypalEmulatorShim: {
      revision: config.revision,
      paypalEmulatorOrigin: config.paypalEmulatorOrigin,
    },
  });
  notice(
    `This page runs PayPal Emulator's offline stand-in for PayPal's v6 web SDK ` +
      `(revision ${config.revision}, from ${config.paypalEmulatorOrigin}), not ` +
      `PayPal's SDK. It covers PayPal one-time payments, subscriptions and ` +
      `saving PayPal; every other payment method reports ineligible. Load ` +
      `${SANDBOX_SDK} to use PayPal's sandbox.`,
  );
}

/** The script the core route serves: the shim, called with this PayPal Emulator's config. */
export function renderShimScript(config: ShimConfig): string {
  return (
    `/* PayPal Emulator's offline stand-in for PayPal's v6 web SDK, revision ` +
    `${config.revision}. Not PayPal's SDK. ` +
    `${config.paypalEmulatorOrigin}/docs/examples/paypal-v6-sample */\n` +
    `(${installPayPalShim.toString()})(${JSON.stringify(config)});\n`
  );
}
