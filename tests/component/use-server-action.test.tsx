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
 * components share the hook, so what matters is that pending comes back
 * DOWN, that the caller's `fallbackError` is what the reader gets, and that
 * the thrown text goes to the console instead. A production build never
 * delivers the action's sentence anyway: React's flight client rebuilds the
 * rejection as `Minified React error #441 ...` with a digest, which is the
 * shape one of the rows below uses.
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
  options: ServerActionOptions = {
    fallbackError: "PayPal Emulator could not do that. Try again.",
  },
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
  it("clears pending and shows the caller's message when no onError is given", async () => {
    const action = deferred<ActionResult>();
    const latest = mountHost({ fallbackError: "Resetting the data failed." });

    act(() => latest().run(() => action.promise));
    expect(latest().isPending).toBe(true);

    await act(async () => {
      action.reject(
        new Error(
          "The data reset only accepts requests addressed to localhost.",
        ),
      );
    });

    // The bug: without the rejection handler, this transition never settled.
    expect(latest().isPending).toBe(false);
    expect(latest().error).toBe("Resetting the data failed.");
  });

  it("routes that message to onError when one is given, leaving error null", async () => {
    const onError = vi.fn();
    const latest = mountHost({ fallbackError: "Reading that sandbox failed." });

    await act(async () => {
      latest().run(
        () => Promise.reject(new Error("PayPal refused those credentials.")),
        { onError },
      );
    });

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      "Reading that sandbox failed.",
    );
    // A toast owns the message, so nothing is rendered inline as well.
    expect(latest().error).toBeNull();
    expect(latest().isPending).toBe(false);
  });

  const failing: [string, () => Promise<ActionResult>][] = [
    [
      "a flight-masked production error",
      () =>
        Promise.reject(
          Object.assign(
            new Error(
              "Minified React error #441; visit https://react.dev/errors/441 " +
                "for the full message or use the non-minified dev environment " +
                "for full errors and additional helpful warnings.",
            ),
            { digest: "3641266180" },
          ),
        ),
    ],
    [
      "a development throw carrying the action's own sentence",
      () =>
        Promise.reject(
          new Error("The webhook tunnel refuses cross-origin requests."),
        ),
    ],
    [
      "a dropped connection",
      () => Promise.reject(new TypeError("Failed to fetch")),
    ],
    [
      "a non-Error throw",
      () => Promise.reject("a bare string nobody wrote for a reader"),
    ],
    ["an Error with an empty message", () => Promise.reject(new Error(""))],
    [
      // A thunk written without `async`, which throws before it ever returns
      // a promise. The hook calls the thunk synchronously and turns that
      // throw into a rejection, so it settles the transition like any other.
      "a thunk that throws synchronously",
      () => {
        throw new Error("the thunk threw before returning a promise");
      },
    ],
  ];

  it.each(failing)(
    "shows the caller's message, never the thrown text, for %s",
    async (_case, action) => {
      const latest = mountHost({ fallbackError: "Switching sandbox failed." });

      await act(async () => {
        latest().run(action);
      });

      expect(latest().error).toBe("Switching sandbox failed.");
      expect(latest().isPending).toBe(false);
    },
  );

  it("keeps the cause out of the UI and in the log", async () => {
    const cause = Object.assign(
      new Error(
        "Minified React error #441; visit https://react.dev/errors/441",
      ),
      { digest: "3641266180" },
    );
    const latest = mountHost({
      fallbackError: "Deleting that endpoint failed.",
    });

    await act(async () => {
      latest().run(() => Promise.reject(cause));
    });

    // The log gets the error object itself, digest and all, so a developer
    // can match it to the line the server printed.
    const logged = vi
      .mocked(console.error)
      .mock.calls.find((call) => call[1] === cause);
    expect(logged).toBeDefined();
    // The reader gets the caller's sentence, and none of React's text.
    expect(latest().error).toBe("Deleting that endpoint failed.");
  });

  it("leaves a throw from onSuccess to the caller, unblamed on the action", async () => {
    const latest = mountHost();

    // Only the action is guarded, deliberately: a broken success handler is
    // the caller's bug and must not reach the reader as a sentence about the
    // action, which succeeded.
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
    const latest = mountHost({
      fallbackError: "PayPal Emulator could not apply the catalog. Try again.",
    });

    await act(async () => {
      latest().run(() => Promise.resolve({ success: false }));
    });

    expect(latest().error).toBe(
      "PayPal Emulator could not apply the catalog. Try again.",
    );
  });
});

describe("a Server Action that settles", () => {
  // The returned or fallback message and the end of pending are one commit
  // (#910). A state update after an `await` in a transition is not part of
  // it, so `setError` used to commit a render ahead of `isPending` falling:
  // for that frame the form showed its refusal beside a button still
  // disabled and saying "Checking with PayPal…", and a test that found the
  // alert and then looked for the idle button lost the race under load.
  // Every render is recorded, so the split shows without needing the load.
  it.each<[string, () => Promise<ActionResult>]>([
    [
      "a returned error",
      () => Promise.resolve({ success: false, error: "That app was refused." }),
    ],
    ["a thrown action", () => Promise.reject(new Error("Failed to fetch"))],
  ])(
    "boundary, %s: no render shows the message while still pending",
    async (_case, action) => {
      const renders: { isPending: boolean; error: string | null }[] = [];
      const held: { api: ServerActionRunner | null } = { api: null };
      render(
        <Host
          options={{ fallbackError: "Saving that app failed." }}
          onRender={(api) => {
            held.api = api;
            renders.push({ isPending: api.isPending, error: api.error });
          }}
        />,
      );

      await act(async () => {
        held.api?.run(action);
      });

      expect(renders.at(-1)).toEqual({
        isPending: false,
        error: expect.any(String),
      });
      expect(renders.some((r) => r.isPending)).toBe(true);
      expect(renders.filter((r) => r.isPending && r.error !== null)).toEqual(
        [],
      );
    },
  );
});
