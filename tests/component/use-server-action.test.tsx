/**
 * `components/ui/use-server-action` — the transition behind every
 * Server-Action button in the dashboard (#397).
 *
 * The contract under test is settling, not the happy path. A Server Action
 * that THROWS instead of returning `{ success: false, error }` used to reach
 * neither branch of `run`, so the transition never finished: `isPending`
 * stayed true, `error` stayed null, and the button sat disabled saying
 * nothing. Two live paths throw today (`assertLocalRequest` on a non-loopback
 * Host or Origin, `exchangeToken` on PayPal's 401), and twelve-plus
 * components share the hook, so the assertions that matter are that pending
 * comes back DOWN and that the message lands where a returned failure's
 * message lands.
 *
 * `isPending` is React state, so only a real mount can show it rising and
 * falling: hence the component project rather than tests/unit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { render } from "@testing-library/react";
import { useServerAction } from "@/components/ui/use-server-action";
import type {
  ServerActionOptions,
  ServerActionRunner,
} from "@/components/ui/use-server-action";

type ActionResult = { success: boolean; error?: string };

/** A promise a test settles by hand, so the in-flight state is observable. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  const settle: {
    resolve: (value: T) => void;
    reject: (reason: unknown) => void;
  } = { resolve: () => {}, reject: () => {} };
  const promise = new Promise<T>((resolve, reject) => {
    settle.resolve = resolve;
    settle.reject = reject;
  });
  return {
    promise,
    resolve: (value) => settle.resolve(value),
    reject: (reason) => settle.reject(reason),
  };
}

/** A component that hands its hook out, so a test runs an action as a click does. */
function Host({
  options,
  onRender,
}: {
  options: ServerActionOptions;
  onRender: (api: ServerActionRunner) => void;
}) {
  const api = useServerAction(options);
  onRender(api);
  return <p>{api.isPending ? "working" : "idle"}</p>;
}

/**
 * Mount `Host` and return a reader for its LATEST render. `isPending` and
 * `error` are per-render snapshots, so a test that held the first one would
 * assert against the state before the action ever ran.
 */
function mountHost(
  options: ServerActionOptions = {},
): () => ServerActionRunner {
  const held: { api: ServerActionRunner | null } = { api: null };
  render(
    <Host
      options={options}
      onRender={(api) => {
        held.api = api;
      }}
    />,
  );
  return () => {
    if (held.api === null) throw new Error("Host never rendered");
    return held.api;
  };
}

// React's "this is a test" switch. @testing-library sets it around its own
// `render()`; this file drives `act` directly to settle the transition, and
// without the flag React warns through console.error on every one of them.
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  // The hook logs the thrown error for the developer. Silenced here so a
  // suite full of deliberate rejections stays readable; the log's own
  // contract is asserted in "keeps the cause out of the UI and in the log".
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a Server Action that throws", () => {
  it("clears pending and shows the message when no onError is given", async () => {
    const action = deferred<ActionResult>();
    const latest = mountHost();

    act(() => latest().run(() => action.promise));
    expect(latest().isPending).toBe(true);

    await act(async () => {
      action.reject(
        new Error(
          "The data reset only accepts requests addressed to localhost.",
        ),
      );
    });

    // The bug: without a catch, this transition never settled.
    expect(latest().isPending).toBe(false);
    expect(latest().error).toBe(
      "The data reset only accepts requests addressed to localhost.",
    );
  });

  it("routes the message to onError when one is given, leaving error null", async () => {
    const onError = vi.fn();
    const latest = mountHost();

    await act(async () => {
      latest().run(
        () => Promise.reject(new Error("PayPal refused those credentials.")),
        { onError },
      );
    });

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      "PayPal refused those credentials.",
    );
    // A toast owns the message, so nothing is rendered inline as well.
    expect(latest().error).toBeNull();
    expect(latest().isPending).toBe(false);
  });

  it.each([
    ["a non-Error throw", "a bare string nobody wrote for a reader"],
    ["an Error with an empty message", new Error("")],
    ["an Error with only whitespace", new Error("   ")],
  ])("falls back to the caller's message for %s", async (_case, thrown) => {
    const latest = mountHost({ fallbackError: "Switching sandbox failed." });

    await act(async () => {
      latest().run(() => Promise.reject(thrown));
    });

    expect(latest().error).toBe("Switching sandbox failed.");
    expect(latest().isPending).toBe(false);
  });

  it("keeps the cause out of the UI and in the log", async () => {
    const cause = new Error(
      "The webhook tunnel refuses cross-origin requests.",
    );
    const latest = mountHost();

    await act(async () => {
      latest().run(() => Promise.reject(cause));
    });

    // The log gets the error object, so the stack survives for a developer.
    const logged = vi
      .mocked(console.error)
      .mock.calls.find((call) => String(call[0]).includes("useServerAction"));
    expect(logged?.[1]).toBe(cause);
    // The reader gets one sentence, and no stack with it.
    expect(latest().error).toBe(
      "The webhook tunnel refuses cross-origin requests.",
    );
  });

  it("leaves a throw from onSuccess to the caller, unblamed on the action", async () => {
    const latest = mountHost();

    // Only the action is inside the try, deliberately: a broken success
    // handler is the caller's bug and must not reach the reader as a
    // sentence about the action, which succeeded.
    await expect(
      act(async () => {
        latest().run(() => Promise.resolve({ success: true }), {
          onSuccess: () => {
            throw new Error("the success handler has its own bug");
          },
        });
      }),
    ).rejects.toThrow("the success handler has its own bug");

    expect(latest().error).toBeNull();
  });
});

describe("a Server Action that returns", () => {
  it("still calls onSuccess with the result", async () => {
    const onSuccess = vi.fn();
    const latest = mountHost();

    await act(async () => {
      latest().run(() => Promise.resolve({ success: true, id: "WH-1" }), {
        onSuccess,
      });
    });

    expect(onSuccess).toHaveBeenCalledExactlyOnceWith({
      success: true,
      id: "WH-1",
    });
    expect(latest().error).toBeNull();
    expect(latest().isPending).toBe(false);
  });

  it("still puts a returned error inline, or through onError", async () => {
    const latest = mountHost();

    await act(async () => {
      latest().run(() =>
        Promise.resolve({ success: false, error: "That endpoint is gone." }),
      );
    });
    expect(latest().error).toBe("That endpoint is gone.");

    const onError = vi.fn();
    await act(async () => {
      latest().run(
        () => Promise.resolve({ success: false, error: "Delete failed." }),
        { onError },
      );
    });
    expect(onError).toHaveBeenCalledExactlyOnceWith("Delete failed.");
    // The previous inline message is cleared when the next run starts.
    expect(latest().error).toBeNull();
  });

  it("still falls back when a failure carries no error string", async () => {
    const latest = mountHost({ fallbackError: "Apply failed" });

    await act(async () => {
      latest().run(() => Promise.resolve({ success: false }));
    });

    expect(latest().error).toBe("Apply failed");
  });
});
