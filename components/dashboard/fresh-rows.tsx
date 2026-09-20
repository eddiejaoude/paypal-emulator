"use client";

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/cn";
import { useTimeout } from "@/lib/use-timeout";

/** Hold an obvious arrival highlight long enough to locate the changed row. */
const ARRIVAL_HIGHLIGHT_MS = 1200;

interface FreshRowsValue {
  /**
   * Row ids this list has rendered. The REF is what the context carries —
   * rows read and write `current` inside their mount effects, never during
   * render, which is the only place react-hooks/refs tolerates it.
   */
  seen: { current: Set<string> };
  /**
   * Whether the list's opening commit has finished. Read inside FreshRow's
   * mount effect: child effects run before the parent's, so every row in the
   * first cohort still sees `false` here, while a row inserted by a later
   * `router.refresh()` sees `true`. That ordering is what separates "the
   * list you opened" from "the row that just arrived" without a timer.
   */
  painted: { current: boolean };
}

const FreshRowsContext = createContext<FreshRowsValue | null>(null);

/**
 * Wrap one recent-activity list (`<ul>`) so its rows can tell a genuinely
 * new id from one they already drew.
 *
 * The identity lives here rather than in a module-level set because the
 * answer is per list and per visit: leave the Overview and come back and the
 * opening rows are, again, the opening rows — remounting the provider is
 * exactly what resets that.
 */
export function FreshRowsProvider({ children }: { children: React.ReactNode }) {
  const seen = useRef(new Set<string>());
  const painted = useRef(false);

  // Runs after every child effect in the same commit, which is the whole
  // mechanism: no row of the opening cohort can observe this as true.
  useEffect(() => {
    painted.current = true;
  }, []);

  const value = useMemo<FreshRowsValue>(() => ({ seen, painted }), []);

  return (
    <FreshRowsContext.Provider value={value}>
      {children}
    </FreshRowsContext.Provider>
  );
}

/**
 * A recent-list `<li>` that announces itself only when it is genuinely new:
 * its `id` was not in the list when the page was opened. Rows from the first
 * render, and rows re-rendered unchanged by a refresh, stay static — the
 * seen-set answers both, and the row key is the same stable id the server
 * already keys the list by, so an id that leaves the top five and returns
 * later is recognised rather than re-announced.
 *
 * The feedback uses a visible blue fill, inset edge and left marker, then
 * releases over the shared arrival window. Reduced motion keeps the same
 * color change but removes its transition.
 *
 * Outside a provider the row simply renders: never fresh, never crashing.
 */
export function FreshRow({
  id,
  children,
}: {
  id: string;
  children: React.ReactNode;
}) {
  const ctx = useContext(FreshRowsContext);
  const [fresh, setFresh] = useState(false);
  const schedule = useTimeout();

  useEffect(() => {
    if (!ctx) return;
    const { seen, painted } = ctx;
    if (seen.current.has(id)) return;
    seen.current.add(id);
    if (!painted.current) return;
    // The state change waits a frame rather than running in the effect body:
    // synchronous setState in an effect is a cascading render
    // (react-hooks/set-state-in-effect), and the frame gives the row a
    // painted baseline for the tint to fade in from — the same two-frame
    // reasoning the toast card mounts with.
    const frame = requestAnimationFrame(() => {
      setFresh(true);
      schedule(() => setFresh(false), ARRIVAL_HIGHLIGHT_MS);
    });
    return () => cancelAnimationFrame(frame);
  }, [id, ctx, schedule]);

  return (
    <li
      data-fresh={fresh ? "" : undefined}
      className={cn(
        "border-l-2 border-l-transparent transition-[background-color,border-color,box-shadow] duration-[1200ms] motion-reduce:transition-none",
        fresh &&
          "border-l-sky-300 bg-sky-500/25 shadow-[inset_0_0_0_1px_rgb(125_211_252_/_0.38),0_0_16px_rgb(14_165_233_/_0.16)]",
      )}
    >
      {children}
    </li>
  );
}
