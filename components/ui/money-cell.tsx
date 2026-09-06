import { cn } from "@/lib/cn";

/**
 * A table cell holding an amount: right-aligned and monospaced, so the digits
 * of a column line up and a glance down it compares like with like.
 *
 * Eight tables wrote this string out before #188 and every one of them wrote
 * it identically, which is the argument for a primitive rather than a prop.
 */
export function MoneyCell({ className, ...rest }: React.ComponentProps<"td">) {
  return (
    <td
      className={cn(
        "px-5 py-4 text-right font-mono font-medium text-zinc-200",
        className,
      )}
      {...rest}
    />
  );
}
