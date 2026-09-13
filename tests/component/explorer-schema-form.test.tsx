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
 * The renderer is driven from schemas rather than from the real catalog on
 * purpose. `tests/unit/explorer-catalog.test.ts` is what holds the catalog to
 * its shape; these cases are about what the form does with a shape, and a
 * fixture is the only way to reach the boundaries (`maxItems`, a forbidden
 * field, an unresolvable `$ref`) without waiting for PayPal to publish one.
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { SchemaForm } from "@/components/dashboard/explorer/schema-form";
import type { ExplorerViolation } from "@/app/actions/explorer";
import type { CatalogSchema, CatalogSchemas } from "@/lib/explorer/types";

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

describe("scalar controls", () => {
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
    ).toEqual(["Not sent", "CAPTURE", "AUTHORIZE"]);

    fireEvent.change(select, { target: { value: "AUTHORIZE" } });
    expect(lastChange(onChange)).toEqual({ intent: "AUTHORIZE" });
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
    ).toEqual(["Not sent", "true", "false"]);

    fireEvent.change(select, { target: { value: "false" } });
    expect(lastChange(onChange)).toEqual({ vault: false });

    onChange.mockClear();
    fireEvent.change(select, { target: { value: "" } });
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
});
