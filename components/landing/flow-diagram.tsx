"use client";

import dynamic from "next/dynamic";

// ReactFlow measures the DOM, so it renders client-side only. `ssr: false`
// must live in a client component — it is an error in Server Components in
// this Next.js version — hence this wrapper instead of importing the diagram
// from the landing page directly. The placeholder matches the diagram's
// footprint (toggle + canvas + caption) to avoid layout shift.
const FlowDiagramInner = dynamic(() => import("./flow-diagram-inner"), {
  ssr: false,
  loading: () => (
    <div
      aria-hidden
      className="flex h-[470px] items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900/40 sm:h-[550px]"
    >
      <span className="text-xs text-zinc-400">Loading diagram…</span>
    </div>
  ),
});

export function FlowDiagram() {
  return <FlowDiagramInner />;
}
