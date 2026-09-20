"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * The one copy-to-clipboard implementation in Studio: `CopyButton` for the
 * standard chip, `useCopied` for the handful of buttons that need their own
 * markup (the webhook payload drawer, the setup wizard's .env snippet).
 *
 * Copying is allowed to fail: `navigator.clipboard` is undefined on every
 * non-secure origin (Studio is routinely reached at http://<lan-ip>:2999 or
 * through a plain-HTTP tunnel), and where it does exist `writeText` can still
 * reject — an unfocused document, a denied permission. Both routes fall back
 * to the synchronous `execCommand` path, and whatever happens is reported
 * rather than assumed.
 */

/** Result of the last copy attempt. */
export type CopyState = "idle" | "copied" | "failed";

/** Shown when the clipboard refused us: the user still needs a way out. */
export const COPY_FAILED_LABEL = "Copy failed — select and copy manually";

const COPIED_RESET_MS = 1500;
// A failure is an instruction, not a confirmation — leave it up long enough
// to read and act on.
const FAILED_RESET_MS = 6000;

/** Writes `text` to the clipboard, or throws if every route refuses. */
async function writeClipboard(text: string): Promise<void> {
  // Feature-detect rather than assume: on an insecure origin the whole
  // `navigator.clipboard` object is missing, so touching `.writeText` would
  // throw a TypeError before any promise exists.
  if (typeof navigator !== "undefined" && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // The async API is also allowed to reject on an origin that has it —
      // an unfocused document or a denied clipboard-write permission. The
      // synchronous path is still running inside the click gesture, so try
      // it before telling the user we failed.
    }
  }
  copyViaExecCommand(text);
}

/** Last resort: select a throwaway textarea and copy from it. */
function copyViaExecCommand(text: string): void {
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  // execCommand("copy") copies the selection, and nothing inside a
  // display:none subtree can be selected — park it off-screen instead.
  textarea.style.cssText = "position:fixed;top:0;left:-9999px;opacity:0";
  document.body.appendChild(textarea);
  try {
    textarea.select();
    if (!document.execCommand("copy")) {
      throw new Error("execCommand('copy') was refused");
    }
  } finally {
    textarea.remove();
  }
}

/** What {@link useCopied} hands back. */
export interface Copied {
  /** Result of the last attempt; returns to "idle" on its own. */
  state: CopyState;
  /** Copies the text. Never rejects — a refusal becomes state "failed". */
  copy: () => Promise<void>;
}

/**
 * Copy `text` on demand and report what actually happened.
 *
 * Returns the current `state` and a `copy` handler that never rejects: a
 * refused clipboard lands in `"failed"` so the caller can show a way out.
 */
export function useCopied(text: string): Copied {
  const [state, setState] = useState<CopyState>("idle");
  const resetTimer = useRef<number | undefined>(undefined);

  // Never call setState from a timer that outlived the component.
  useEffect(
    () => () => {
      window.clearTimeout(resetTimer.current);
    },
    [],
  );

  const copy = useCallback(async () => {
    window.clearTimeout(resetTimer.current);
    let result: CopyState;
    try {
      await writeClipboard(text);
      result = "copied";
    } catch {
      result = "failed";
    }
    setState(result);
    resetTimer.current = window.setTimeout(
      () => setState("idle"),
      result === "copied" ? COPIED_RESET_MS : FAILED_RESET_MS,
    );
  }, [text]);

  return { state, copy };
}

/**
 * The visible text for a copy control: the outcome once there is one, the
 * caller's idle label until then. Shared so the buttons that need their own
 * markup still read the same as {@link CopyButton}.
 */
export function copyLabel(state: CopyState, idle: string): string {
  if (state === "copied") return "Copied";
  if (state === "failed") return COPY_FAILED_LABEL;
  return idle;
}

interface Props {
  text: string;
  label?: string;
  /**
   * Accessible name, when the visible label is not enough to tell this chip
   * from its neighbours — several rows each offering "Copy secret" name the
   * same thing to a screen reader. It must CONTAIN the visible label (WCAG
   * 2.5.3), and it flips with the state the same way the label does, so the
   * outcome is still announced.
   */
  ariaLabel?: string;
  /**
   * "sm" is the compact chip that sits beside ids and URLs; "md" keeps the
   * roomier padding the Settings and API Requests snippet headers are built
   * around.
   */
  size?: "sm" | "md";
}

const PADDING: Record<NonNullable<Props["size"]>, string> = {
  sm: "px-2 py-0.5",
  md: "px-2.5 py-1",
};

/** Copies `text` to the clipboard on click and shows the outcome. */
export function CopyButton({
  text,
  label = "Copy ID",
  ariaLabel,
  size = "sm",
}: Props) {
  const { state, copy } = useCopied(text);

  return (
    <button
      type="button"
      onClick={copy}
      // aria-live: the visible text flips to "Copied" or the failure notice —
      // announce it so screen-reader users get the same result sighted users do.
      aria-live="polite"
      aria-label={ariaLabel ? copyLabel(state, ariaLabel) : undefined}
      // whitespace-nowrap: the chip is a label, and a two-word one broke
      // across two lines the first time it sat in a narrow flex row.
      className={`flex items-center gap-1.5 rounded border text-xs whitespace-nowrap transition-colors ${PADDING[size]} ${
        state === "failed"
          ? "border-amber-900/60 bg-amber-950/30 text-amber-300 hover:border-amber-800/80"
          : // Green tint on a success (#523): the outcome IS the colour here,
            // so reduced-motion keeps it — only the check's draw-on is motion.
            state === "copied"
            ? "border-green-800/60 bg-green-950/30 text-green-400"
            : "border-zinc-700 bg-zinc-800 text-zinc-400 hover:border-zinc-600 hover:text-zinc-200"
      }`}
    >
      {state === "copied" ? (
        <GlyphCheck />
      ) : state === "failed" ? (
        <GlyphWarn />
      ) : (
        <GlyphClipboard />
      )}
      {copyLabel(state, label)}
    </button>
  );
}

function GlyphCheck() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M3 8l4 4 6-7"
        // copy-check draws the stroke on over ~220ms (#523). Dasharray 24
        // covers the path's ~15-unit length with room to spare.
        className="copy-check"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function GlyphWarn() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden>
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

function GlyphClipboard() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect
        x="5"
        y="2"
        width="8"
        height="12"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        d="M5 4H4a1 1 0 00-1 1v9a1 1 0 001 1h7a1 1 0 001-1v-1"
        stroke="currentColor"
        strokeWidth="1.3"
      />
    </svg>
  );
}
