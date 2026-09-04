import { FIELD_CLASS } from "@/components/ui/input";

/**
 * The dropdown that matches `<Input>`, lifted verbatim out of
 * sandbox-client.tsx's local `Select` wrapper (#98). It shares the field class
 * with `<Input>` rather than repeating it — the two wrappers having drifted by
 * a `focus:ring-0` is exactly the kind of divergence this file removes.
 *
 * Server-safe: no hooks. ref, value, onChange, aria-*, disabled and the
 * `<option>` children are forwarded untouched.
 */
export function Select({ className, ...rest }: React.ComponentProps<"select">) {
  return <select {...rest} className={`${FIELD_CLASS} ${className ?? ""}`} />;
}
