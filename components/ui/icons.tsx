// ─── Shared icon components ───────────────────────────────────────────────────
//
// Single source of truth for SVG icons used across multiple components.
// Add a new icon here only when it's needed in 2+ places.

// ─── IconPayments / IconSubscriptions / IconWebhooks ─────────────────────────
// Consumers: layout/sidebar (the rail's nav rows, at 16),
//            layout/activity-icon (a feed row's type, at 14)
//
// The three domain glyphs the activity feed reuses for its item types (#146).
// `size` is a prop rather than a class because these are width/height
// ATTRIBUTES: CSS can scale the box, but the stroke geometry is authored for
// a 16-unit viewBox and looked wrong fighting it.

export function IconPayments({ size = 16 }: { size?: number } = {}) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect
        x="1"
        y="4"
        width="14"
        height="10"
        rx="2"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M5 4V3a3 3 0 0 1 6 0v1"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M5 9h6M5 11.5h3"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function IconSubscriptions({ size = 16 }: { size?: number } = {}) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M14 8A6 6 0 1 1 8 2"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M8 2l2.5 2.5L8 7"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M8 8v.01"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function IconWebhooks({ size = 16 }: { size?: number } = {}) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M8 1v4M8 11v4M1 8h4M11 8h4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <circle cx="8" cy="8" r="2.5" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

// ─── IconChevron ──────────────────────────────────────────────────────────────
// Consumers: payments-client, logs-client, webhooks-client

export function IconChevron({
  open,
  className = "",
}: {
  open: boolean;
  className?: string;
}) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden
      className={`transition-transform duration-150 ${open ? "rotate-90" : ""} ${className}`}
    >
      <path
        d="M6 4l4 4-4 4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// ─── IconCopy ─────────────────────────────────────────────────────────────────
// Consumers: webhooks-client, logs-client

export function IconCopy({ size = 12 }: { size?: number } = {}) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect
        x="5"
        y="5"
        width="9"
        height="9"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
    </svg>
  );
}

// ─── IconX ────────────────────────────────────────────────────────────────────
// Consumers: webhooks-client (drawer close), header (search overlay close),
//            header/sync-indicator (popover close, size 11)
//
// The sync indicator kept its own `IconClose` until #188: same path data, same
// stroke width, same linecap, same viewBox — the one icon of the six that
// issue listed that really was a duplicate.

export function IconX({ size = 14 }: { size?: number } = {}) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M3 3l10 10M13 3L3 13"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

// ─── IconExternal ─────────────────────────────────────────────────────────────
// Consumers: health/page (size 10), logs-client (size 10), settings/page (size 11),
// landing/sandbox-limits (size 10, the hero and the wizard's Welcome step)
// NOTE: the setup wizard has a visually different external-link icon — it is a
// single path in a different frame, so it stays its own glyph in
// app/setup/steps/step-icons.tsx. Re-measured under #188: still true.

export function IconExternal({ size = 10 }: { size?: number } = {}) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M7 3H3a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V9"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M10 2h4v4M14 2L8 8"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// ─── IconWarn ─────────────────────────────────────────────────────────────────
// Consumers: health/page (size 16, default), settings/page (size 12)

export function IconWarn({ size = 16 }: { size?: number } = {}) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M8 2L14.5 13H1.5L8 2Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M8 6v3M8 11v.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

// ─── IconPayPalEmulatorMark ───────────────────────────────────────────────────────────
// Consumers: layout/sidebar (rail header), setup/page (wizard header),
// page (landing wordmark), docs/layout (DocsBrand)
//
// PayPal Emulator's own mark: a `>_` terminal prompt. Deliberately neutral — PayPal Emulator is
// not affiliated with PayPal, so nothing here may echo PayPal's logo (#100).
// It lives here, not inline, because four surfaces render it and the setup
// wizard had already drifted to a PayPal-style monogram before anyone noticed.
//
// The glyph is 7:5, so `size` is its width and the height follows; at the
// default it is the 14x10 the sidebar has always drawn.

export function IconPayPalEmulatorMark({
  size = 14,
  className = "",
  title,
}: {
  size?: number;
  className?: string;
  /**
   * Names the mark for assistive tech. Leave unset — the default — wherever a
   * visible "PayPal Emulator" wordmark sits beside it, which is every current
   * call site; a named mark there just reads the same words twice.
   */
  title?: string;
} = {}) {
  return (
    <svg
      width={size}
      height={(size * 10) / 14}
      viewBox="0 0 14 10"
      fill="none"
      className={className}
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
    >
      {title ? <title>{title}</title> : null}
      <path
        d="M1 2l3.5 3L1 8"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M7 8h6"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}
