"use client";

import { useState } from "react";

interface Props {
  text: string;
  label?: string;
}

/** Copies `text` to clipboard on click. Shows a brief "Copied!" confirmation. */
export function CopyButton({ text, label = "Copy ID" }: Props) {
  const [copied, setCopied] = useState(false);

  async function handleClick() {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      // aria-live: the visible text flips to "Copied" — announce it so
      // screen-reader users get the same confirmation sighted users do.
      aria-live="polite"
      className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-xs text-zinc-400 transition-colors hover:border-zinc-600 hover:text-zinc-200"
    >
      {copied ? (
        <>
          {/* Checkmark */}
          <svg
            width="11"
            height="11"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden
          >
            <path
              d="M3 8l4 4 6-7"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          Copied
        </>
      ) : (
        <>
          {/* Clipboard */}
          <svg
            width="11"
            height="11"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden
          >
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
          {label}
        </>
      )}
    </button>
  );
}
