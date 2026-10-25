"use client";

/**
 * A component that throws during render until the tab disarms it — the forcing
 * function behind the error-boundary tests.
 *
 * Two properties matter, and both come from where the throw happens:
 *
 *   • It throws in the BROWSER only (`window` is undefined on the server), so
 *     the server render succeeds and the failure is a client-side render
 *     error. React hands the real Error to the boundary — a server-side throw
 *     would arrive in a production build as a digest with the message
 *     stripped, and the test could not tell PayPal Emulator's boundary apart from
 *     Next's own screen.
 *
 *   • Arming lives in sessionStorage, keyed per boundary, not in a module
 *     flag. `reset()` re-renders the same component, so a one-shot flag would
 *     be consumed by React's own re-render and the boundary would appear to
 *     recover on its own. The test disarms the key explicitly and only then
 *     is recovery a claim about `reset()`.
 */
export function ThrowOnRender({ label }: { label: string }) {
  const key = `paypal-emulator-throw:${label}`;
  const armed =
    typeof window !== "undefined" &&
    window.sessionStorage.getItem(key) !== "disarmed";

  if (armed) {
    throw new Error(`Forced ${label} failure: PayPal Emulator test route.`);
  }

  return (
    <p data-testid="throw-recovered" className="text-sm text-zinc-400">
      Recovered: the {label} throw is disarmed for this tab.
    </p>
  );
}
