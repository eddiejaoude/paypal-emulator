/**
 * The text field, lifted verbatim out of sandbox-client.tsx's local `Input`
 * wrapper (#98) so every form in PayPal Emulator can use the same field instead of
 * re-typing the class string. The `mt-1 w-full` comes with the lift: the
 * wrapper was written for a stacked `<label>` + field pair, which is how every
 * current call site uses it. Layout-only overrides (a narrower field, a
 * different margin) go through `className`.
 *
 * Server-safe: no hooks, so server components can render it. Everything else
 * — ref, value, onChange, aria-*, disabled — is a plain `<input>` prop and is
 * forwarded untouched.
 */
export const FIELD_CLASS =
  "mt-1 w-full rounded border border-zinc-700 bg-zinc-800 px-3 py-2 font-mono text-sm text-zinc-100 outline-none transition-colors focus:border-zinc-500";

export function Input({ className, ...rest }: React.ComponentProps<"input">) {
  return (
    <input
      {...rest}
      className={`${FIELD_CLASS} placeholder:text-zinc-400 focus:ring-0 ${className ?? ""}`}
    />
  );
}
