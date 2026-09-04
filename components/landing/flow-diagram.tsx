"use client";

import dynamic from "next/dynamic";

// ReactFlow measures the DOM, so it renders client-side only. `ssr: false`
// must live in a client component — it is an error in Server Components in
// this Next.js version — hence this wrapper instead of importing the diagram
// from the landing page directly. The placeholder matches the diagram's
// footprint (toggle + canvas + caption) to avoid layout shift.
//
// It is NOT aria-hidden: it used to be, which meant a screen reader reached
// the "How it fits together" heading and found nothing under it until
// hydration finished. `role="status"` announces the wait politely and,
// once the diagram mounts, its own label and caption take over.
const FlowDiagramInner = dynamic(() => import("./flow-diagram-inner"), {
  ssr: false,
  loading: () => (
    <div
      role="status"
      className="flex h-[470px] items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900/40 sm:h-[550px]"
    >
      <span className="text-xs text-zinc-400">
        Loading the architecture diagram…
      </span>
    </div>
  ),
});

export function FlowDiagram() {
  return <FlowDiagramInner />;
}
