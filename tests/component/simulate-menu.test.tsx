/**
 * `components/dashboard/simulate-menu`: the subscribers table's floating
 * Simulate menu (#966).
 *
 * The panel is `position: fixed` and placed from the trigger's rect, so the
 * placement rules are the contract here: below when it fits, above when that
 * side has more room, clamped into the viewport, and closed once the trigger
 * scrolls out of sight. jsdom lays nothing out, so every rect is supplied,
 * and it does not expand the `overflow` shorthand, so the scroller below
 * sets both axes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  SimulateMenu,
  type Simulation,
} from "@/components/dashboard/simulate-menu";
import { at } from "../support/at";

const VIEWPORT = { width: 1024, height: 768 };
/** `w-96`. */
const PANEL_WIDTH = 384;

function box(left: number, top: number, width: number, height: number) {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  };
}

let triggerRect = box(800, 100, 80, 24);
let clipRect = box(0, 0, VIEWPORT.width, VIEWPORT.height);
let panelHeight = 300;

beforeEach(() => {
  triggerRect = box(800, 100, 80, 24);
  clipRect = box(0, 0, VIEWPORT.width, VIEWPORT.height);
  panelHeight = 300;
  vi.stubGlobal("innerWidth", VIEWPORT.width);
  vi.stubGlobal("innerHeight", VIEWPORT.height);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      if (this.getAttribute("aria-haspopup") === "menu") return triggerRect;
      if (this.hasAttribute("data-clip")) return clipRect;
      return box(0, 0, VIEWPORT.width, VIEWPORT.height);
    },
  );
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.querySelector(':scope > [role="menu"]') ? PANEL_WIDTH : 0;
    },
  );
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
    function (this: Element) {
      return this.querySelector(':scope > [role="menu"]') ? panelHeight : 0;
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function sim(
  label: string,
  group: Simulation["group"],
  onSelect = vi.fn(),
): Simulation {
  return { label, description: `${label} fires an event.`, group, onSelect };
}

const FULL: Simulation[] = [
  sim("Renew now", "Billing"),
  sim("Advance to date…", "Billing"),
  sim("Fail payment", "Failed payment"),
  sim("Refund last payment", "Money back"),
  sim("Reverse last payment", "Money back"),
  sim("Expire term", "End of term"),
];

function menuTree(simulations: Simulation[]) {
  return (
    <>
      <button type="button">Before</button>
      <div data-clip="" style={{ overflowX: "auto", overflowY: "auto" }}>
        <SimulateMenu simulations={simulations} disabled={false} />
        <button type="button">After</button>
      </div>
    </>
  );
}

function renderMenu(simulations: Simulation[] = FULL) {
  render(menuTree(simulations));
  return screen.getByRole("button", { name: "Simulate" });
}

async function open(trigger: HTMLElement) {
  await userEvent.setup().click(trigger);
  const menu = screen.getByRole("menu", { name: "Simulate" });
  const panel = menu.parentElement;
  if (!panel) throw new Error("the menu has no panel");
  return { menu, panel, items: within(menu).getAllByRole("menuitem") };
}

describe("Simulate menu placement (#966)", () => {
  it("opens below the trigger with the right edges aligned when it fits", async () => {
    const { panel } = await open(renderMenu());
    // 880 (trigger right) - 384; 124 (trigger bottom) + 4.
    expect(panel.style.left).toBe("496px");
    expect(panel.style.top).toBe("128px");
    expect(panel.style.bottom).toBe("");
    // 768 - 124 - 4 - 12.
    expect(panel.style.maxHeight).toBe("628px");
  });

  it("flips above when below is too short and above has more room", async () => {
    triggerRect = box(800, 600, 80, 24);
    const { panel } = await open(renderMenu());
    expect(panel.style.top).toBe("");
    // 768 - 600 + 4, capped by the 600 - 4 - 12 above it.
    expect(panel.style.bottom).toBe("172px");
    expect(panel.style.maxHeight).toBe("584px");
  });

  it("stays below and scrolls inside itself when neither side holds it but below is larger", async () => {
    triggerRect = box(800, 300, 80, 24);
    panelHeight = 600;
    const { panel } = await open(renderMenu());
    expect(panel.style.top).toBe("328px");
    expect(panel.style.maxHeight).toBe("428px");
  });

  it("is clamped to the gutter when the trigger sits near the left edge", async () => {
    triggerRect = box(20, 100, 80, 24);
    const { panel } = await open(renderMenu());
    expect(panel.style.left).toBe("12px");
  });

  it("follows the trigger while it stays in sight", async () => {
    const { panel } = await open(renderMenu());
    triggerRect = box(800, 200, 80, 24);
    fireEvent.scroll(window);
    expect(panel.style.top).toBe("228px");
  });

  it("closes and hands focus back when the trigger scrolls out of its scroller", async () => {
    const trigger = renderMenu();
    const { items } = await open(trigger);
    expect(document.activeElement).toBe(at(items, 0));

    clipRect = box(0, 0, VIEWPORT.width, 50);
    const scroller = document.querySelector("[data-clip]");
    if (!scroller) throw new Error("no scroller rendered");
    fireEvent.scroll(scroller);

    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("leaves focus alone when it scrolls away while focus is elsewhere", async () => {
    await open(renderMenu());
    const before = screen.getByRole("button", { name: "Before" });
    before.focus();

    clipRect = box(0, 0, VIEWPORT.width, 50);
    fireEvent.scroll(window);

    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(before);
  });
});

describe("Simulate menu keyboard contract", () => {
  it("ArrowUp on the trigger opens on the last item, and the arrows wrap", () => {
    const trigger = renderMenu();
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    const items = screen.getAllByRole("menuitem");
    expect(document.activeElement).toBe(at(items, 5));

    fireEvent.keyDown(at(items, 5), { key: "ArrowDown" });
    expect(document.activeElement).toBe(at(items, 0));
    fireEvent.keyDown(at(items, 0), { key: "ArrowUp" });
    expect(document.activeElement).toBe(at(items, 5));
    fireEvent.keyDown(at(items, 5), { key: "Home" });
    expect(document.activeElement).toBe(at(items, 0));
    fireEvent.keyDown(at(items, 0), { key: "End" });
    expect(document.activeElement).toBe(at(items, 5));
  });

  it("ArrowDown on the trigger opens on the first item", () => {
    const trigger = renderMenu();
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(document.activeElement).toBe(at(screen.getAllByRole("menuitem"), 0));
  });

  it("Escape closes it and returns focus to the trigger", async () => {
    const trigger = renderMenu();
    const { menu } = await open(trigger);
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("Tab closes it without pulling focus back to the trigger", async () => {
    const trigger = renderMenu();
    const { menu } = await open(trigger);
    fireEvent.keyDown(menu, { key: "Tab" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).not.toBe(trigger);
  });

  it("a mousedown outside closes it", async () => {
    await open(renderMenu());
    fireEvent.mouseDown(screen.getByRole("button", { name: "Before" }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("choosing an item runs it once, closes, and returns focus", async () => {
    const renew = vi.fn();
    const trigger = renderMenu([sim("Renew now", "Billing", renew)]);
    const { items } = await open(trigger);
    await userEvent.setup().click(at(items, 0));
    expect(renew).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe("Simulate menu when its items change while open (#1096)", () => {
  const TRIAL: Simulation[] = [
    sim("End trial", "Billing"),
    ...FULL.slice(2).map(({ label, group }) => sim(label, group)),
  ];

  it("closes to its button, as Escape would, when the items change", async () => {
    const view = render(menuTree(FULL));
    const trigger = screen.getByRole("button", { name: "Simulate" });
    await open(trigger);

    await act(async () => view.rerender(menuTree(TRIAL)));

    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("stays open on its item when only the array is new", async () => {
    const view = render(menuTree(FULL));
    const trigger = screen.getByRole("button", { name: "Simulate" });
    const { items } = await open(trigger);
    expect(document.activeElement).toBe(at(items, 0));

    // The row rebuilds the list on every render: same labels, new objects.
    await act(async () =>
      view.rerender(
        menuTree(FULL.map(({ label, group }) => sim(label, group))),
      ),
    );

    expect(screen.getByRole("menu", { name: "Simulate" })).toBeTruthy();
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: /Renew now/ }),
    );
  });

  it("does not take focus back when the items change while it is closed", async () => {
    const view = render(menuTree(FULL));
    const before = screen.getByRole("button", { name: "Before" });
    before.focus();

    await act(async () => view.rerender(menuTree(TRIAL)));

    expect(document.activeElement).toBe(before);
  });
});

describe("Simulate menu content", () => {
  it("names each item by its label and describes it by the visible line", async () => {
    const { menu, items } = await open(renderMenu());
    expect(
      within(menu).getByRole("menuitem", {
        name: "Renew now",
        description: "Renew now fires an event.",
      }),
    ).toBe(at(items, 0));
    expect(screen.getByRole("menu", { description: /^Offline only\./ })).toBe(
      menu,
    );
  });

  it("groups in menu order and walks the items in painted order, whatever order they arrive in", async () => {
    const { menu, items } = await open(
      renderMenu([
        sim("Expire term", "End of term"),
        sim("End trial", "Billing"),
      ]),
    );
    expect(
      within(menu)
        .getAllByRole("group")
        .map((g) => g.getAttribute("aria-label")),
    ).toEqual(["Billing", "End of term"]);
    expect(at(items, 0)).toBe(
      within(menu).getByRole("menuitem", { name: "End trial" }),
    );
    expect(at(items, 1)).toBe(
      within(menu).getByRole("menuitem", { name: "Expire term" }),
    );
    expect(document.activeElement).toBe(at(items, 0));
    fireEvent.keyDown(at(items, 0), { key: "ArrowDown" });
    expect(document.activeElement).toBe(at(items, 1));
  });
});
