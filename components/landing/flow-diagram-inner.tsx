"use client";

import { useCallback, useId, useMemo, useState } from "react";
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Handle,
  Position,
  ReactFlow,
  getBezierPath,
  type Edge,
  type EdgeProps,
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
 *
 * The selected mode is the only authority for the picture: active wires keep
 * their marching dashes and additionally carry a single packet dot riding the
 * edge path (SMIL, so no rAF loop and nothing to throttle), and the nodes on
 * the route get a brighter border. Under prefers-reduced-motion nothing
 * travels — no packets, no auto-cycle — and the route still reads through the
 * static dashes, edge tint, and node borders.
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

type CardData = {
  title: string;
  sub: string;
  tone: Tone;
  dimmed?: boolean;
  /** Sits on the selected mode's route — carries the brighter border. */
  onRoute?: boolean;
};
type CardNodeType = Node<CardData, "card">;
type GroupData = { label: string; sub: string };
type GroupNodeType = Node<GroupData, "paypalEmulator">;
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

export function CardNode({ data }: NodeProps<CardNodeType>) {
  return (
    <div
      data-on-route={data.onRoute || undefined}
      className={`w-[236px] rounded-lg border bg-zinc-900 px-3.5 py-3 shadow-lg transition-[opacity,border-color] duration-500 ${
        data.dimmed ? "opacity-25 " : ""
      }${data.onRoute ? "border-zinc-400" : "border-zinc-700"}`}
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

function PayPalEmulatorGroupNode({ data }: NodeProps<GroupNodeType>) {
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
const NODE_TYPES = { card: CardNode, paypalEmulator: PayPalEmulatorGroupNode };

// ─── Layout ───────────────────────────────────────────────────────────────────

/** The card ids sitting on the selected mode's route — endpoints of its
 *  active wires. The group frame is a container, never an endpoint. */
function routeNodes(mode: Mode): Set<string> {
  const onRoute = new Set<string>();
  for (const w of WIRES) {
    if (w.modes.includes(mode)) {
      onRoute.add(w.source);
      onRoute.add(w.target);
    }
  }
  return onRoute;
}

/** Static positions; `dimmed` and `onRoute` are filled in per mode at render
 *  time. */
export function buildNodes(mode: Mode): LandingNode[] {
  const onRoute = routeNodes(mode);
  const nodes: LandingNode[] = [
    {
      id: "paypalEmulator",
      type: "paypalEmulator",
      position: { x: 330, y: 0 },
      style: { width: 300, height: 448 },
      data: { label: "PayPal Emulator", sub: "localhost:2999" },
    },
    {
      id: "app",
      type: "card",
      position: { x: 0, y: 150 },
      data: {
        title: "Your app",
        sub: "PAYPAL_API_BASE points at PayPal Emulator: the one line you change",
        tone: "blue",
      },
    },
    {
      id: "proxy",
      type: "card",
      position: { x: 32, y: 56 },
      parentId: "paypalEmulator",
      data: {
        title: "Recording API proxy",
        sub: "/api/paypal logs every call: status, latency, debug_id",
        tone: "sky",
      },
    },
    {
      id: "emulator",
      type: "card",
      position: { x: 32, y: 156 },
      parentId: "paypalEmulator",
      data: {
        title: "Local emulator",
        sub: "/api/mock: stateful orders, subscriptions, disputes",
        tone: "violet",
        dimmed: mode !== "offline",
      },
    },
    {
      id: "relay",
      type: "card",
      position: { x: 32, y: 256 },
      parentId: "paypalEmulator",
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
      parentId: "paypalEmulator",
      data: {
        title: "Dashboard · SQLite",
        sub: "payments, subscribers, disputes, events (⌘K searchable)",
        tone: "zinc",
      },
    },
    {
      id: "paypal",
      type: "card",
      position: { x: 760, y: 40 },
      data: {
        title: "PayPal sandbox",
        sub: "api-m.sandbox.paypal.com",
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
        sub: "*.trycloudflare.com: auto-registered PayPal webhook",
        tone: "orange",
        dimmed: mode !== "tunnel",
      },
    },
  ];
  for (const node of nodes) {
    if (node.type === "card") node.data.onRoute = onRoute.has(node.id);
  }
  return nodes;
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
  /** Packet timing in seconds: `dur` tracks the wire's length so dots move
   *  at one speed, and `begin` staggers them so the first frame after a mode
   *  switch reads as flow propagating down the route, not a synchronized
   *  departure. */
  packet: { dur: number; begin: number };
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
    packet: { dur: 1.6, begin: 0 },
  },
  {
    id: "proxy-emulator",
    source: "proxy",
    sourceHandle: "sb",
    target: "emulator",
    targetHandle: "tt",
    label: "no credentials → emulator",
    modes: ["offline"],
    packet: { dur: 0.8, begin: 1.2 },
  },
  {
    id: "emulator-relay",
    source: "emulator",
    sourceHandle: "sb",
    target: "relay",
    targetHandle: "tt",
    label: "fires real webhook events",
    modes: ["offline"],
    packet: { dur: 0.8, begin: 2.0 },
  },
  {
    id: "proxy-paypal",
    source: "proxy",
    sourceHandle: "sr",
    target: "paypal",
    targetHandle: "tl",
    label: "credentials set → real API",
    modes: ["tunnel", "poll"],
    packet: { dur: 1.6, begin: 1.2 },
  },
  {
    id: "paypal-tunnel",
    source: "paypal",
    sourceHandle: "sb",
    target: "tunnel",
    targetHandle: "tt",
    label: "webhook deliveries",
    modes: ["tunnel"],
    packet: { dur: 1.4, begin: 2.6 },
  },
  {
    id: "tunnel-relay",
    source: "tunnel",
    sourceHandle: "sl",
    target: "relay",
    targetHandle: "tr",
    label: "",
    modes: ["tunnel"],
    packet: { dur: 1.6, begin: 0.8 },
  },
  {
    id: "paypal-relay",
    source: "paypal",
    sourceHandle: "sl",
    target: "relay",
    targetHandle: "tr",
    label: "polled every few seconds: no tunnel",
    modes: ["poll"],
    packet: { dur: 2.2, begin: 0.8 },
  },
  {
    id: "relay-app",
    source: "relay",
    sourceHandle: "sl",
    target: "app",
    targetHandle: "tb",
    label: "forwarded to your handler",
    modes: ["offline", "tunnel", "poll"],
    packet: { dur: 2.0, begin: 0.4 },
  },
];

type WireEdgeData = { packet?: { dur: number; begin: number } };

export function buildEdges(mode: Mode, reducedMotion: boolean): Edge[] {
  return WIRES.map((w) => {
    const active = w.modes.includes(mode);
    return {
      id: w.id,
      type: "wire",
      source: w.source,
      sourceHandle: w.sourceHandle,
      target: w.target,
      targetHandle: w.targetHandle,
      animated: active,
      // The packet exists only while its wire is on the route AND motion is
      // welcome: SMIL answers to no media query, so the gate is whether the
      // element is rendered at all. Under reduce the wire's static dashes,
      // tint, and label still carry the route.
      data:
        active && !reducedMotion
          ? ({ packet: w.packet } satisfies WireEdgeData)
          : undefined,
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

/** The diagram's one edge type: the default bezier wire plus a single packet
 *  dot riding the path. The dot is SMIL `<animateMotion>` over the SAME path
 *  string the wire draws, so it cannot drift off the line it depicts, and it
 *  is mounted only for active wires under no-preference — `buildEdges` strips
 *  `data.packet` under reduced motion, so nothing here travels then. */
export function WireEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  label,
  labelStyle,
  labelShowBg,
  labelBgStyle,
  labelBgPadding,
  labelBgBorderRadius,
  style,
  interactionWidth,
  data,
}: EdgeProps) {
  const [path, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });
  const packet = (data as WireEdgeData | undefined)?.packet;
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        labelX={labelX}
        labelY={labelY}
        label={label}
        labelStyle={labelStyle}
        labelShowBg={labelShowBg}
        labelBgStyle={labelBgStyle}
        labelBgPadding={labelBgPadding}
        labelBgBorderRadius={labelBgBorderRadius}
        style={style}
        interactionWidth={interactionWidth}
      />
      {packet && (
        <circle
          data-testid={`rf__packet-${id}`}
          r={2.5}
          fill="#e4e4e7"
          opacity={0.9}
        >
          <animateMotion
            dur={`${packet.dur}s`}
            begin={`${packet.begin}s`}
            repeatCount="indefinite"
            path={path}
          />
        </circle>
      )}
    </>
  );
}

// edgeTypes, like nodeTypes, must be referentially stable across renders.
const EDGE_TYPES = { wire: WireEdge };

// ─── Component ────────────────────────────────────────────────────────────────

const CAPTIONS: Record<Mode, string> = {
  offline:
    "No credentials: the emulator answers every call, from orders and approvals to captures and signed webhooks, entirely on your machine. No PayPal account, no internet.",
  tunnel:
    "Add a sandbox app, switch PayPal Emulator's API target, and the same base URL forwards to PayPal's sandbox. The Cloudflare tunnel auto-registers as a webhook endpoint, so deliveries hit your local handler in real time: no deploy, no ngrok config.",
  poll: "No tunnel, no inbound connectivity: PayPal Emulator polls PayPal for new webhook events every few seconds (works behind any firewall) and forwards them to your local handler, signed by PayPal Emulator.",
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

export const NEXT_MODE: Record<Mode, Mode> = {
  offline: "tunnel",
  tunnel: "poll",
  poll: "offline",
};

export default function FlowDiagramInner() {
  const [mode, setMode] = useState<Mode>("offline");
  // Autoplay is motion the visitor did not ask for, so honour the OS setting.
  // Safe to read during init: this component is loaded with `ssr: false`, so
  // there is no server render to mismatch.
  const [reducedMotion] = useState(
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const [cycling, setCycling] = useState(!reducedMotion);
  const nodes = useMemo(() => buildNodes(mode), [mode]);
  const edges = useMemo(
    () => buildEdges(mode, reducedMotion),
    [mode, reducedMotion],
  );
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
        {/* Reduced motion gets no autoplay affordance: offering a control
            whose only output is motion the visitor already declined is worse
            than not offering it. */}
        {!cycling && !reducedMotion && (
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
        aria-label="Diagram of how PayPal Emulator sits between your app and PayPal"
        aria-describedby={captionId}
        className="mt-4"
      >
        <div className="h-[380px] overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 sm:h-[460px]">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={NODE_TYPES}
            edgeTypes={EDGE_TYPES}
            // React Flow 13 follows the visitor's system color scheme unless
            // told otherwise, and nothing above this canvas carries `.dark` or
            // `data-theme`, so a light-scheme visitor would get the light
            // palette on this dark page. `colorMode="dark"` forced it in 12.
            forceColorMode="dark"
            fitView
            // React Flow 13 reads a bare number as pixels. 12 read 0.06 as
            // 0.06 / (2 * 1.06) of the canvas on each side, which is 2.83%
            // (the 13.0.0 release notes give the same conversion, 0.1 ≈ 4.5%
            // and 1 ≈ 25%, under xyflow/xyflow#5927:
            // https://reactflow.dev/whats-new/2026-11-16).
            fitViewOptions={{ padding: "2.83%" }}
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
