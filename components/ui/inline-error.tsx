import { cn } from "@/lib/cn";

/**
 * The message a form shows under itself when its action came back with an
 * error — a red bar in the flow of the panel, not a toast that scrolls away.
 *
 * Three forms wrote this out identically before #188. It stays a `<p>`: every
 * caller renders one sentence, and the live-region duties belong to whatever
 * is announcing the action's result, not to the paint.
 */
export function InlineError({ className, ...rest }: React.ComponentProps<"p">) {
  return (
    <p
      className={cn(
        "mt-2 rounded border border-red-800 bg-red-950/50 px-3 py-1.5 text-xs text-red-400",
        className,
      )}
      {...rest}
    />
  );
}
