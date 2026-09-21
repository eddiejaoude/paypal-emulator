"use client";

import { useEffect, useId, useRef, useState } from "react";

type ExplanationAlign = "start" | "center" | "end";

interface ExplanationProps {
  children: React.ReactNode;
  explanation: string;
  className?: string;
  wrapperClassName?: string;
  align?: ExplanationAlign;
}

const PANEL_POSITION: Record<ExplanationAlign, string> = {
  start: "left-0",
  center: "left-1/2 -translate-x-1/2",
  end: "right-0",
};

export function Explanation({
  children,
  explanation,
  className = "",
  wrapperClassName = "",
  align = "center",
}: ExplanationProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const wrapperRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      const focusIsInside =
        wrapperRef.current?.contains(document.activeElement) ?? false;
      setOpen(false);
      if (focusIsInside) triggerRef.current?.focus();
    }
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [open]);

  return (
    <span
      ref={wrapperRef}
      className={`relative inline-flex ${wrapperClassName}`}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => {
        if (!wrapperRef.current?.contains(document.activeElement)) {
          setOpen(false);
        }
      }}
      onBlur={(event) => {
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget)
        ) {
          setOpen(false);
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-describedby={panelId}
        onFocus={() => setOpen(true)}
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
        className={`inline-flex min-h-6 min-w-6 cursor-help items-center justify-center rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 ${className}`}
      >
        {children}
      </button>
      <span
        id={panelId}
        className={
          open
            ? `absolute bottom-full z-30 mb-2 w-max max-w-64 rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-left text-xs leading-snug font-normal text-zinc-300 shadow-lg ${PANEL_POSITION[align]}`
            : "sr-only"
        }
      >
        {explanation}
      </span>
    </span>
  );
}
