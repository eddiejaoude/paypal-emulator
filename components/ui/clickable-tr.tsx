"use client";

import { useRouter } from "next/navigation";

interface Props {
  href: string;
  children: React.ReactNode;
  className?: string;
  /** Accessible name for the row, e.g. "Open customer alice@example.com". */
  label?: string;
}

/**
 * A table row that navigates on click — and, unlike a bare onClick tr, on
 * Enter/Space from the keyboard. Rows are focusable and announce as links.
 * A cell inside may still contain a real <Link> for middle/cmd-click support.
 */
export function ClickableTr({ href, children, className, label }: Props) {
  const router = useRouter();
  return (
    <tr
      role="link"
      tabIndex={0}
      aria-label={label}
      className={`cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500 ${className ?? ""}`}
      onClick={() => router.push(href)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          router.push(href);
        }
      }}
    >
      {children}
    </tr>
  );
}
