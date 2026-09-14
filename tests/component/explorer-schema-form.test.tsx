/**
 * The API Explorer's generated request form.
 *
 * This component is the page's whole claim: that a developer can author a
 * PayPal request from the published document instead of from memory. Its
 * failures are quiet ones — a control that writes a string where the schema
 * says integer, a field offered that PayPal refuses, a violation pinned to
 * nothing — so what is asserted here is what a CONSUMER of the form sees: the
 * control that appears, and the value that comes back out of `onChange`.
 *
 * The renderer is driven from fixtures for the boundaries a real document
 * does not happen to contain (`maxItems`, a forbidden field, an unresolvable
 * `$ref`), and from the REAL `POST /v2/checkout/orders` for the shape only a
 * published document has: 126 referenced schemas, `allOf` composition and
 * four levels of nesting. `tests/unit/explorer-catalog.test.ts` is what holds
 * that document to its shape; this is what the form does with it.
 */
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { SchemaForm } from "@/components/dashboard/explorer/schema-form";
import type { ExplorerViolation } from "@/lib/explorer/types";
import type { CatalogSchema, CatalogSchemas } from "@/lib/explorer/types";
import { catalogOperationDetail } from "@/lib/explorer/catalog";
import { seedRequired } from "@/lib/explorer/form";

function form(
  schema: CatalogSchema,
  value: unknown,
  options: { schemas?: CatalogSchemas; violations?: ExplorerViolation[] } = {},
) {
  const onChange = vi.fn();
  const view = render(
    <SchemaForm
      schema={schema}
      schemas={options.schemas ?? {}}
      value={value}
      onChange={onChange}
      violations={options.violations ?? []}
      idPrefix="t"
    />,
  );
  return { onChange, view };
}

/** The single argument the last `onChange` was called with. */
function lastChange(onChange: ReturnType<typeof vi.fn>): unknown {
  const call = onChange.mock.calls.at(-1);
  if (!call) throw new Error("onChange was never called");
  return call[0];
}

/**
 * A form that holds its own draft, the way the page does. The controlled
 * `form` above is enough for asserting what comes out of `onChange`; this is
 * for the behaviour that only exists ACROSS an edit: the focus that moves
 * once the added field has rendered, and the state a row keeps when the row
 * above it is removed.
 */
function statefulForm(
  schema: CatalogSchema,
  initial: unknown,
  schemas: CatalogSchemas = {},
) {
  function Host() {
    const [value, setValue] = useState<unknown>(initial);
    return (
      <SchemaForm
        schema={schema}
        schemas={schemas}
        value={value}
        onChange={setValue}
        violations={[]}
        idPrefix="t"
      />
    );
  }
  return render(<Host />);
}

/** Pick the option a developer would read, whatever value it carries. */
function pick(select: HTMLElement, name: string) {
  const option = within(select).getByRole("option", {
    name,
  }) as HTMLOptionElement;
  fireEvent.change(select, { target: { value: option.value } });
}

/** The option a select is sitting on, as a developer reads it. */
function selectedText(select: HTMLElement): string | undefined {
  return (select as HTMLSelectElement).selectedOptions[0]?.textContent ?? "";
}

describe("scalar controls", () => {
  // "Not sent" and an empty value are two different requests, and the page's
  // rule is that the form and the request cannot disagree: `seedRequired`
  // writes `""` into a required enum, so a control reading "Not sent" over a
  // request carrying `"intent": ""` is the form lying about what it will send.
  it("draws an enum as a select of the document's own values", () => {
    const { onChange } = form(
      {
        type: "object",
        required: ["intent"],
        properties: {
          intent: { type: "string", enum: ["CAPTURE", "AUTHORIZE"] },
        },
      },
      { intent: "" },
    );

    const select = screen.getByLabelText("intent Required");
    expect(
      within(select)
        .getAllByRole("option")
        .map((one) => one.textContent),
    ).toEqual(["Not sent", "No value chosen", "CAPTURE", "AUTHORIZE"]);
    expect(selectedText(select)).toBe("No value chosen");

    fireEvent.change(select, { target: { value: "AUTHORIZE" } });
    expect(lastChange(onChange)).toEqual({ intent: "AUTHORIZE" });
  });

  it("tells an empty value apart from a field that is not sent", () => {
    const schema: CatalogSchema = {
      type: "object",
      required: ["intent"],
      properties: {
        intent: { type: "string", enum: ["CAPTURE", "AUTHORIZE"] },
      },
    };
    const { onChange, view } = form(schema, { intent: "" });

    // "Not sent" really drops the key, and only a dropped key reads as one.
    pick(screen.getByLabelText("intent Required"), "Not sent");
    expect(lastChange(onChange)).toEqual({});

    view.rerender(
      <SchemaForm
        schema={schema}
        schemas={{}}
        value={{}}
        onChange={onChange}
        violations={[]}
        idPrefix="t"
      />,
    );
    const absent = screen.getByLabelText("intent Required");
    expect(selectedText(absent)).toBe("Not sent");
    // No empty option to sit on either: there is no empty value to show.
    expect(
      within(absent)
        .getAllByRole("option")
        .map((one) => one.textContent),
    ).toEqual(["Not sent", "CAPTURE", "AUTHORIZE"]);
  });

  // A checkbox has two states and the wire has three: true, false, and "the
  // field was not sent". Conflating the last two sends `false` at an API that
  // reads an absent flag differently.
  it("draws a boolean as three states, one of which is not sent", () => {
    const schema: CatalogSchema = {
      type: "object",
      required: ["vault"],
      properties: { vault: { type: "boolean" } },
    };
    const { onChange } = form(schema, { vault: "" });

    const select = screen.getByLabelText("vault Required");
    expect(
      within(select)
        .getAllByRole("option")
        .map((one) => one.textContent),
    ).toEqual(["Not sent", "No value chosen", "true", "false"]);
    // The seeded empty value is a key the request carries, so it may not
    // share a state with the field that is absent.
    expect(selectedText(select)).toBe("No value chosen");

    fireEvent.change(select, { target: { value: "false" } });
    expect(lastChange(onChange)).toEqual({ vault: false });

    onChange.mockClear();
    pick(select, "Not sent");
    expect(lastChange(onChange)).toEqual({});
  });

  it("keeps a number a number, and its bounds on the control", () => {
    const schema: CatalogSchema = {
      type: "object",
      required: ["page_size"],
      properties: { page_size: { type: "integer", minimum: 1, maximum: 20 } },
    };
    const { onChange, view } = form(schema, { page_size: "" });

    const input = screen.getByLabelText("page_size Required");
    expect(input).toHaveProperty("type", "number");
    expect(input.getAttribute("min")).toBe("1");
    expect(input.getAttribute("max")).toBe("20");

    fireEvent.change(input, { target: { value: "5" } });
    expect(lastChange(onChange)).toEqual({ page_size: 5 });

    // Emptying keeps the key: dropping it would take the field off the form
    // from under a cursor still in it, and Remove is how a field goes.
    view.rerender(
      <SchemaForm
        schema={schema}
        schemas={{}}
        value={{ page_size: 5 }}
        onChange={onChange}
        violations={[]}
        idPrefix="t"
      />,
    );
    onChange.mockClear();
    fireEvent.change(screen.getByLabelText("page_size Required"), {
      target: { value: "" },
    });
    expect(lastChange(onChange)).toEqual({ page_size: "" });
  });
  it("shows PayPal's prose as help text, never as markup", () => {
    form(
      {
        type: "object",
        required: ["value"],
        properties: {
          value: {
            type: "string",
            description: "Might be:<ul><li>An <code>integer</code></li></ul>",
          },
        },
      },
      { value: "" },
    );
    const help = screen.getByText(/Might be/);
    expect(help.textContent).toBe("Might be: An integer.");
    expect(help.innerHTML).not.toContain("<li>");
  });
});

describe("objects and arrays", () => {
  it("draws a nested object as a fieldset named after the field", () => {
    form(
      {
        type: "object",
        required: ["amount"],
        properties: {
          amount: {
            type: "object",
            title: "amount_with_breakdown",
            required: ["value"],
            properties: { value: { type: "string" } },
          },
        },
      },
      { amount: { value: "" } },
    );

    const group = screen.getByRole("group", {
      name: /amount amount_with_breakdown Required/,
    });
    expect(within(group).getByLabelText("value Required")).toBeDefined();
  });

  it("adds and removes array rows, and says when it may not", () => {
    const schema: CatalogSchema = {
      type: "object",
      required: ["units"],
      properties: {
        units: {
          type: "array",
          minItems: 1,
          maxItems: 2,
          items: { type: "string" },
        },
      },
    };
    const { onChange, view } = form(schema, { units: ["a"] });

    // At minItems the only row cannot be removed, and the reason is on screen.
    expect(
      screen.getByRole("button", { name: "Remove unit 1" }),
    ).toHaveProperty("disabled", true);
    expect(screen.getByText(/at least 1 here/)).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Add unit" }));
    expect(lastChange(onChange)).toEqual({ units: ["a", ""] });

    view.rerender(
      <SchemaForm
        schema={schema}
        schemas={{}}
        value={{ units: ["a", "b"] }}
        onChange={onChange}
        violations={[]}
        idPrefix="t"
      />,
    );

    // At maxItems the Add is refused, again with the reason.
    expect(screen.getByRole("button", { name: "Add unit" })).toHaveProperty(
      "disabled",
      true,
    );
    onChange.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Remove unit 1" }));
    expect(lastChange(onChange)).toEqual({ units: ["b"] });
  });
});

/**
 * Array rows hold state of their own: an `ObjectField`'s open/shut, a
 * `ScalarField`'s enum filter, an `AddField`'s half-typed query. None of it
 * is in the draft, so none of it survives a key that is only a position.
 */
describe("array rows through a removal", () => {
  const many = Array.from({ length: 30 }, (_, i) => `C${i}`);
  const schema: CatalogSchema = {
    type: "object",
    required: ["units"],
    properties: {
      units: {
        type: "array",
        items: {
          type: "object",
          required: ["amount"],
          properties: {
            amount: {
              type: "object",
              required: ["code"],
              properties: { code: { type: "string", enum: many } },
            },
          },
        },
      },
    },
  };

  function row(name: string) {
    return within(screen.getByRole("group", { name }));
  }

  it("keeps each surviving row's own state and value", () => {
    statefulForm(schema, {
      units: [
        { amount: { code: "C1" } },
        { amount: { code: "C2" } },
        { amount: { code: "C3" } },
      ],
    });

    // Two rows given state a screen cannot recover from the draft: unit 2's
    // nested object collapsed, unit 3's enum filter half typed.
    fireEvent.click(row("unit 2").getByRole("button", { name: /^amount/ }));
    fireEvent.change(
      row("unit 3").getByLabelText(/Filter the values offered for code/),
      { target: { value: "C3" } },
    );

    fireEvent.click(
      row("unit 1").getByRole("button", { name: "Remove unit 1" }),
    );

    // What was unit 2 is unit 1 now, and it brought its own state with it.
    const first = row("unit 1");
    expect(selectedText(first.getByLabelText("code Required"))).toBe("C2");
    expect(
      first
        .getByRole("button", { name: /^amount/ })
        .getAttribute("aria-expanded"),
    ).toBe("false");

    const second = row("unit 2");
    expect(selectedText(second.getByLabelText("code Required"))).toBe("C3");
    expect(
      second
        .getByRole("button", { name: /^amount/ })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      second.getByLabelText(/Filter the values offered for code/),
    ).toHaveProperty("value", "C3");

    expect(screen.queryByRole("group", { name: "unit 3" })).toBeNull();
  });

  it("gives each row a group of its own, and its control the id", () => {
    // Two rows of one array offer the same accessible names ("Remove amount",
    // "value"), so the row's group name is the only thing that says which
    // unit a control belongs to. And a scalar row's <li> may not take the id
    // its input needs: `label htmlFor` resolves to the first element with it.
    form(
      {
        type: "object",
        required: ["tags"],
        properties: { tags: { type: "array", items: { type: "string" } } },
      },
      { tags: ["one", "two"] },
    );

    expect(
      screen
        .getAllByRole("group", { name: /^tag \d/ })
        .map((group) => group.getAttribute("id")),
    ).toEqual(["t-tags-0-row", "t-tags-1-row"]);
    // One element with the id, and it is the one the label points at.
    expect(document.querySelectorAll("#t-tags-0")).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: "tag 1" })).toHaveProperty(
      "value",
      "one",
    );
  });
});

describe("fields the form refuses to offer", () => {
  it("never offers a read-only field, which only a response carries", () => {
    form(
      {
        type: "object",
        properties: {
          id: { type: "string", readOnly: true },
          note: { type: "string" },
        },
      },
      { id: "x", note: "y" },
    );
    expect(screen.queryByLabelText("id")).toBeNull();
    expect(screen.getByLabelText("note")).toBeDefined();
  });

  it("says which field it cannot draw instead of drawing nothing", () => {
    form(
      {
        type: "object",
        required: ["mystery"],
        properties: { mystery: { $ref: "#/components/schemas/absent" } },
      },
      {},
    );
    expect(screen.getByText(/mystery/)).toBeDefined();
    expect(screen.getByText(/absent/)).toBeDefined();
  });

  // Two documents type a JSON-Patch `value` as all seven JSON names, which is
  // the field a patch actually carries. Refusing to draw it would leave every
  // PATCH authorable except for the change it makes.
  it("draws a field typed as any JSON as raw JSON, and refuses invalid text", () => {
    const { onChange } = form(
      {
        type: "object",
        required: ["value"],
        properties: {
          value: {
            type: [
              "number",
              "integer",
              "string",
              "boolean",
              "null",
              "array",
              "object",
            ],
          },
        },
      },
      {},
    );

    const editor = screen.getByLabelText("value Required");
    fireEvent.change(editor, { target: { value: '{"a":1}' } });
    expect(lastChange(onChange)).toEqual({ value: { a: 1 } });

    onChange.mockClear();
    fireEvent.change(editor, { target: { value: "{oops" } });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toMatch(/JSON/);
  });
});

describe("violations", () => {
  it("pins a refusal to the field it names", () => {
    form(
      {
        type: "object",
        required: ["intent"],
        properties: { intent: { type: "string" } },
      },
      { intent: "" },
      {
        violations: [
          {
            field: "/intent",
            location: "body",
            issue: "MISSING_REQUIRED_PARAMETER",
            description: "A required field is missing.",
          },
        ],
      },
    );

    const control = screen.getByLabelText("intent Required");
    expect(control.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain(
      "A required field is missing.",
    );
  });

  // A refusal that matched no rendered field would otherwise vanish, which is
  // worse than showing it in the wrong place: the developer would be told the
  // request failed and shown nothing to fix.
  it("surfaces a refusal it cannot pin, rather than dropping it", () => {
    form(
      { type: "object", properties: { note: { type: "string" } } },
      {},
      {
        violations: [
          {
            field: "/somewhere/else",
            location: "body",
            issue: "INVALID_PARAMETER_VALUE",
            description: "Nothing on this form owns this.",
          },
        ],
      },
    );
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("/somewhere/else");
    expect(alert.textContent).toContain("do not match a field on this form");
  });
});

describe("Add field", () => {
  it("offers only what is not already there, and adds it seeded", () => {
    const { onChange } = form(
      {
        type: "object",
        required: ["intent"],
        properties: {
          intent: { type: "string" },
          note: { type: "string", description: "A note." },
          shipping: {
            type: "object",
            required: ["name"],
            properties: { name: { type: "string" } },
          },
        },
      },
      { intent: "" },
    );

    const search = screen.getByLabelText("Add field to the request body");
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: "shipping" } });

    fireEvent.click(screen.getByRole("option", { name: /shipping/ }));
    // Seeded with the shape the document declares, so the developer lands on
    // the fields rather than on an empty object.
    expect(lastChange(onChange)).toEqual({
      intent: "",
      shipping: { name: "" },
    });
  });

  it("says so when a query matches nothing, and when nothing is left", () => {
    const { view } = form(
      {
        type: "object",
        properties: {
          note: { type: "string" },
          reference_id: { type: "string" },
        },
      },
      { note: "" },
    );

    const search = screen.getByLabelText("Add field to the request body");
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: "zzzz" } });
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText(/No optional field matches/)).toBeDefined();

    // Everything already on the form is a different sentence from a query
    // that matched nothing, because the developer's next move differs.
    view.rerender(
      <SchemaForm
        schema={{
          type: "object",
          properties: {
            note: { type: "string" },
            reference_id: { type: "string" },
          },
        }}
        schemas={{}}
        value={{ note: "", reference_id: "" }}
        onChange={vi.fn()}
        violations={[]}
        idPrefix="t"
      />,
    );
    fireEvent.focus(screen.getByLabelText("Add field to the request body"));
    expect(screen.getByText(/already on the form/)).toBeDefined();
  });

  it("moves a highlight with the arrows and adds with Enter", () => {
    const { onChange } = form(
      {
        type: "object",
        properties: {
          alpha: { type: "string" },
          beta: { type: "string" },
        },
      },
      {},
    );

    const search = screen.getByLabelText("Add field to the request body");
    fireEvent.focus(search);
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(lastChange(onChange)).toEqual({ beta: "" });

    // Escape clears the query before it closes the list, so it never reaches
    // a dialog behind the form while there is still something to undo.
    fireEvent.change(search, { target: { value: "alpha" } });
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveProperty("value", "");
  });

  it("leaves Cmd or Ctrl with Enter to Send rather than adding a field", () => {
    const { onChange } = form(
      { type: "object", properties: { alpha: { type: "string" } } },
      {},
    );

    const search = screen.getByLabelText("Add field to the request body");
    fireEvent.focus(search);
    // Not swallowed either: the send shortcut belongs to the form around it,
    // and adding a field AND sending the draft as it was before the add is
    // neither of the two things the developer asked for.
    expect(fireEvent.keyDown(search, { key: "Enter", metaKey: true })).toBe(
      true,
    );
    expect(fireEvent.keyDown(search, { key: "Enter", ctrlKey: true })).toBe(
      true,
    );
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.keyDown(search, { key: "Enter" });
    expect(lastChange(onChange)).toEqual({ alpha: "" });
  });

  it("counts one remaining field in the singular", () => {
    form(
      {
        type: "object",
        properties: {
          alpha: { type: "string" },
          beta: { type: "string" },
        },
      },
      { alpha: "" },
    );
    fireEvent.focus(screen.getByLabelText("Add field to the request body"));
    expect(screen.getByText("1 field shown.")).toBeDefined();
  });

  it("names the object a nested search adds to", () => {
    form(
      {
        type: "object",
        required: ["amount"],
        properties: {
          amount: {
            type: "object",
            required: ["value"],
            properties: {
              value: { type: "string" },
              currency_code: { type: "string" },
            },
          },
        },
      },
      { amount: { value: "" } },
    );
    expect(screen.getByLabelText("Add field to amount")).toBeDefined();
  });
});

describe("the rules line under a field", () => {
  it.each([
    [
      { type: "string", minLength: 3, maxLength: 3 } as CatalogSchema,
      "string · 3 to 3 characters",
    ],
    [
      { type: "string", maxLength: 20 } as CatalogSchema,
      "string · up to 20 characters",
    ],
    [
      { type: "integer", minimum: 1, maximum: 20 } as CatalogSchema,
      "integer · 1 to 20",
    ],
    [{ type: "integer", minimum: 1 } as CatalogSchema, "integer · at least 1"],
    [{ type: "string", enum: ["A", "B"] } as CatalogSchema, "one of 2"],
    [
      // PayPal's `format` values are its own type names, not JSON-Schema
      // formats, and the line says which it is looking at.
      {
        type: "string",
        format: "ppaas_common_currency_code_v2",
      } as CatalogSchema,
      "PayPal type ppaas_common_currency_code_v2",
    ],
    [
      { type: "string", format: "date-time" } as CatalogSchema,
      "format date-time",
    ],
  ])("reads %o as %s", (schema, expected) => {
    const { view } = form(
      { type: "object", required: ["f"], properties: { f: schema } },
      { f: "" },
    );
    expect(
      screen.getByText(
        new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      ),
    ).toBeDefined();
    view.unmount();
  });

  it("counts array entries rather than characters", () => {
    form(
      {
        type: "object",
        required: ["units"],
        properties: {
          units: {
            type: "array",
            minItems: 1,
            maxItems: 10,
            items: { type: "string" },
          },
        },
      },
      { units: [""] },
    );
    expect(screen.getByText(/array · 1 to 10 entries/)).toBeDefined();
  });

  it("marks a deprecated field instead of hiding it", () => {
    form(
      {
        type: "object",
        properties: { old: { type: "string", deprecated: true } },
      },
      { old: "" },
    );
    expect(screen.getByText("Deprecated")).toBeDefined();
  });
});

describe("violations that name an array member", () => {
  const schema: CatalogSchema = {
    type: "object",
    required: ["purchase_units"],
    properties: {
      purchase_units: {
        type: "array",
        items: {
          type: "object",
          required: ["amount"],
          properties: {
            reference_id: { type: "string" },
            amount: { type: "string" },
          },
        },
      },
    },
  };

  function refusal(field: string): ExplorerViolation[] {
    return [
      {
        field,
        location: "body",
        issue: "INVALID_PARAMETER_VALUE",
        description: "The value is wrong.",
      },
    ];
  }

  // PayPal addresses an array member by a field of its own rather than by
  // index. Painting the error on every row instead would tell a developer
  // with three purchase units that all three are wrong.
  it("pins an @field=='value' selector to the one row that matches", () => {
    form(
      schema,
      {
        purchase_units: [
          { reference_id: "one", amount: "1.00" },
          { reference_id: "two", amount: "nope" },
        ],
      },
      { violations: refusal("/purchase_units/@reference_id=='two'/amount") },
    );

    const invalid = document.querySelectorAll('[aria-invalid="true"]');
    expect(invalid).toHaveLength(1);
    expect((invalid[0] as HTMLInputElement).value).toBe("nope");
  });

  // `@reference_id=='default'` is also how PayPal names the unit that carries
  // no reference_id at all, and an order has only one of those.
  it("reads 'default' as the only unit when none names itself", () => {
    form(
      schema,
      { purchase_units: [{ amount: "nope" }] },
      {
        violations: refusal("/purchase_units/@reference_id=='default'/amount"),
      },
    );
    expect(document.querySelectorAll('[aria-invalid="true"]')).toHaveLength(1);
  });

  it("pins a plain numeric index too", () => {
    form(
      schema,
      { purchase_units: [{ amount: "a" }, { amount: "b" }] },
      { violations: refusal("/purchase_units/1/amount") },
    );
    const invalid = document.querySelectorAll('[aria-invalid="true"]');
    expect(invalid).toHaveLength(1);
    expect((invalid[0] as HTMLInputElement).value).toBe("b");
  });

  it("surfaces a row selector that matches nothing rather than guessing", () => {
    form(
      schema,
      { purchase_units: [{ reference_id: "one", amount: "1.00" }] },
      { violations: refusal("/purchase_units/@reference_id=='absent'/amount") },
    );
    expect(document.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0);
    expect(screen.getByRole("alert").textContent).toContain("absent");
  });
});

describe("against PayPal's deepest published operation", () => {
  // One render of the real `order_request`: 126 referenced schemas, `allOf`
  // composition, `not`-forbidden fields, an array of objects, four levels of
  // nesting, and every rules line the hint builder can produce. A fixture
  // cannot stand in for this, and the pointer walk and the `$ref` resolution
  // are exactly the parts a spec bump breaks.
  function orders(): { schema: CatalogSchema; schemas: CatalogSchemas } {
    const detail = catalogOperationDetail("POST /v2/checkout/orders");
    if (!detail) throw new Error("the Orders v2 catalog entry is missing");
    const body = detail.operation.requestBody;
    if (body?.kind !== "json") throw new Error("Orders v2 publishes a body");
    return { schema: body.schema, schemas: detail.schemas };
  }

  it("draws the required tree and nothing optional until it is asked for", () => {
    const { schema, schemas } = orders();
    form(schema, seedRequired(schema, schemas), { schemas });

    expect(screen.getByLabelText("intent Required")).toBeDefined();
    expect(screen.getByLabelText("currency_code Required")).toBeDefined();
    expect(screen.getByLabelText("value Required")).toBeDefined();

    // The rules line carries what the document says.
    expect(screen.getByText(/3 to 3 characters/)).toBeDefined();

    // Optional fields sit behind Add field at every depth, not rendered.
    expect(screen.queryByLabelText("payment_source")).toBeNull();
    expect(
      screen.getByLabelText("Add field to the request body"),
    ).toBeDefined();
    expect(screen.getByLabelText("Add field to amount")).toBeDefined();
    expect(screen.getByLabelText("Add field to purchase unit 1")).toBeDefined();
  });

  it("adds an optional object from the top-level search, seeded", () => {
    const { schema, schemas } = orders();
    const { onChange } = form(schema, seedRequired(schema, schemas), {
      schemas,
    });

    const search = screen.getByLabelText("Add field to the request body");
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: "payment_source" } });
    // Scoped: a native `<select>`'s `<option>`s carry the same role, and this
    // form has several.
    const list = screen.getByRole("listbox", {
      name: "Optional fields for the request body",
    });
    fireEvent.click(within(list).getAllByRole("option")[0] as HTMLElement);
    expect(lastChange(onChange)).toHaveProperty("payment_source");
  });

  it("filters a long enum rather than offering hundreds of options", () => {
    const many = Array.from({ length: 30 }, (_, i) => `C${i}`);
    form(
      {
        type: "object",
        required: ["code"],
        properties: { code: { type: "string", enum: many } },
      },
      { code: "" },
    );

    const filter = screen.getByLabelText(/Filter the values offered for code/);
    const select = screen.getByLabelText("code Required");
    // Nothing is truncated: the typeahead is what makes 30 members scannable,
    // not a list that quietly stops.
    expect(
      within(select)
        .getAllByRole("option")
        .map((one) => one.textContent),
    ).toEqual(["Not sent", "No value chosen", ...many]);

    fireEvent.change(filter, { target: { value: "C29" } });
    expect(
      within(select)
        .getAllByRole("option")
        .map((one) => one.textContent),
    ).toEqual(["Not sent", "No value chosen", "C29"]);
  });

  it("keeps a value the enum does not list, rather than showing it as unset", () => {
    form(
      {
        type: "object",
        required: ["intent"],
        properties: { intent: { type: "string", enum: ["CAPTURE"] } },
      },
      { intent: "FROM_ANOTHER_OPERATION" },
    );
    expect(screen.getByLabelText("intent Required")).toHaveProperty(
      "value",
      "FROM_ANOTHER_OPERATION",
    );
  });

  it("collapses a nested object and takes an optional one off the form", () => {
    const { onChange } = form(
      {
        type: "object",
        properties: {
          shipping: {
            type: "object",
            required: ["name"],
            properties: { name: { type: "string" } },
          },
        },
      },
      { shipping: { name: "" } },
    );

    const toggle = screen.getByRole("button", { name: "shipping" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(toggle);
    expect(
      screen
        .getByRole("button", { name: "shipping" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    // Hidden, not unmounted: a collapsed object keeps its values, so opening
    // it again does not hand back an empty form. `hidden` rather than a
    // missing node is what makes that true, so that is what is asserted.
    expect(
      screen.getByLabelText("name Required").closest("[hidden]"),
    ).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Remove shipping" }));
    expect(lastChange(onChange)).toEqual({});
  });

  it("draws an array of objects with a header per row", () => {
    const { onChange } = form(
      {
        type: "object",
        required: ["items"],
        properties: {
          items: {
            type: "array",
            items: {
              type: "object",
              required: ["name"],
              properties: { name: { type: "string" }, sku: { type: "string" } },
            },
          },
        },
      },
      { items: [{ name: "" }] },
    );

    expect(screen.getByText("item 1")).toBeDefined();
    expect(screen.getByLabelText("Add field to item 1")).toBeDefined();
    fireEvent.change(screen.getByLabelText("name Required"), {
      target: { value: "Tea" },
    });
    expect(lastChange(onChange)).toEqual({ items: [{ name: "Tea" }] });
  });
});

describe("the boundaries a draft arrives in", () => {
  it("takes an optional scalar off the form on Remove", () => {
    const { onChange } = form(
      { type: "object", properties: { note: { type: "string" } } },
      { note: "hello" },
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove note" }));
    expect(lastChange(onChange)).toEqual({});
  });

  it("keeps an emptied optional scalar rather than removing it mid-typing", () => {
    const { onChange } = form(
      { type: "object", properties: { note: { type: "string" } } },
      { note: "hello" },
    );
    fireEvent.change(screen.getByLabelText("note"), { target: { value: "" } });
    expect(lastChange(onChange)).toEqual({ note: "" });
  });

  it("says which field holds a null rather than drawing four faces for it", () => {
    // One value, and every kind used to draw it differently: `String(null)`
    // in a text input, blank in a number input, "Not sent" on a boolean.
    form(
      {
        type: "object",
        properties: {
          note: { type: "string" },
          count: { type: "integer" },
          vault: { type: "boolean" },
        },
      },
      { note: null, count: null, vault: null },
    );

    expect(screen.getAllByText(/holds null there/)).toHaveLength(3);
    expect(screen.queryByDisplayValue("null")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("renders a field the document describes with nothing to say", () => {
    form(
      {
        type: "object",
        required: ["bare"],
        properties: { bare: { type: "string" } },
      },
      { bare: "" },
    );
    const input = screen.getByLabelText("bare Required");
    // The rules line is the only description, so nothing else is announced.
    expect(input.getAttribute("aria-describedby")).toContain("hint");
  });

  it("draws an array whose draft is not an array yet", () => {
    const { onChange } = form(
      {
        type: "object",
        required: ["units"],
        properties: { units: { type: "array", items: { type: "string" } } },
      },
      {},
    );
    // An array with no rows yet still says what it takes.
    expect(screen.getByText(/array/)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Add unit" }));
    expect(lastChange(onChange)).toEqual({ units: [""] });
  });

  it("keeps an emptied any-JSON field, rather than dropping it", () => {
    const { onChange } = form(
      {
        type: "object",
        required: ["value"],
        properties: {
          value: {
            type: [
              "number",
              "integer",
              "string",
              "boolean",
              "null",
              "array",
              "object",
            ],
          },
        },
      },
      { value: { a: 1 } },
    );
    fireEvent.change(screen.getByLabelText("value Required"), {
      target: { value: "" },
    });
    expect(lastChange(onChange)).toEqual({ value: "" });
  });

  it("draws a number field whose draft holds something that is not one", () => {
    form(
      {
        type: "object",
        required: ["n"],
        properties: { n: { type: "integer" } },
      },
      { n: { nested: true } },
    );
    expect(screen.getByLabelText("n Required")).toHaveProperty("value", "");
  });

  it("says a filter matched none of an enum's values", () => {
    form(
      {
        type: "object",
        required: ["code"],
        properties: {
          code: {
            type: "string",
            enum: Array.from({ length: 20 }, (_, i) => `C${i}`),
          },
        },
      },
      { code: "" },
    );
    fireEvent.change(
      screen.getByLabelText(/Filter the values offered for code/),
      { target: { value: "zzz" } },
    );
    expect(screen.getByText("0 of 20 values shown")).toBeDefined();
  });

  it("offers a deprecated field only through Add field, never first", () => {
    form(
      {
        type: "object",
        required: ["live"],
        properties: {
          live: { type: "string" },
          old: { type: "string", deprecated: true },
        },
      },
      { live: "" },
    );
    expect(screen.queryByLabelText("old")).toBeNull();

    const search = screen.getByLabelText("Add field to the request body");
    fireEvent.focus(search);
    const list = screen.getByRole("listbox", {
      name: "Optional fields for the request body",
    });
    expect(within(list).getAllByRole("option")).toHaveLength(1);
  });

  it("draws a nested object inside an array row, with its own search", () => {
    form(
      {
        type: "object",
        required: ["units"],
        properties: {
          units: {
            type: "array",
            items: {
              type: "object",
              required: ["amount"],
              properties: {
                amount: {
                  type: "object",
                  required: ["value"],
                  properties: {
                    value: { type: "string" },
                    currency_code: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
      { units: [{ amount: { value: "" } }] },
    );
    expect(screen.getByLabelText("value Required")).toBeDefined();
    expect(screen.getByLabelText("Add field to amount")).toBeDefined();
    expect(screen.getByLabelText("Add field to unit 1")).toBeDefined();
  });

  it("says which member of an array it cannot draw", () => {
    form(
      {
        type: "object",
        required: ["odd"],
        properties: {
          odd: { type: "array", items: { $ref: "#/components/schemas/gone" } },
        },
      },
      { odd: [null] },
    );
    expect(screen.getAllByText(/gone/).length).toBeGreaterThan(0);
  });

  it("pins a refusal that names the body itself", () => {
    form(
      {
        type: "object",
        required: ["a"],
        properties: { a: { type: "string" } },
      },
      "not an object",
      {
        violations: [
          {
            field: "/",
            location: "body",
            issue: "MALFORMED_REQUEST_JSON",
            description: "The body is not the shape the document declares.",
          },
        ],
      },
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "not the shape the document declares",
    );
  });
});

describe("the rules line, every shape a document can state", () => {
  function hintFor(schema: CatalogSchema, value: unknown = "") {
    const { view } = form(
      { type: "object", required: ["f"], properties: { f: schema } },
      { f: value },
    );
    const hint = document.getElementById("t-f-hint")?.textContent ?? "";
    view.unmount();
    return hint;
  }

  it("states a maximum, a minimum, and both, differently", () => {
    expect(hintFor({ type: "string", minLength: 2 })).toContain(
      "at least 2 characters",
    );
    expect(hintFor({ type: "integer", maximum: 20 })).toContain("at most 20");
    expect(hintFor({ type: "integer", minimum: 1, maximum: 20 })).toContain(
      "1 to 20",
    );
  });

  function arrayHint(schema: CatalogSchema): string {
    const { view } = form(
      { type: "object", required: ["f"], properties: { f: schema } },
      { f: [] },
    );
    // An array draws its rules line beside the legend rather than under an
    // input, so it is read from the text rather than from a described-by id.
    const hint = screen.getByText(/^array/).textContent ?? "";
    view.unmount();
    return hint;
  }

  it("counts array entries at each bound", () => {
    expect(
      arrayHint({ type: "array", maxItems: 3, items: { type: "string" } }),
    ).toContain("up to 3 entries");
    expect(
      arrayHint({ type: "array", minItems: 2, items: { type: "string" } }),
    ).toContain("at least 2 entries");
    expect(
      arrayHint({
        type: "array",
        minItems: 1,
        maxItems: 3,
        items: { type: "string" },
      }),
    ).toContain("1 to 3 entries");
  });

  it("quotes the pattern a body is held to", () => {
    expect(hintFor({ type: "string", pattern: "^[A-Z]{3}$" })).toContain(
      "pattern ^[A-Z]{3}$",
    );
  });

  it("names the count when the document offers a choice of values", () => {
    expect(hintFor({ type: "string", enum: ["A", "B", "C"] })).toContain(
      "one of 3",
    );
  });
});

describe("naming a repeated thing", () => {
  it.each([
    ["units", "unit"],
    ["policies", "policy"],
    ["platform_fees", "platform fee"],
    ["purchase_units", "purchase unit"],
  ])("calls one of %s a %s", (plural, singular) => {
    const { view } = form(
      {
        type: "object",
        required: [plural],
        properties: {
          [plural]: { type: "array", items: { type: "string" } },
        },
      },
      { [plural]: [] },
    );
    expect(
      screen.getByRole("button", { name: `Add ${singular}` }),
    ).toBeDefined();
    view.unmount();
  });
});

describe("refusals the form leaves alone", () => {
  const schema: CatalogSchema = {
    type: "object",
    required: ["a"],
    properties: {
      a: { type: "string" },
      readonly: { type: "string", readOnly: true },
    },
  };

  it("ignores a refusal about a query parameter, which is not on this form", () => {
    form(
      schema,
      { a: "" },
      {
        violations: [
          {
            field: "page_size",
            location: "query",
            issue: "INVALID_PARAMETER_SYNTAX",
            description: "Not a number.",
          },
        ],
      },
    );
    expect(document.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("surfaces a refusal about a field it does not draw", () => {
    form(
      schema,
      { a: "" },
      {
        violations: [
          {
            field: "/readonly",
            location: "body",
            issue: "INVALID_PARAMETER_VALUE",
            description: "Response-only.",
          },
          {
            field: "/absent_optional",
            location: "body",
            issue: "INVALID_PARAMETER_VALUE",
            description: "Not on the form.",
          },
        ],
      },
    );
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("/readonly");
    expect(alert.textContent).toContain("/absent_optional");
  });

  it("gathers two refusals about one field onto that field", () => {
    form(
      schema,
      { a: "x" },
      {
        violations: [
          {
            field: "/a",
            location: "body",
            issue: "INVALID_STRING_LENGTH",
            description: "Too long.",
          },
          {
            field: "/a",
            location: "body",
            issue: "INVALID_PARAMETER_VALUE",
            description: "Wrong value.",
          },
        ],
      },
    );
    const shown = screen.getByRole("alert").textContent ?? "";
    expect(shown).toContain("Too long.");
    expect(shown).toContain("Wrong value.");
  });

  it("ignores a pointer that is not a pointer", () => {
    form(
      schema,
      { a: "" },
      {
        violations: [
          {
            field: "a",
            location: "body",
            issue: "INVALID_PARAMETER_VALUE",
            description: "No leading slash.",
          },
        ],
      },
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "No leading slash.",
    );
    expect(document.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0);
  });
});

describe("an object a document describes without properties", () => {
  it("says so rather than drawing an empty box", () => {
    form(
      {
        type: "object",
        required: ["meta"],
        properties: { meta: { type: "object" } },
      },
      { meta: {} },
    );
    expect(screen.getAllByText(/meta/).length).toBeGreaterThan(0);
  });

  // A draft carried over from another operation can hold a key this document
  // does not declare. Dropping it silently would lose what the developer
  // typed; drawing it as a normal field would claim PayPal documents it.
  it("names a field the draft carries that the document never declared", () => {
    form(
      { type: "object", properties: { known: { type: "string" } } },
      { known: "", surprise: "from another draft" },
    );
    expect(screen.getAllByText(/surprise/).length).toBeGreaterThan(0);
    expect(screen.getByText(/schema does not declare it/)).toBeDefined();
  });
});

describe("pointers that cannot be resolved against the draft", () => {
  const schema: CatalogSchema = {
    type: "object",
    required: ["units"],
    properties: {
      units: {
        type: "array",
        items: {
          type: "object",
          required: ["amount"],
          properties: { amount: { type: "string" } },
        },
      },
    },
  };

  function refusal(field: string): ExplorerViolation[] {
    return [
      {
        field,
        location: "body",
        issue: "INVALID_PARAMETER_VALUE",
        description: `About ${field}.`,
      },
    ];
  }

  it("surfaces an index past the end of the draft", () => {
    form(
      schema,
      { units: [{ amount: "1.00" }] },
      {
        violations: refusal("/units/4/amount"),
      },
    );
    expect(document.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0);
    expect(screen.getByRole("alert").textContent).toContain("/units/4/amount");
  });

  it("surfaces a segment that is neither an index nor a selector", () => {
    form(
      schema,
      { units: [{ amount: "1.00" }] },
      {
        violations: refusal("/units/first/amount"),
      },
    );
    expect(screen.getByRole("alert").textContent).toContain("/units/first");
  });
});

describe("more of the draft the form has to survive", () => {
  it("draws a string field whose draft holds a number", () => {
    form(
      {
        type: "object",
        required: ["ref"],
        properties: { ref: { type: "string" } },
      },
      { ref: 42 },
    );
    // Shown as text rather than blanked: the developer typed it somewhere.
    expect(screen.getByLabelText("ref Required")).toHaveProperty("value", "42");
  });

  it("says an object the document declares with no fields has none", () => {
    form(
      {
        type: "object",
        required: ["meta"],
        properties: { meta: { type: "object", properties: {} } },
      },
      { meta: {} },
    );
    expect(screen.getAllByText(/meta/).length).toBeGreaterThan(0);
  });

  it("does not submit the request from the enum filter", () => {
    const submit = vi.fn();
    render(
      <form onSubmit={submit}>
        <SchemaForm
          schema={{
            type: "object",
            required: ["code"],
            properties: {
              code: {
                type: "string",
                enum: Array.from({ length: 20 }, (_, i) => `C${i}`),
              },
            },
          }}
          schemas={{}}
          value={{ code: "" }}
          onChange={vi.fn()}
          violations={[]}
          idPrefix="f"
        />
      </form>,
    );
    fireEvent.keyDown(
      screen.getByLabelText(/Filter the values offered for code/),
      { key: "Enter" },
    );
    expect(submit).not.toHaveBeenCalled();
  });

  it("closes the Add field list when focus leaves it", () => {
    form({ type: "object", properties: { note: { type: "string" } } }, {});
    const search = screen.getByLabelText("Add field to the request body");
    fireEvent.focus(search);
    expect(search.getAttribute("aria-expanded")).toBe("true");
    fireEvent.blur(search, { relatedTarget: document.body });
    expect(search.getAttribute("aria-expanded")).toBe("false");
  });

  it("adds a field inside an array row through that row's own search", () => {
    const { onChange } = form(
      {
        type: "object",
        required: ["units"],
        properties: {
          units: {
            type: "array",
            items: {
              type: "object",
              required: ["amount"],
              properties: {
                amount: { type: "string" },
                reference_id: { type: "string" },
              },
            },
          },
        },
      },
      { units: [{ amount: "" }] },
    );

    const search = screen.getByLabelText("Add field to unit 1");
    fireEvent.focus(search);
    const list = screen.getByRole("listbox", {
      name: "Optional fields for unit 1",
    });
    fireEvent.click(within(list).getAllByRole("option")[0] as HTMLElement);
    expect(lastChange(onChange)).toEqual({
      units: [{ amount: "", reference_id: "" }],
    });
  });
});

describe("the last of the form's own behaviour", () => {
  it("re-reads the JSON field when the value changes underneath it", () => {
    const schema: CatalogSchema = {
      type: "object",
      required: ["value"],
      properties: {
        value: {
          type: [
            "number",
            "integer",
            "string",
            "boolean",
            "null",
            "array",
            "object",
          ],
        },
      },
    };
    const { view, onChange } = form(schema, { value: { a: 1 } });
    expect(screen.getByLabelText("value Required")).toHaveProperty(
      "value",
      '{"a":1}',
    );

    // A "Use example" press replaces the whole body from outside this field,
    // and the editor has to follow it rather than keep its own text.
    view.rerender(
      <SchemaForm
        schema={schema}
        schemas={{}}
        value={{ value: { b: 2 } }}
        onChange={onChange}
        violations={[]}
        idPrefix="t"
      />,
    );
    expect(screen.getByLabelText("value Required")).toHaveProperty(
      "value",
      '{"b":2}',
    );
  });

  it("draws a boolean the draft already holds", () => {
    form(
      {
        type: "object",
        required: ["vault"],
        properties: { vault: { type: "boolean" } },
      },
      { vault: true },
    );
    expect(screen.getByLabelText("vault Required")).toHaveProperty(
      "value",
      "true",
    );
  });

  it("says a list the document never says the contents of cannot be drawn", () => {
    form(
      {
        type: "object",
        required: ["mystery"],
        properties: { mystery: { type: "array" } },
      },
      { mystery: [] },
    );
    expect(screen.getByText(/without naming what goes in it/)).toBeDefined();
  });

  it("walks the Add field list up as well as down, and closes on a second Escape", () => {
    const { onChange } = form(
      {
        type: "object",
        properties: {
          alpha: { type: "string" },
          beta: { type: "string" },
        },
      },
      {},
    );

    const search = screen.getByLabelText("Add field to the request body");
    fireEvent.focus(search);
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "ArrowUp" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(lastChange(onChange)).toEqual({ alpha: "" });

    // First Escape clears, second closes.
    fireEvent.change(search, { target: { value: "beta" } });
    fireEvent.keyDown(search, { key: "Escape" });
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search.getAttribute("aria-expanded")).toBe("false");
  });

  it("offers an optional field the document describes with nothing", () => {
    form({ type: "object", properties: { bare: { type: "string" } } }, {});
    const search = screen.getByLabelText("Add field to the request body");
    fireEvent.focus(search);
    const option = screen.getByRole("option", { name: /bare/ });
    expect(option.textContent).toContain("string");
  });

  it("adds an optional array and lands the developer inside it", () => {
    const schema: CatalogSchema = {
      type: "object",
      properties: {
        units: {
          type: "array",
          minItems: 1,
          items: { type: "string" },
        },
      },
    };
    statefulForm(schema, {});

    const search = screen.getByLabelText("Add field to the request body");
    fireEvent.focus(search);
    fireEvent.click(screen.getByRole("option", { name: /units/ }));

    // The fieldset carries the added pointer's id and cannot take focus
    // itself, so the first control inside it is where the developer lands.
    const row = screen.getByRole("textbox", { name: "unit 1" });
    expect(row).toHaveProperty("value", "");
    expect(document.activeElement).toBe(row);
  });
});
