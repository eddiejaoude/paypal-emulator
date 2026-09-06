"use client";

/**
 * The in-page navigation beside the panels, and the observer that decides
 * which section it highlights.
 */

import { useEffect, useState } from "react";
import { SectionLabel } from "@/components/ui/section-label";

export interface NavItem {
  id: string;
  label: string;
}

// ─── In-page navigation ───────────────────────────────────────────────────────

/**
 * Which section the reader is looking at, tracked against a thin reading line
 * a quarter of the way down the viewport: whichever section crosses it is the
 * current one. A band instead of a line hands the highlight to whatever has
 * four pixels left on screen above the section actually being read; when
 * nothing crosses (a gap between sections) the last answer stands.
 *
 * `ids` is in DOM order, and the observer only reports what CHANGED, so the
 * crossing set is kept rather than recomputed from each callback.
 */
export function useActiveSection(ids: string[]): string {
  const key = ids.join(",");
  const [active, setActive] = useState(ids[0] ?? "");

  useEffect(() => {
    const order = key ? key.split(",") : [];
    const elements = order
      .map((id) => document.getElementById(id))
      .filter((el): el is HTMLElement => el !== null);
    if (elements.length === 0) return;

    const crossing = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) crossing.add(entry.target.id);
          else crossing.delete(entry.target.id);
        }
        const current = order.find((id) => crossing.has(id));
        if (current) setActive(current);
      },
      { rootMargin: "-25% 0px -74% 0px" },
    );
    for (const el of elements) observer.observe(el);
    return () => observer.disconnect();
  }, [key]);

  return active;
}

export function SectionRail({
  items,
  activeId,
  onNavigate,
}: {
  items: NavItem[];
  activeId: string;
  onNavigate: (id: string) => void;
}) {
  return (
    <nav aria-label="Test Lab sections" className="min-w-0">
      <SectionLabel as="p" className="mb-2 hidden text-[10px] lg:block">
        On this page
      </SectionLabel>
      <ul className="flex gap-1.5 overflow-x-auto pb-1 lg:flex-col lg:gap-0.5 lg:overflow-visible lg:pb-0">
        {items.map((item) => {
          const active = item.id === activeId;
          return (
            <li key={item.id} className="flex-shrink-0">
              <a
                href={`#${item.id}`}
                onClick={() => onNavigate(item.id)}
                aria-current={active ? "location" : undefined}
                className={`block whitespace-nowrap rounded border px-2.5 py-1.5 text-xs transition-colors lg:whitespace-normal ${
                  active
                    ? "border-zinc-700 bg-zinc-800 text-zinc-100"
                    : "border-transparent text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
                }`}
              >
                {item.label}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
