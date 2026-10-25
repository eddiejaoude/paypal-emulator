/**
 * `components/landing/flow-diagram-inner` — the active-route layer of the
 * landing diagram (#523).
 *
 * The selected mode is the only authority for the picture, so these tests
 * pin the DERIVATION rather than any pixel: which wires a mode activates,
 * which nodes sit on the route, and when the packet dot is allowed to exist.
 * The reduced-motion half matters most — SMIL `<animateMotion>` answers to
 * no media query, so "no travel" is enforced by not rendering the packet at
 * all, and the static route (animated-class dashes, tint, node borders) must
 * still be there when it is gone.
 *
 * The canvas itself is not mounted: ReactFlow measures the DOM, which jsdom
 * cannot do. What IS mounted are the two custom renderers in isolation —
 * WireEdge and CardNode take plain props — which is where the packet and the
 * route emphasis actually live.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { Position, ReactFlowProvider, type EdgeProps } from "@xyflow/react";
import {
  buildEdges,
  buildNodes,
  CardNode,
  NEXT_MODE,
  WireEdge,
} from "@/components/landing/flow-diagram-inner";

// EdgeText measures its label with `getBBox`, which jsdom does not
// implement — without a stand-in any labelled edge throws inside its effect.
// A zero rect leaves the label mounted but hidden, which is all the
// assertions here need (presence, not layout).
beforeAll(() => {
  if (typeof SVGGraphicsElement.prototype.getBBox !== "function") {
    SVGGraphicsElement.prototype.getBBox = () =>
      ({ x: 0, y: 0, width: 0, height: 0 }) as DOMRect;
  }
});

type Mode = Parameters<typeof buildEdges>[0];

type CardNodeProps = Parameters<typeof CardNode>[0];

function edgeProps(overrides: Partial<EdgeProps> = {}): EdgeProps {
  return {
    id: "test-edge",
    source: "source",
    target: "target",
    sourceX: 0,
    sourceY: 0,
    targetX: 120,
    targetY: 40,
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    ...overrides,
  };
}

function cardNodeProps(data: CardNodeProps["data"]): CardNodeProps {
  return {
    id: "test-card",
    data,
    type: "card",
    dragging: false,
    zIndex: 0,
    selectable: false,
    deletable: false,
    selected: false,
    draggable: false,
    isConnectable: false,
    positionAbsoluteX: 0,
    positionAbsoluteY: 0,
  } satisfies CardNodeProps;
}

/** Edge ids `buildEdges` marks active for each mode — the route itself. */
function activeIds(mode: Mode, reducedMotion = false): string[] {
  return buildEdges(mode, reducedMotion)
    .filter((e) => e.animated)
    .map((e) => e.id)
    .sort();
}

/** Card ids `buildNodes` marks on-route for a mode. */
function onRouteIds(mode: Mode): string[] {
  return buildNodes(mode)
    .filter((n) => n.type === "card" && n.data.onRoute)
    .map((n) => n.id)
    .sort();
}

function cardData(mode: Mode, id: string) {
  const node = buildNodes(mode).find((n) => n.id === id);
  if (!node || node.type !== "card") throw new Error(`no card ${id}`);
  return node.data;
}

describe("the mode selects the route", () => {
  it("lights each mode's wires and nothing else", () => {
    expect(activeIds("offline")).toEqual([
      "app-proxy",
      "emulator-relay",
      "proxy-emulator",
      "relay-app",
    ]);
    expect(activeIds("tunnel")).toEqual([
      "app-proxy",
      "paypal-tunnel",
      "proxy-paypal",
      "relay-app",
      "tunnel-relay",
    ]);
    expect(activeIds("poll")).toEqual([
      "app-proxy",
      "paypal-relay",
      "proxy-paypal",
      "relay-app",
    ]);
  });

  it("labels only active wires, and only when they carry copy", () => {
    const tunnel = buildEdges("tunnel", false);
    expect(tunnel.find((e) => e.id === "proxy-paypal")?.label).toBe(
      "credentials set → real API",
    );
    // tunnel-relay is active but intentionally unlabelled.
    expect(tunnel.find((e) => e.id === "tunnel-relay")?.label).toBeUndefined();
    // Off-route wires show no copy from another mode's story.
    expect(
      tunnel.find((e) => e.id === "proxy-emulator")?.label,
    ).toBeUndefined();
  });
});

describe("packets ride the active route, and only when motion is welcome", () => {
  it("attaches one timed packet to every active wire under no-preference", () => {
    for (const edge of buildEdges("tunnel", false)) {
      const active = edge.animated === true;
      const packet = (edge.data as { packet?: { dur: number; begin: number } })
        ?.packet;
      if (active) {
        expect(
          packet,
          `${edge.id} is on the route but carries no packet`,
        ).toBeDefined();
        expect(packet?.dur, `${edge.id}`).toBeGreaterThan(0);
        expect(packet?.begin, `${edge.id}`).toBeGreaterThanOrEqual(0);
      } else {
        expect(
          packet,
          `${edge.id} is off the route but carries a packet`,
        ).toBeUndefined();
      }
    }
  });

  it("mounts the SMIL dot on the edge's own path", () => {
    const { container } = render(
      <svg>
        <WireEdge
          {...edgeProps({
            id: "app-proxy",
            source: "app",
            target: "proxy",
            data: { packet: { dur: 1.6, begin: 0.4 } },
          })}
        />
      </svg>,
    );

    const motion = container.querySelector("animateMotion");
    expect(motion).not.toBeNull();
    expect(motion?.getAttribute("dur")).toBe("1.6s");
    expect(motion?.getAttribute("begin")).toBe("0.4s");
    expect(motion?.getAttribute("repeatCount")).toBe("indefinite");
    // The dot rides the same path string the wire draws — it cannot drift
    // off the line it depicts.
    const drawn = container.querySelector("path.react-flow__edge-path");
    expect(motion?.getAttribute("path")).toBe(drawn?.getAttribute("d"));
    expect(container.querySelector("circle")).not.toBeNull();
  });

  it("renders no packet element when the wire carries none", () => {
    const { container } = render(
      <svg>
        <WireEdge
          {...edgeProps({
            id: "proxy-paypal",
            source: "proxy",
            target: "paypal",
          })}
        />
      </svg>,
    );

    expect(container.querySelector("animateMotion")).toBeNull();
    expect(container.querySelector("circle")).toBeNull();
  });

  it("strips every packet under reduced motion while the static route stays lit", () => {
    for (const mode of ["offline", "tunnel", "poll"] as Mode[]) {
      const edges = buildEdges(mode, true);
      // No packet anywhere — nothing may travel.
      expect(
        edges.every((e) => e.data === undefined),
        `${mode} still carries packet data under reduced motion`,
      ).toBe(true);
      // …but the route still reads: active wires keep their animated-class
      // dashes (suppressed to a static pattern by globals.css under reduce)
      // and their brighter stroke.
      const lit = edges.filter((e) => e.animated);
      expect(lit.length).toBeGreaterThan(0);
      for (const edge of lit) {
        expect(edge.style?.opacity).toBe(1);
      }
    }
  });
});

describe("nodes on the route are emphasised", () => {
  it("marks each mode's endpoints and nothing else", () => {
    expect(onRouteIds("offline")).toEqual([
      "app",
      "emulator",
      "proxy",
      "relay",
    ]);
    expect(onRouteIds("tunnel")).toEqual([
      "app",
      "paypal",
      "proxy",
      "relay",
      "tunnel",
    ]);
    expect(onRouteIds("poll")).toEqual(["app", "paypal", "proxy", "relay"]);
  });

  it("keeps emphasis independent of dimming", () => {
    // The dashboard card is never a wire endpoint; the emulator is off the
    // tunnel route, so it is dimmed AND unmarked; PayPal is dimmed offline.
    expect(cardData("offline", "dash").onRoute).toBeFalsy();
    expect(cardData("tunnel", "emulator")).toMatchObject({
      dimmed: true,
      onRoute: false,
    });
    expect(cardData("offline", "paypal")).toMatchObject({
      dimmed: true,
      onRoute: false,
    });
    // The group frame is a container, never an endpoint.
    const paypalEmulator = buildNodes("offline").find(
      (n) => n.id === "paypalEmulator",
    );
    expect(paypalEmulator?.data).not.toHaveProperty("onRoute");
  });

  it("renders the static emphasis hook and brighter border", () => {
    // The provider is only for the invisible <Handle> wire points inside the
    // card, which read the flow store; the card itself is plain markup.
    const { container } = render(
      <ReactFlowProvider>
        <CardNode
          {...cardNodeProps({
            title: "Webhook relay",
            sub: "signed deliveries",
            tone: "green",
            onRoute: true,
          })}
        />
      </ReactFlowProvider>,
    );

    const card = container.firstElementChild as HTMLElement;
    expect(card.getAttribute("data-on-route")).toBe("true");
    expect(card.className).toContain("border-zinc-400");
  });

  it("renders no emphasis hook off the route", () => {
    const { container } = render(
      <ReactFlowProvider>
        <CardNode
          {...cardNodeProps({
            title: "Dashboard · SQLite",
            sub: "payments, subscribers",
            tone: "zinc",
            dimmed: true,
          })}
        />
      </ReactFlowProvider>,
    );

    const card = container.firstElementChild as HTMLElement;
    expect(card.getAttribute("data-on-route")).toBeNull();
    expect(card.className).toContain("border-zinc-700");
    expect(card.className).toContain("opacity-25");
  });
});

describe("the auto-cycle order", () => {
  it("walks the three stories in a fixed loop", () => {
    expect(NEXT_MODE.offline).toBe("tunnel");
    expect(NEXT_MODE.tunnel).toBe("poll");
    expect(NEXT_MODE.poll).toBe("offline");
  });
});
