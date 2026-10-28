import { twMerge, type ClassNameValue } from "tailwind-merge";

/**
 * Join Tailwind class strings, letting a later class WIN over an earlier one it
 * conflicts with.
 *
 * Tailwind emits utilities in a fixed stylesheet order, not class-attribute
 * order, so two conflicting utilities on one element (`disabled:opacity-50`
 * from a component's base and `disabled:opacity-40` from a caller's override)
 * resolve by stylesheet position — the caller loses even though it came last.
 * PayPal Emulator used to force the override with Tailwind's `!` important modifier;
 * tailwind-merge instead drops the earlier conflicting class so the later one
 * applies at normal specificity, which is the same visual result without the
 * `!` sprinkled through every override. Falsy parts are ignored, so
 * `cn(base, active && "…")` reads naturally.
 */
export function cn(...parts: ClassNameValue[]): string {
  return twMerge(parts);
}
