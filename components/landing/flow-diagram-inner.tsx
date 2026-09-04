"use client";

import { useCallback, useId, useMemo, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Handle,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Button } from "@/components/ui/button";

/**
 * Animated architecture diagram for the landing page. Purely presentational:
 * dragging, zooming, and selection are disabled so the canvas reads as an
 * illustration, not an editor. A mode toggle re-lights the edges to show the
 * one-variable switch between the offline emulator and real PayPal.
 *
 * The modes auto-cycle so a visitor sees all three stories without clicking;
 * the active chip fills left-to-right as a countdown, and the fill's
 * `animationend` — not a timer — advances the mode, so bar and switch can
 * never drift apart. Clicking any chip stops the cycle for good: once someone
 * has chosen a mode, moving it out from under them is hostile.
 */

// Tunnel and poll mode are the product's two mutually-exclusive webhook relay
// modes, so the diagram shows them as separate stories rather than both at once.
type Mode = "offline" | "tunnel" | "poll";

// ─── Custom nodes ─────────────────────────────────────────────────────────────

type Tone = "blue" | "violet" | "green" | "orange" | "sky" | "zinc";

const DOT: Record<Tone, string> = {
  blue: "bg-blue-400",
  violet: "bg-violet-400",
  green: "bg-green-400",
  orange: "bg-orange-400",
  sky: "bg-sky-400",
  zinc: "bg-zinc-400",
};

type CardData = { title: string; sub: string; tone: Tone; dimmed?: boolean };
type CardNodeType = Node<CardData, "card">;
type GroupData = { label: string; sub: string };
type GroupNodeType = Node<GroupData, "studio">;
type LandingNode = CardNodeType | GroupNodeType;

const HIDDEN_HANDLE: React.CSSProperties = {
  opacity: 0,
  width: 1,
  height: 1,
  minWidth: 0,
  minHeight: 0,
  border: 0,
  background: "transparent",
};

/** Invisible connection points on all four sides, so edges can enter/leave
 *  wherever the layout needs without visible dots on the cards. */
function WirePoints() {
  return (
    <>
      <Handle
        type="target"
        id="tl"
        position={Position.Left}
        style={HIDDEN_HANDLE}
      />
      <Handle
        type="target"
        id="tt"
        position={Position.Top}
        style={HIDDEN_HANDLE}
      />
      <Handle
        type="target"
        id="tr"
        position={Position.Right}
        style={HIDDEN_HANDLE}
      />
      <Handle
        type="target"
        id="tb"
        position={Position.Bottom}
        style={HIDDEN_HANDLE}
      />
      <Handle
        type="source"
        id="sr"
        position={Position.Right}
        style={HIDDEN_HANDLE}
      />
      <Handle
        type="source"
        id="sb"
        position={Position.Bottom}
        style={HIDDEN_HANDLE}
      />
      <Handle
        type="source"
        id="sl"
        position={Position.Left}
        style={HIDDEN_HANDLE}
      />
    </>
  );
}

function CardNode({ data }: NodeProps<CardNodeType>) {
  return (
    <div
      className={`w-[236px] rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-3 shadow-lg transition-opacity duration-300 ${
        data.dimmed ? "opacity-25" : ""
      }`}
    >
      <div className="flex items-center gap-2">
        <span
          className={`h-1.5 w-1.5 flex-shrink-0 rounded-full ${DOT[data.tone]}`}
        />
        <p className="text-xs font-medium text-zinc-200">{data.title}</p>
      </div>
      <p className="mt-1 font-mono text-[10px] leading-relaxed text-zinc-400">
        {data.sub}
      </p>
      <WirePoints />
    </div>
  );
}

function StudioGroupNode({ data }: NodeProps<GroupNodeType>) {
  return (
    <div className="h-full w-full rounded-xl border border-zinc-700/70 bg-zinc-900/30">
      <div className="flex items-baseline gap-2 px-4 pt-3">
        <p className="text-xs font-semibold text-zinc-100">{data.label}</p>
        <p className="font-mono text-[10px] text-zinc-400">{data.sub}</p>
      </div>
    </div>
  );
}

// nodeTypes must be referentially stable across renders — module scope.
const NODE_TYPES = { card: CardNode, studio: StudioGroupNode };

// ─── Layout ───────────────────────────────────────────────────────────────────

/** Static positions; `dimmed` is filled in per mode at render time. */
function buildNodes(mode: Mode): LandingNode[] {
  return [
    // Parents must precede children in the array.
    {
      id: "studio",
      type: "studio",
      position: { x: 330, y: 0 },
      style: { width: 300, height: 448 },
      data: { label: "PayPal Studio", sub: "localhost:2999" },
    },
    {
      id: "app",
      type: "card",
      position: { x: 0, y: 150 },
      data: {
        title: "Your app",
        sub: "PAYPAL_API_BASE points at Studio — the one line you change",
        tone: "blue",
      },
    },
    {
      id: "proxy",
      type: "card",
      position: { x: 32, y: 56 },
      parentId: "studio",
      data: {
        title: "Recording API proxy",
        sub: "/api/paypal — every call logged: status, latency, debug_id",
        tone: "sky",
      },
    },
    {
      id: "emulator",
      type: "card",
      position: { x: 32, y: 156 },
      parentId: "studio",
      data: {
        title: "PayPal emulator",
        sub: "/api/mock — stateful orders, subscriptions, disputes",
        tone: "violet",
        dimmed: mode !== "offline",
      },
    },
    {
      id: "relay",
      type: "card",
      position: { x: 32, y: 256 },
      parentId: "studio",
      data: {
        title: "Webhook relay",
        sub: "signed deliveries, verification included",
        tone: "green",
      },
    },
    {
      id: "dash",
      type: "card",
      position: { x: 32, y: 356 },
      parentId: "studio",
      data: {
        title: "Dashboard · SQLite",
        sub: "payments, subscribers, disputes, events — ⌘K searchable",
        tone: "zinc",
      },
    },
    {
      id: "paypal",
      type: "card",
      position: { x: 760, y: 40 },
      data: {
        title: "PayPal sandbox / live",
        // Both hosts, because the node's title names both environments — one
        // host read as "sandbox / live" is the kind of detail a reader copies.
        sub: "api-m.sandbox.paypal.com · api-m.paypal.com",
        tone: "blue",
        dimmed: mode === "offline",
      },
    },
    {
      id: "tunnel",
      type: "card",
      position: { x: 760, y: 250 },
      data: {
        title: "Cloudflare tunnel",
        sub: "*.trycloudflare.com — auto-registered PayPal webhook",
        tone: "orange",
        dimmed: mode !== "tunnel",
      },
    },
  ];
}

// ─── Wiring ───────────────────────────────────────────────────────────────────

type Wire = {
  id: string;
  source: string;
  sourceHandle: string;
  target: string;
  targetHandle: string;
  label: string;
  modes: Mode[];
};

const WIRES: Wire[] = [
  {
    id: "app-proxy",
    source: "app",
    sourceHandle: "sr",
    target: "proxy",
    targetHandle: "tl",
    label: "create · capture · subscribe",
    modes: ["offline", "tunnel", "poll"],
  },
  {
    id: "proxy-emulator",
    source: "proxy",
    sourceHandle: "sb",
    target: "emulator",
    targetHandle: "tt",
    label: "no credentials → emulator",
    modes: ["offline"],
  },
  {
    id: "emulator-relay",
    source: "emulator",
    sourceHandle: "sb",
    target: "relay",
    targetHandle: "tt",
    label: "fires real webhook events",
    modes: ["offline"],
  },
  {
    id: "proxy-paypal",
    source: "proxy",
    sourceHandle: "sr",
    target: "paypal",
    targetHandle: "tl",
    label: "credentials set → real API",
    modes: ["tunnel", "poll"],
  },
  {
    id: "paypal-tunnel",
    source: "paypal",
    sourceHandle: "sb",
    target: "tunnel",
    targetHandle: "tt",
    label: "webhook deliveries",
    modes: ["tunnel"],
  },
  {
    id: "tunnel-relay",
    source: "tunnel",
    sourceHandle: "sl",
    target: "relay",
    targetHandle: "tr",
    label: "",
    modes: ["tunnel"],
  },
  {
    id: "paypal-relay",
    source: "paypal",
    sourceHandle: "sl",
    target: "relay",
    targetHandle: "tr",
    label: "polled every few seconds — no tunnel",
    modes: ["poll"],
  },
  {
    id: "relay-app",
    source: "relay",
    sourceHandle: "sl",
    target: "app",
    targetHandle: "tb",
    label: "forwarded to your handler",
    modes: ["offline", "tunnel", "poll"],
  },
];

function buildEdges(mode: Mode): Edge[] {
  return WIRES.map((w) => {
    const active = w.modes.includes(mode);
    return {
      id: w.id,
      source: w.source,
      sourceHandle: w.sourceHandle,
      target: w.target,
      targetHandle: w.targetHandle,
      animated: active,
      label: active && w.label ? w.label : undefined,
      interactionWidth: 0,
      style: {
        stroke: active ? "#71717a" : "#3f3f46",
        strokeWidth: 1.5,
        opacity: active ? 1 : 0.25,
        transition: "opacity 0.3s, stroke 0.3s",
      },
      labelStyle: {
        fill: "#a1a1aa",
        fontSize: 10,
        fontFamily: "var(--font-geist-mono), monospace",
      },
      labelBgStyle: { fill: "#09090b", fillOpacity: 0.85 },
      labelBgPadding: [6, 3] as [number, number],
      labelBgBorderRadius: 4,
    };
  });
}

// ─── Component ────────────────────────────────────────────────────────────────

const CAPTIONS: Record<Mode, string> = {
  offline:
    "No credentials: the emulator answers — orders, approvals, captures, and signed webhooks, entirely on your machine. No PayPal account, no internet.",
  tunnel:
    "Add sandbox credentials and the same base URL forwards to real PayPal. The Cloudflare tunnel auto-registers as a webhook endpoint, so deliveries hit your local handler in real time — no deploy, no ngrok config.",
  poll: "No tunnel, no inbound connectivity: Studio polls PayPal for new webhook events every few seconds — works behind any firewall — and forwards them to your local handler, signed by Studio.",
};

const MODES: Array<{ id: Mode; label: string; activeChip: string }> = [
  {
    id: "offline",
    label: "Offline · no credentials",
    activeChip: "border-violet-700 bg-violet-950/40 text-violet-300",
  },
  {
    id: "tunnel",
    label: "Sandbox · tunnel",
    activeChip: "border-sky-700 bg-sky-950/40 text-sky-300",
  },
  {
    id: "poll",
    label: "Sandbox · poll mode",
    activeChip: "border-orange-700 bg-orange-950/40 text-orange-300",
  },
];

const IDLE_CHIP =
  "border-zinc-800 bg-zinc-900 text-zinc-400 hover:border-zinc-700 hover:text-zinc-300";

const NEXT_MODE: Record<Mode, Mode> = {
  offline: "tunnel",
  tunnel: "poll",
  poll: "offline",
};

export default function FlowDiagramInner() {
  const [mode, setMode] = useState<Mode>("offline");
  // Autoplay is motion the visitor did not ask for, so honour the OS setting.
  // Safe to read during init: this component is loaded with `ssr: false`, so
  // there is no server render to mismatch.
  const [cycling, setCycling] = useState(
    () => !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const nodes = useMemo(() => buildNodes(mode), [mode]);
  const edges = useMemo(() => buildEdges(mode), [mode]);
  // The caption's id, so `aria-describedby` can point at it without a
  // hand-picked global id.
  const captionId = useId();

  const pick = useCallback((m: Mode) => {
    setMode(m);
    setCycling(false);
  }, []);

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        {MODES.map((m) => {
          const active = mode === m.id;
          return (
            // Left as a raw <button>: the mode chips wear a per-mode
            // palette (violet / sky / orange) that belongs to the diagram,
            // not to the button vocabulary in components/ui/button.tsx.
            <button
              key={m.id}
              type="button"
              aria-pressed={active}
              onClick={() => pick(m.id)}
              className={`relative overflow-hidden rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
                active ? m.activeChip : IDLE_CHIP
              }`}
            >
              {active && cycling && (
                <span
                  // Keyed by mode so the fill restarts from empty on each
                  // switch; its end is what advances the cycle. The dwell time
                  // is the animation's duration, in globals.css.
                  key={mode}
                  aria-hidden
                  onAnimationEnd={() => setMode(NEXT_MODE[mode])}
                  className="absolute inset-0 origin-left animate-tab-progress bg-current opacity-15"
                />
              )}
              <span className="relative">{m.label}</span>
            </button>
          );
        })}
        {!cycling && (
          <Button variant="ghost" pill onClick={() => setCycling(true)}>
            Auto-cycle
          </Button>
        )}
      </div>

      {/* The canvas is an illustration, so it is labelled as one and its
          per-mode explanation is attached as the description — an aria-label
          on the role-less <div> this used to be is ignored by assistive tech,
          and no axe rule catches that.

          The label lives on the <figure> (implicit role=figure), NOT on a
          `role="img"` wrapper around the canvas: React Flow renders its own
          attribution link inside, and a role that promises no interactive
          content while containing a focusable link is axe's serious
          `nested-interactive` — proven by e2e/a11y.spec.ts, which now audits
          the page with the diagram mounted. role=figure is named the same way
          and permits the link. */}
      <figure
        aria-label="Diagram of how Studio sits between your app and PayPal"
        aria-describedby={captionId}
        className="mt-4"
      >
        <div className="h-[380px] overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 sm:h-[460px]">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={NODE_TYPES}
            colorMode="dark"
            fitView
            fitViewOptions={{ padding: 0.06 }}
            nodesDraggable={false}
            nodesConnectable={false}
            nodesFocusable={false}
            edgesFocusable={false}
            elementsSelectable={false}
            panOnDrag={false}
            zoomOnScroll={false}
            zoomOnPinch={false}
            zoomOnDoubleClick={false}
            preventScrolling={false}
          >
            <Background
              variant={BackgroundVariant.Dots}
              gap={24}
              size={1}
              color="#27272a"
            />
          </ReactFlow>
        </div>

        <figcaption
          id={captionId}
          aria-live="polite"
          className="mt-4 max-w-2xl text-sm text-zinc-400"
        >
          {CAPTIONS[mode]}
        </figcaption>
      </figure>
    </div>
  );
}
