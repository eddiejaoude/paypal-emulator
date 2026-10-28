import Link from "next/link";
import { cn } from "@/lib/cn";

/**
 * The button vocabulary — one class string per weight, so a developer scanning
 * a table row, a toolbar or a panel reads the SAME shape for the same kind of
 * consequence everywhere in PayPal Emulator (#98).
 *
 *   default  safe and reversible (Capture, Suspend, Keep, Reactivate)
 *   primary  the required next step — nothing else moves until it is taken
 *            (a pending order's "Approve →", "Run request", "Apply")
 *   danger   destructive or terminal (Refund, Void, Cancel subscription)
 *   ghost    a quiet affordance beside the thing it acts on (icon buttons,
 *            "Dismiss", expand/collapse chevrons)
 *   link     reads as prose, acts as a button; takes its colour from the text
 *            around it, which is why this variant sets none
 *   ok/warn/ a control whose colour is its STATE, not its consequence: the
 *   info     tunnel chip, the MCP toggle, the sync chip, "Re-verify". PayPal Emulator's
 *            green / amber / violet status hues, in button shape — violet is
 *            the offline-and-emulated hue the env pill and the API Requests
 *            source chips already use.
 *
 * These lived as ~60 hand-written class strings across components/dashboard,
 * components/layout and app/**, which is how they drifted: the same weight
 * rendered as a bordered button in one row and an underlined link in the next.
 * Each variant here is the MOST COMMON of the strings it replaces, so the
 * migration is a de-duplication rather than a redesign.
 *
 * Server-safe: no hooks, no "use client", so server components can render it.
 * Everything else — ref, type, disabled, aria-*, data-*, onClick — is a plain
 * `<button>` prop and is forwarded untouched. There is no `asChild`: a button
 * that navigates is a `<ButtonLink>`, below, with the same styles.
 */
export type ButtonVariant =
  "default" | "primary" | "danger" | "ghost" | "link" | "ok" | "warn" | "info";

/**
 * `sm` is the table-row size (the 31 row-action buttons), `md` the toolbar and
 * panel size, `lg` the page-level size (setup, error boundaries, Test Lab
 * submits). `none` is for the buttons whose box is a layout decision the call
 * site owns — an icon square, a full-width accordion row — where the variant
 * still owns the colour. Four, not the two the issue named: ~11 call sites are
 * genuinely `text-sm px-4 py-2` and ~10 are icon squares, and forcing either
 * group into a row-action's padding would be the redesign #98 rules out.
 */
export type ButtonSize = "sm" | "md" | "lg" | "none";

interface ButtonStyleProps {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Fully rounded — the toolbar chips (tunnel, MCP, sync, env). */
  pill?: boolean;
  /** Extra layout classes only: width, margin, flex, truncation. */
  className?: string;
}

// `aria-disabled` looks exactly like `disabled`: a button that has to keep
// focus while it is unavailable (the webhook drawer's footer, #738) uses the
// attribute instead of the property, and must not read as clickable.
// Unlike `disabled`, that button can hold focus, and `opacity` dims its
// outline too: blue-500 at 50% over the zinc-950 drawer measured 2.09:1,
// under the 3:1 a focus indicator needs. blue-300 at 50% measured 3.40:1.
const BASE =
  "inline-flex items-center justify-center gap-1.5 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500 disabled:cursor-wait disabled:opacity-50 aria-disabled:cursor-wait aria-disabled:opacity-50 aria-disabled:focus-visible:outline-blue-300";

const SIZES: Record<ButtonSize, string> = {
  sm: "px-2 py-1 text-[11px]",
  md: "px-3 py-1.5 text-xs",
  lg: "px-4 py-2 text-sm",
  none: "",
};

const VARIANTS: Record<ButtonVariant, string> = {
  default:
    "border border-zinc-700 bg-zinc-800 text-zinc-300 hover:bg-zinc-700 hover:text-zinc-100",
  primary:
    "border border-blue-800/60 bg-blue-950/40 text-blue-400 hover:bg-blue-900/40 hover:text-blue-300",
  danger:
    "border border-red-900/50 text-red-400 hover:border-red-800 hover:bg-red-950/30",
  ghost: "text-zinc-400 hover:text-zinc-200",
  // No colour and no box: a link-weight button inherits the prose it sits in,
  // which is what makes one variant serve both the zinc links and the red one.
  link: "underline underline-offset-2",
  ok: "border border-green-800 bg-green-950/40 text-green-400 hover:bg-green-900/30",
  warn: "border border-amber-800 bg-amber-950/40 text-amber-300 hover:bg-amber-900/40",
  info: "border border-violet-800/60 bg-violet-950/40 text-violet-300 hover:bg-violet-900/40",
};

/**
 * The class string for a button weight. Exported for the two places that
 * cannot render `<Button>`: a `<Link>` that must look like one (see
 * `ButtonLink`) and the confirm-step controls that render their own element.
 */
export function buttonClass({
  variant = "default",
  size = "md",
  pill = false,
  className = "",
}: ButtonStyleProps = {}): string {
  // A link-weight button has no box, so it takes neither padding nor a radius.
  const box =
    variant === "link"
      ? ""
      : `${pill ? "rounded-full" : "rounded"} ${SIZES[size]}`;
  // cn() (tailwind-merge) lets `className` override any BASE/variant utility it
  // conflicts with — the caller's `disabled:opacity-40` beats BASE's
  // `disabled:opacity-50` — so overrides no longer need Tailwind's `!`.
  return cn(BASE, box, VARIANTS[variant], className);
}

export type ButtonProps = React.ComponentProps<"button"> & ButtonStyleProps;

/**
 * `type` defaults to "button": a bare `<button>` inside a `<form>` submits,
 * which is never what a row action wants. Form submits pass type="submit".
 */
export function Button({
  variant,
  size,
  pill,
  className,
  type = "button",
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={buttonClass({ variant, size, pill, className })}
      {...rest}
    />
  );
}

export type ButtonLinkProps = React.ComponentProps<typeof Link> &
  ButtonStyleProps;

/**
 * A navigation that carries a button's weight — "Approve →" on a pending
 * order, "Approve change →" on a revise. Same styles as `Button`; a real
 * `<Link>` underneath, so it prefetches and middle-clicks like every other
 * link in PayPal Emulator.
 */
export function ButtonLink({
  variant,
  size,
  pill,
  className,
  ...rest
}: ButtonLinkProps) {
  return (
    <Link
      className={buttonClass({ variant, size, pill, className })}
      {...rest}
    />
  );
}
