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

/**
 * How long a row's arrival tint is held once it has faded in (#523). The
 * motion contract's arrival window is 500-800ms: the tint fades in over the
 * li's `duration-700`, is held for this, then fades out over the same
 * duration — and under `prefers-reduced-motion` the same tint appears and
 * clears with no transition at all (`motion-reduce:transition-none`), which
 * is the static colour change the contract preserves feedback through.
 */
const ARRIVAL_HIGHLIGHT_MS = 700;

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
 * The feedback is a background tint on the row, faded in, held briefly, then
 * released: `transition-colors` runs both fades inside the contract's
 * arrival window under full motion, and `motion-reduce:transition-none`
 * makes the same tint a static colour change under reduced motion. The row's
 * own hover and focus treatment lives on the link inside it — a different
 * element and a faster duration, so the two never argue over one background.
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
        "transition-colors duration-700 motion-reduce:transition-none",
        fresh && "bg-sky-400/10",
      )}
    >
      {children}
    </li>
  );
}
