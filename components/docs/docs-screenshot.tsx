"use client";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { IconX } from "@/components/ui/icons";
import { DOCS_SCREENSHOT_SIZE } from "@/lib/docs-screenshots";
import { lockScroll, trapTabTarget } from "@/lib/focus-trap";

/**
 * A docs screenshot (#1428) that opens at full size.
 *
 * Every screenshot is the whole 1440px window, so at the docs' 704px column
 * its text is about half size and unreadable. Pressing the image opens it at
 * its own pixels, where the text is the size the app draws it.
 *
 * The image is the content of a real button, named by the alt text plus the
 * visible "Enlarge", so the keyboard reaches it and a screen reader says what
 * it does. The full-size view is a dialog the way every PayPal Emulator dialog is
 * one (components/layout/header/sandbox-sheet.tsx): focus moves in, Tab stays
 * inside, the page behind stops scrolling, and Escape, the backdrop or ✕
 * close it and hand focus back to the button.
 *
 * Unoptimized: on this server the image optimizer's own fetch of the file
 * is answered 404 ("internal response is invalid", measured for #1428), so
 * an optimized image renders broken.
 */
export function DocsScreenshot({ src, alt }: { src: string; alt: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        size="none"
        onClick={() => setOpen(true)}
        className="group relative mt-6 block w-full cursor-zoom-in rounded-2xl focus-visible:outline-offset-2"
      >
        <Image
          src={src}
          alt={alt}
          width={DOCS_SCREENSHOT_SIZE.width}
          height={DOCS_SCREENSHOT_SIZE.height}
          unoptimized
          className="h-auto w-full"
        />
        <span className="absolute bottom-3 right-3 rounded-md border border-zinc-700 bg-zinc-900/90 px-2 py-1 text-xs font-medium text-zinc-200 group-hover:border-zinc-500">
          Enlarge
        </span>
      </Button>
      {open &&
        createPortal(
          <FullSize src={src} alt={alt} onClose={() => setOpen(false)} />,
          document.body,
        )}
    </>
  );
}

function FullSize({
  src,
  alt,
  onClose,
}: {
  src: string;
  alt: string;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  // Read through a ref so the lifecycle effect below runs on open and close
  // only, as sandbox-sheet.tsx explains for its own.
  const latestClose = useRef(onClose);
  useEffect(() => {
    latestClose.current = onClose;
  });

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const unlockScroll = lockScroll(document.body);

    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        latestClose.current();
        return;
      }
      if (e.key !== "Tab" || !panelRef.current) return;
      const next = trapTabTarget(
        panelRef.current,
        document.activeElement,
        e.shiftKey,
      );
      if (!next) return;
      e.preventDefault();
      next.focus();
    }
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      unlockScroll();
      previouslyFocused?.focus();
    };
  }, []);

  return (
    // The overlay scrolls, both ways, so an image wider or taller than the
    // window can be read to its edges, and a press on the overlay itself,
    // outside the image, closes.
    //
    // ✕ shares the image's grid cell and is `sticky`, not `fixed`: sticky
    // keeps it in the top right corner of the window as the image scrolls,
    // and keeps it inside the overlay's scroll chain, so the arrow keys
    // scroll the overlay while focus sits on it. A `fixed` button leaves
    // that chain, and the arrow keys then scroll nothing.
    <div
      className="fixed inset-0 z-50 overflow-auto bg-zinc-950/90 p-4 sm:p-8"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={alt}
        className="mx-auto grid w-max"
      >
        <Button
          ref={closeRef}
          variant="default"
          size="none"
          onClick={onClose}
          aria-label="Close the full-size screenshot"
          className="sticky right-4 top-4 z-10 col-start-1 row-start-1 m-4 h-10 w-10 self-start justify-self-end rounded-md"
        >
          <IconX size={16} />
        </Button>
        {/* alt="" because the dialog already carries the alt text as its
            name. mt-14 leaves ✕ (m-4 + h-10) an empty band above the image,
            so in a window wide enough for the whole image it never covers
            the frame's right-aligned title. */}
        <Image
          src={src}
          alt=""
          width={DOCS_SCREENSHOT_SIZE.width}
          height={DOCS_SCREENSHOT_SIZE.height}
          unoptimized
          className="col-start-1 row-start-1 mt-14 block max-w-none"
        />
      </div>
    </div>
  );
}
