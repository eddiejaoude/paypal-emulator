"use client";

/**
 * The API Explorer's request body, drawn from the PayPal schema that describes
 * it.
 *
 * The shape of the problem: a `POST /v2/checkout/orders` draft has 300
 * optional fields to choose from before a single one is added, seven levels
 * deep in places, and Swagger UI's answer is an accordion nobody reaches the
 * bottom of. This component's answer is the one Square's explorer uses: the
 * required fields are already on screen, the fields you added are under them,
 * and everything else is one search box away.
 *
 * What is NOT here, deliberately:
 *   - `dangerouslySetInnerHTML`, anywhere. PayPal's prose is HTML and it is
 *     rendered as text. See `plainText`.
 *   - read-only fields. They are response-only, and PayPal answers 400 for a
 *     request that carries one.
 *   - a variant picker for `oneOf`/`anyOf`. Measured as unreachable in the
 *     eleven catalog documents; see the note in `SchemaField`.
 *
 * Every decision about WHICH fields exist lives in lib/explorer/form.ts, which
 * has no DOM in it. This file decides only how a field is painted.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ExplorerViolation } from "@/app/actions/explorer";
import { Button } from "@/components/ui/button";
import { FIELD_CLASS, Input } from "@/components/ui/input";
import { SectionLabel } from "@/components/ui/section-label";
import { Select } from "@/components/ui/select";
import { cn } from "@/lib/cn";
import {
  fieldKind,
  isRecord,
  optionalFieldOptions,
  plainText,
  refName,
  resolveSchema,
  seedRequired,
  setAtPointer,
  type FieldKind,
  type FieldOption,
} from "@/lib/explorer/form";
import type { CatalogSchema, CatalogSchemas } from "@/lib/explorer/types";

/**
 * Above this many members an enum grows a typeahead above its select.
 * `product_category` has 446 members and Orders v2's country code has 1413:
 * a native select of those is a scroll, not a choice. Twelve is where a list
 * stops being scannable in one look.
 */
const ENUM_FILTER_THRESHOLD = 12;

/** Rows the "Add field" listbox shows at once, as in the command palette. */
const MAX_OPTIONS_SHOWN = 12;

/** What `focusAfterAdd` will hand focus to once the new field has rendered. */
const FOCUSABLE = "input, select, textarea, button, a[href]";

/**
 * The three `format` values in the catalog that really are JSON Schema
 * formats. Every other one PayPal publishes is the name of a PayPal type
 * (`ppaas_common_currency_code_v2`, `merchant_common_email_address_v2`), and
 * labelling those "format" tells a developer nothing: they are the type, and
 * they are searchable in PayPal's own reference under that name.
 */
const JSON_SCHEMA_FORMATS: Record<string, true> = {
  "date-time": true,
  int32: true,
  uri: true,
};

// ─── Text ────────────────────────────────────────────────────────────────────

/**
 * `purchase_units` as `purchase unit`, so a button can say what it adds
 * instead of "Add item". `ss` endings are left alone, or `address` would add
 * an "addres".
 */
function singularOf(name: string): string {
  const words = name.replace(/_/g, " ");
  if (words.endsWith("ies")) return `${words.slice(0, -3)}y`;
  if (words.endsWith("s") && !words.endsWith("ss")) return words.slice(0, -1);
  return words;
}

/**
 * The DOM id of the control that edits `pointer`. A JSON pointer is not an id,
 * so its separators fold to hyphens; `idPrefix` is what keeps two forms on one
 * page apart.
 */
function fieldId(prefix: string, pointer: string): string {
  return `${prefix}${pointer.replace(/[^A-Za-z0-9_-]+/g, "-")}`;
}

// ─── Violations ──────────────────────────────────────────────────────────────

interface MatchedViolations {
  byPointer: Map<string, ExplorerViolation[]>;
  unclaimed: ExplorerViolation[];
}

/**
 * A violation's `field` as a pointer to a field this form is actually drawing.
 *
 * PayPal addresses an array member by its identity rather than its position:
 * `/purchase_units/@reference_id=='default'/amount` is what sandbox writes and
 * what the emulator reproduces (`memberKey`, lib/emulator/openapi/schema.ts).
 * The form addresses it by row, so the selector is resolved against the draft
 * itself: find the member whose `reference_id` is `default`, and use its row
 * number. A wildcard match would have been three lines shorter and would paint
 * the same error onto all three purchase units.
 *
 * The schema is walked alongside the draft because a pointer resolving is not
 * the same as a field existing: `/gateway_only` resolves against any object,
 * and pinning an error to a field that is not on screen loses it as surely as
 * dropping it. A segment counts as drawn when the schema declares it, it is
 * not read-only, and it is either required (the form draws required fields
 * empty) or already on the draft.
 *
 * Null means nothing on screen owns this pointer, which is the caller's cue to
 * show it at the top of the form rather than drop it.
 */
function normalizePointer(
  field: string,
  root: unknown,
  rootSchema: CatalogSchema,
  schemas: CatalogSchemas,
): string | null {
  if (field === "/" || !field.startsWith("/")) return null;

  const out: string[] = [];
  let current: unknown = root;
  let schema = resolveSchema(rootSchema, schemas);

  for (const segment of field.slice(1).split("/")) {
    const selector = /^@([A-Za-z0-9_]+)==(.*)$/.exec(segment);
    const key = selector?.[1];
    const rawWanted = selector?.[2];
    const items = schema.items;

    if (key !== undefined && rawWanted !== undefined) {
      if (!Array.isArray(current) || items === undefined) return null;
      const wanted = rawWanted.replace(/^'(.*)'$/, "$1");
      let row = current.findIndex(
        (member) => isRecord(member) && String(member[key] ?? "") === wanted,
      );
      // `@reference_id=='default'` is also how PayPal names the purchase unit
      // that carries no reference_id at all, and there is only ever one of
      // those in an order.
      if (row < 0 && wanted === "default" && current.length > 0) row = 0;
      if (row < 0) return null;
      out.push(String(row));
      current = current[row];
      schema = resolveSchema(items, schemas);
      continue;
    }

    if (fieldKind(schema) === "array") {
      if (!Array.isArray(current) || items === undefined) return null;
      if (!/^\d+$/.test(segment)) return null;
      const position = Number(segment);
      if (position >= current.length) return null;
      out.push(segment);
      current = current[position];
      schema = resolveSchema(items, schemas);
      continue;
    }

    const property = schema.properties?.[segment];
    if (property === undefined) return null;
    const child = resolveSchema(property, schemas);
    if (child.readOnly === true) return null;

    const held = isRecord(current) ? current[segment] : undefined;
    const isRequired = (schema.required ?? []).includes(segment);
    // Not on the draft and not required means the form is not drawing it: a
    // MISSING_REQUIRED_PARAMETER lands on a field that IS drawn, empty.
    if (held === undefined && !isRequired) return null;

    out.push(segment);
    current = held;
    schema = child;
  }

  return `/${out.join("/")}`;
}

function matchViolations(
  violations: ExplorerViolation[],
  root: unknown,
  rootSchema: CatalogSchema,
  schemas: CatalogSchemas,
): MatchedViolations {
  const byPointer = new Map<string, ExplorerViolation[]>();
  const unclaimed: ExplorerViolation[] = [];

  for (const violation of violations) {
    // Query and path violations belong to the parameter fields the page draws.
    // Reporting them here as well would say the same thing twice, in the wrong
    // place.
    if (violation.location !== "body") continue;

    const pointer = normalizePointer(
      violation.field,
      root,
      rootSchema,
      schemas,
    );
    if (pointer === null) {
      unclaimed.push(violation);
      continue;
    }
    const already = byPointer.get(pointer);
    if (already) already.push(violation);
    else byPointer.set(pointer, [violation]);
  }

  return { byPointer, unclaimed };
}

// ─── The shared runtime ──────────────────────────────────────────────────────

interface FormRuntime {
  schemas: CatalogSchemas;
  idPrefix: string;
  setPointer: (pointer: string, next: unknown) => void;
  violationsAt: (pointer: string) => ExplorerViolation[];
  focusAfterAdd: (pointer: string) => void;
}

/**
 * The renderer is recursive and nine levels deep on Orders v2, so the five
 * things every level needs travel in context rather than through nine layers
 * of props. Mutation is by pointer (`setAtPointer`), which means no level has
 * to know how to rebuild the level above it.
 */
const Runtime = createContext<FormRuntime | null>(null);

function useRuntime(): FormRuntime {
  const runtime = useContext(Runtime);
  if (!runtime) throw new Error("A schema field rendered outside SchemaForm.");
  return runtime;
}

// ─── Chrome ──────────────────────────────────────────────────────────────────

function DeprecatedChip() {
  return (
    <span className="rounded border border-amber-800/70 bg-amber-950/40 px-1.5 py-0.5 text-[10px] font-medium text-amber-400">
      Deprecated
    </span>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden
      className={cn(
        "shrink-0 transition-transform motion-reduce:transition-none",
        open && "rotate-90",
      )}
    >
      <path
        d="M6 3l5 5-5 5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * A field the form will not draw. Never nothing: a field that vanishes reads
 * as a field PayPal does not have, and the developer goes looking for it in
 * the reference instead of on the JSON tab where it can still be set.
 */
function Unsupported({ name, reason }: { name: string; reason: string }) {
  return (
    <p className="rounded border border-amber-900/60 bg-amber-950/20 px-3 py-2 text-xs text-amber-300">
      Studio cannot draw <span className="font-mono">{name}</span> as a form
      control: {reason}. Edit it on the JSON tab instead.
    </p>
  );
}

/** The type, format and limits a field carries, as one line of hint text. */
function hintText(schema: CatalogSchema, kind: FieldKind | null): string {
  const parts: string[] = [];

  if (schema.enum) parts.push(`one of ${schema.enum.length}`);
  else if (kind === "json") parts.push("any JSON");
  else parts.push(kind ?? "value");

  if (schema.format !== undefined) {
    parts.push(
      JSON_SCHEMA_FORMATS[schema.format] === true
        ? `format ${schema.format}`
        : `PayPal type ${schema.format}`,
    );
  }

  const { minLength, maxLength, minimum, maximum, minItems, maxItems } = schema;
  if (minLength !== undefined && maxLength !== undefined) {
    parts.push(`${minLength} to ${maxLength} characters`);
  } else if (maxLength !== undefined) {
    parts.push(`up to ${maxLength} characters`);
  } else if (minLength !== undefined) {
    parts.push(`at least ${minLength} characters`);
  }
  if (minimum !== undefined && maximum !== undefined) {
    parts.push(`${minimum} to ${maximum}`);
  } else if (maximum !== undefined) {
    parts.push(`at most ${maximum}`);
  } else if (minimum !== undefined) {
    parts.push(`at least ${minimum}`);
  }
  if (minItems !== undefined && maxItems !== undefined) {
    parts.push(`${minItems} to ${maxItems} entries`);
  } else if (maxItems !== undefined) {
    parts.push(`up to ${maxItems} entries`);
  } else if (minItems !== undefined) {
    parts.push(`at least ${minItems} entries`);
  }
  if (schema.pattern !== undefined) parts.push(`pattern ${schema.pattern}`);

  return parts.join(" · ");
}

/**
 * The label, hint, description and error a field wears, and the ids that tie
 * them to its control. Every kind of field uses this one, so a select and a
 * number input cannot drift into describing themselves differently.
 */
interface FieldChromeProps {
  id: string;
  name: string;
  required: boolean;
  deprecated: boolean;
  description?: string | undefined;
  hint: string;
  violations: ExplorerViolation[];
  /**
   * A problem the field itself found, as opposed to one the contract check
   * sent back: today that is unparseable JSON in an "any JSON" field. Tied to
   * the control the same way a violation is, so a screen reader hears it
   * without hunting for it.
   */
  problem?: string | undefined;
  /** Rendered beside the label: the per-field Remove, when there is one. */
  action?: React.ReactNode;
  children: (describedBy: string | undefined) => React.ReactNode;
}

function FieldChrome({
  id,
  name,
  required,
  deprecated,
  description,
  hint,
  violations,
  problem,
  action,
  children,
}: FieldChromeProps) {
  const helpId = `${id}-help`;
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const problemId = `${id}-problem`;
  const describedBy = [
    description === undefined ? null : helpId,
    hint === "" ? null : hintId,
    problem === undefined ? null : problemId,
    violations.length === 0 ? null : errorId,
  ]
    .filter((part): part is string => part !== null)
    .join(" ");

  return (
    <div className="min-w-0">
      <div className="flex items-start justify-between gap-2">
        <label htmlFor={id} className="block text-xs font-medium text-zinc-400">
          <span className="break-all font-mono text-zinc-300">{name}</span>
          {/* Real whitespace, not margin: `ml-1.5` puts a gap on the screen
              and none in the accessible name, where the two spans would run
              together as "intentRequired". */}
          {required && (
            <>
              {" "}
              <span className="font-normal text-zinc-400">Required</span>
            </>
          )}
          {deprecated && (
            <>
              {" "}
              <DeprecatedChip />
            </>
          )}
        </label>
        {action}
      </div>

      {description !== undefined && (
        <p id={helpId} className="mt-1 text-xs text-zinc-400">
          {plainText(description)}
        </p>
      )}

      {children(describedBy === "" ? undefined : describedBy)}

      {hint !== "" && (
        <p
          id={hintId}
          className="mt-1 break-words font-mono text-[11px] text-zinc-400"
        >
          {hint}
        </p>
      )}

      {problem !== undefined && (
        <p id={problemId} role="alert" className="mt-1 text-xs text-red-400">
          {problem}
        </p>
      )}

      {violations.length > 0 && (
        <p id={errorId} role="alert" className="mt-1 text-xs text-red-400">
          {violations.map((violation) => violation.description).join(" ")}
        </p>
      )}
    </div>
  );
}

// ─── Fields ──────────────────────────────────────────────────────────────────

interface NodeProps {
  schema: CatalogSchema;
  value: unknown;
  /** This node's JSON pointer into the draft. The root's is the empty string. */
  pointer: string;
  required: boolean;
  /**
   * The field name, or absent when the parent already drew this node's header:
   * the form root, an array row, and the body of a variant all render bare so
   * the same object is not announced twice.
   */
  name?: string;
  /**
   * What to call this node in copy when it has no name of its own, so a row's
   * search says "Add field to purchase unit 2" rather than naming the body.
   */
  owner?: string;
  /**
   * Whether this node may take itself off the form. False for an array row's
   * member: the row header already carries Remove, and a second control with
   * the same accessible name doing the same thing is one a screen-reader user
   * cannot tell apart from the first.
   */
  removable?: boolean;
}

function SchemaField(props: NodeProps) {
  const { schemas } = useRuntime();
  const resolved = useMemo(
    () => resolveSchema(props.schema, schemas),
    [props.schema, schemas],
  );

  if (resolved.$ref !== undefined) {
    return (
      <Unsupported
        name={props.name ?? "this field"}
        reason={`the catalog has no definition for ${refName(resolved.$ref)}`}
      />
    );
  }

  // No variant picker for `oneOf`/`anyOf`, and that is measured rather than
  // forgotten: across the eleven catalog documents `oneOf` appears zero times
  // and every one of the 15 `anyOf`s sits inside a `not`, which is PayPal's
  // "these fields may not appear here" idiom and is already folded into
  // forbidden names by `resolveSchema`. A picker nothing can reach is a
  // picker that will be wrong the day it first runs; a real union lands in
  // the unsupported state below, which is live code.

  const kind = fieldKind(resolved);
  if (kind === "object") {
    return <ObjectField {...props} resolved={resolved} />;
  }
  if (kind === "array") {
    return <ArrayField {...props} resolved={resolved} />;
  }
  if (kind !== null) {
    return <ScalarField {...props} resolved={resolved} kind={kind} />;
  }

  return (
    <Unsupported
      name={props.name ?? "this field"}
      reason={
        resolved.oneOf || resolved.anyOf
          ? "PayPal documents it as a choice between shapes"
          : "PayPal documents no type for it"
      }
    />
  );
}

type ResolvedNodeProps = NodeProps & { resolved: CatalogSchema };

/** The Remove that takes an optional field back off the form. */
function RemoveField({ pointer, name }: { pointer: string; name: string }) {
  const { setPointer } = useRuntime();
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={`Remove ${name}`}
      onClick={() => setPointer(pointer, undefined)}
    >
      Remove
    </Button>
  );
}

function ScalarField({
  resolved,
  kind,
  value,
  pointer,
  name,
  required,
  removable,
}: ResolvedNodeProps & { kind: FieldKind }) {
  const { idPrefix, setPointer, violationsAt } = useRuntime();
  const [filter, setFilter] = useState("");

  // An "any JSON" field is edited as text, so the text is the state and the
  // model is whatever parses out of it. `seen` records the serialisation this
  // field last wrote: a value arriving from anywhere else (a loaded example,
  // the JSON tab) replaces the text, while the field's own write does not
  // reformat what is being typed. Empty for every other kind, so no other
  // field pays for the extra render.
  const serialized =
    kind === "json" && value !== undefined ? (JSON.stringify(value) ?? "") : "";
  const [text, setText] = useState(serialized);
  const [seen, setSeen] = useState(serialized);
  if (serialized !== seen) {
    setSeen(serialized);
    setText(serialized);
  }

  const jsonError = useMemo(() => {
    if (kind !== "json" || text.trim() === "") return false;
    try {
      JSON.parse(text);
      return false;
    } catch {
      return true;
    }
  }, [kind, text]);

  const id = fieldId(idPrefix, pointer);
  const label = name ?? "value";
  const violations = violationsAt(pointer);
  const invalid = violations.length > 0;

  const members = useMemo(
    () =>
      (resolved.enum ?? []).map((member) => ({ member, text: String(member) })),
    [resolved.enum],
  );

  const needle = filter.trim().toLowerCase();
  const current = value === undefined ? "" : String(value);
  const shown =
    needle === ""
      ? members
      : // The selected member always stays in the list: a filter that hid it
        // would silently move the select onto whatever sorted first.
        members.filter(
          (entry) =>
            entry.text.toLowerCase().includes(needle) || entry.text === current,
        );

  const control = (describedBy: string | undefined) => {
    const shared = {
      id,
      "aria-describedby": describedBy,
      "aria-invalid": invalid ? true : undefined,
      className: cn(invalid && "border-red-700"),
    };

    if (kind === "json") {
      return (
        <textarea
          id={id}
          rows={3}
          spellCheck={false}
          aria-describedby={describedBy}
          aria-invalid={invalid || jsonError ? true : undefined}
          className={cn(
            FIELD_CLASS,
            "resize-y",
            (invalid || jsonError) && "border-red-700",
          )}
          value={text}
          onChange={(event) => {
            const raw = event.target.value;
            setText(raw);
            if (raw.trim() === "") {
              // Same rule as every other field: emptying it keeps the key and
              // Remove is what takes the field off the form.
              setSeen(JSON.stringify(""));
              setPointer(pointer, "");
              return;
            }
            try {
              const parsed: unknown = JSON.parse(raw);
              setSeen(JSON.stringify(parsed) ?? "");
              setPointer(pointer, parsed);
            } catch {
              // Half-typed JSON stays in the field and out of the request:
              // writing it as a string would send `{"op":` as an op value.
            }
          }}
        />
      );
    }

    if (members.length > 0) {
      return (
        <Select
          {...shared}
          value={current}
          onChange={(event) => {
            const chosen = event.target.value;
            const entry = members.find((member) => member.text === chosen);
            setPointer(
              pointer,
              chosen === "" ? undefined : (entry?.member ?? chosen),
            );
          }}
        >
          {/* A value the enum does not list still gets an option of its own:
              a draft carried over from another operation would otherwise show
              "Not sent" over a field that is about to send something. */}
          <option value="">Not sent</option>
          {current !== "" &&
            !members.some((entry) => entry.text === current) && (
              <option value={current}>{current}</option>
            )}
          {shown.map((entry) => (
            <option key={entry.text} value={entry.text}>
              {entry.text}
            </option>
          ))}
        </Select>
      );
    }

    if (kind === "boolean") {
      // Three states, so never a checkbox: a checkbox has no way to say "not
      // sent", and PayPal reads an absent flag differently from a false one.
      return (
        <Select
          {...shared}
          value={value === true ? "true" : value === false ? "false" : ""}
          onChange={(event) => {
            const chosen = event.target.value;
            setPointer(pointer, chosen === "" ? undefined : chosen === "true");
          }}
        >
          <option value="">Not sent</option>
          <option value="true">true</option>
          <option value="false">false</option>
        </Select>
      );
    }

    if (kind === "integer" || kind === "number") {
      return (
        <Input
          {...shared}
          type="number"
          inputMode={kind === "integer" ? "numeric" : "decimal"}
          step={kind === "integer" ? 1 : "any"}
          min={resolved.minimum}
          max={resolved.maximum}
          value={
            typeof value === "number" || typeof value === "string"
              ? String(value)
              : ""
          }
          onChange={(event) => {
            const raw = event.target.value;
            // An emptied field keeps an empty string rather than dropping the
            // key: dropping it would take an optional field off the form from
            // under the cursor still typing in it. Remove is how a field goes.
            if (raw === "") {
              setPointer(pointer, "");
              return;
            }
            const parsed = Number(raw);
            // A number input hands over "" for anything it cannot parse, so a
            // NaN here means a browser let something else through. Keeping the
            // old value beats writing NaN, which JSON.stringify sends as null.
            if (Number.isNaN(parsed)) return;
            setPointer(pointer, parsed);
          }}
        />
      );
    }

    return (
      <Input
        {...shared}
        type="text"
        value={
          typeof value === "string"
            ? value
            : value === undefined
              ? ""
              : String(value)
        }
        onChange={(event) => setPointer(pointer, event.target.value)}
      />
    );
  };

  return (
    <FieldChrome
      id={id}
      name={label}
      required={required}
      deprecated={resolved.deprecated === true}
      description={resolved.description}
      hint={hintText(resolved, kind)}
      violations={violations}
      problem={
        jsonError
          ? "This is not valid JSON, so the field is not in the request yet. Fix the syntax and it updates as you type."
          : undefined
      }
      action={
        required || removable === false ? undefined : (
          <RemoveField pointer={pointer} name={label} />
        )
      }
    >
      {(describedBy) => (
        <>
          {members.length > ENUM_FILTER_THRESHOLD && (
            <>
              <label htmlFor={`${id}-filter`} className="sr-only">
                Filter the values offered for {label}
              </label>
              <Input
                id={`${id}-filter`}
                type="search"
                value={filter}
                placeholder="Filter values"
                aria-describedby={`${id}-filter-count`}
                onChange={(event) => setFilter(event.target.value)}
                // Enter in a text input submits the form around it, and the
                // submit on this page sends the request to PayPal.
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.preventDefault();
                }}
              />
              <p
                id={`${id}-filter-count`}
                aria-live="polite"
                className="mt-1 text-[11px] text-zinc-400"
              >
                {shown.length} of {members.length} values shown
              </p>
            </>
          )}
          {control(describedBy)}
        </>
      )}
    </FieldChrome>
  );
}

function ObjectField({
  resolved,
  value,
  pointer,
  name,
  owner,
  required,
  removable,
}: ResolvedNodeProps) {
  const { idPrefix, violationsAt } = useRuntime();
  const [open, setOpen] = useState(true);

  const id = fieldId(idPrefix, pointer);
  const bodyId = `${id}-body`;
  const helpId = `${id}-help`;
  const violations = violationsAt(pointer);

  const properties = resolved.properties ?? {};

  if (Object.keys(properties).length === 0) {
    return (
      <Unsupported
        name={name ?? owner ?? "the request body"}
        reason="PayPal documents it as an object without naming its fields"
      />
    );
  }

  const body = (
    <ObjectFields
      resolved={resolved}
      value={value}
      pointer={pointer}
      owner={name ?? owner ?? "the request body"}
    />
  );

  // No name means the parent drew the header: the form root, an array row, or
  // a variant body. Adding a second one here would announce the same object
  // twice and indent it for no reason.
  if (name === undefined) return body;

  return (
    <fieldset className="min-w-0 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3">
      <legend className="flex items-center gap-2 px-1">
        <button
          type="button"
          id={id}
          aria-expanded={open}
          aria-controls={bodyId}
          aria-describedby={
            resolved.description === undefined ? undefined : helpId
          }
          onClick={() => setOpen((wasOpen) => !wasOpen)}
          className="flex cursor-pointer items-center gap-1.5 rounded px-1 py-1 text-xs font-medium text-zinc-300 transition-colors hover:text-zinc-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500 motion-reduce:transition-none"
        >
          <Chevron open={open} />
          {/* The spaces are for the accessible name, not the layout: a
              whitespace-only text node between flex items is discarded by the
              layout and kept by the name computation, which is what stops
              "amount" and "Required" being announced as one word. */}
          <span className="break-all font-mono">{name}</span>{" "}
          {resolved.title !== undefined && (
            <span className="font-normal text-zinc-400">{resolved.title}</span>
          )}{" "}
          {required && (
            <span className="font-normal text-zinc-400">Required</span>
          )}
        </button>
        {resolved.deprecated === true && <DeprecatedChip />}
        {!required && removable !== false && (
          <RemoveField pointer={pointer} name={name} />
        )}
      </legend>

      {resolved.description !== undefined && (
        <p id={helpId} className="text-xs text-zinc-400">
          {plainText(resolved.description)}
        </p>
      )}

      {violations.length > 0 && (
        <p role="alert" className="mt-1 text-xs text-red-400">
          {violations.map((violation) => violation.description).join(" ")}
        </p>
      )}

      {/* Always in the DOM, hidden when collapsed: `aria-controls` above must
          point at an element that exists, open or shut. */}
      <div
        hidden={!open}
        id={bodyId}
        className="mt-3 border-l border-zinc-800 pl-3"
      >
        {body}
      </div>
    </fieldset>
  );
}

/**
 * The fields of one object: required first, then the optional ones already on
 * the draft, then the search that adds another.
 */
function ObjectFields({
  resolved,
  value,
  pointer,
  owner,
}: {
  resolved: CatalogSchema;
  value: unknown;
  pointer: string;
  owner: string;
}) {
  const { schemas } = useRuntime();
  const fields = isRecord(value) ? value : undefined;
  const properties = resolved.properties ?? {};
  const requiredNames = resolved.required ?? [];

  const first: { name: string; schema: CatalogSchema; required: boolean }[] =
    [];
  const then: { name: string; schema: CatalogSchema; required: boolean }[] = [];

  // Fields a loaded example put on the draft that the form will not draw a
  // control for: read-only ones, and keys the document does not declare at
  // all. They are named rather than dropped, because the form would otherwise
  // be hiding part of the body it is about to send.
  const shown: { name: string; reason: string }[] = [];

  for (const [name, property] of Object.entries(properties)) {
    const child = resolveSchema(property, schemas);
    const isRequired = requiredNames.includes(name);
    const present = fields?.[name] !== undefined;

    // Response-only. Never offered, because offering it is offering a 400.
    if (child.readOnly === true) {
      if (present) {
        shown.push({ name, reason: "PayPal documents it as response-only" });
      }
      continue;
    }

    const row = { name, schema: property, required: isRequired };
    // A deprecated field is never in the required-first block: the block is
    // what a developer fills in top to bottom, and the first thing there
    // should not be a field PayPal is retiring.
    if (isRequired && child.deprecated !== true) first.push(row);
    else if (isRequired || present) then.push(row);
  }

  for (const name of Object.keys(fields ?? {})) {
    if (properties[name] === undefined) {
      shown.push({
        name,
        reason: "this operation's schema does not declare it",
      });
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {[...first, ...then].map((row) => (
        <SchemaField
          key={row.name}
          schema={row.schema}
          value={fields?.[row.name]}
          pointer={`${pointer}/${row.name}`}
          name={row.name}
          required={row.required}
        />
      ))}

      {shown.map((entry) => (
        <Unsupported key={entry.name} name={entry.name} reason={entry.reason} />
      ))}

      <AddField
        resolved={resolved}
        value={value}
        pointer={pointer}
        owner={owner}
      />
    </div>
  );
}

function ArrayField({
  resolved,
  value,
  pointer,
  name,
  required,
}: ResolvedNodeProps) {
  const { schemas, idPrefix, setPointer, focusAfterAdd, violationsAt } =
    useRuntime();

  const id = fieldId(idPrefix, pointer);
  const label = name ?? "value";
  const items = resolved.items;
  const rows = Array.isArray(value) ? value : [];
  const violations = violationsAt(pointer);

  const itemIsObject = useMemo(
    () =>
      items === undefined
        ? false
        : fieldKind(resolveSchema(items, schemas)) === "object",
    [items, schemas],
  );

  if (items === undefined) {
    return (
      <Unsupported
        name={label}
        reason="PayPal documents it as a list without naming what goes in it"
      />
    );
  }

  const singular = singularOf(label);
  const min = resolved.minItems ?? 0;
  const max = resolved.maxItems;
  const atMax = max !== undefined && rows.length >= max;
  const atMin = rows.length <= min;

  return (
    <fieldset
      aria-describedby={
        resolved.description === undefined ? undefined : `${id}-help`
      }
      className="min-w-0 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3"
    >
      <legend className="flex items-center gap-2 px-1">
        <span className="break-all font-mono text-xs font-medium text-zinc-300">
          {label}
        </span>{" "}
        {required && <span className="text-xs text-zinc-400">Required</span>}{" "}
        {resolved.deprecated === true && <DeprecatedChip />}
      </legend>

      {resolved.description !== undefined && (
        <p id={`${id}-help`} className="text-xs text-zinc-400">
          {plainText(resolved.description)}
        </p>
      )}
      <p className="mt-1 font-mono text-[11px] text-zinc-400">
        {hintText(resolved, "array")}
      </p>

      {violations.length > 0 && (
        <p role="alert" className="mt-1 text-xs text-red-400">
          {violations.map((violation) => violation.description).join(" ")}
        </p>
      )}

      {rows.length === 0 ? (
        <p className="mt-3 text-xs text-zinc-400">
          {min > 0
            ? `No ${singular} yet. PayPal needs at least ${min}, so add one.`
            : `No ${singular} yet. Add one to fill it in.`}
        </p>
      ) : (
        <ul className="mt-3 flex flex-col gap-3">
          {rows.map((row, index) => {
            const rowPointer = `${pointer}/${index}`;
            const rowLabel = `${singular} ${index + 1}`;
            return (
              // Keyed by position because a row has no identity of its own:
              // removing row 1 of 3 renumbers the two below it, and the value
              // they draw comes from the draft, not from their own state.
              <li
                key={rowPointer}
                id={fieldId(idPrefix, rowPointer)}
                className="min-w-0 border-l border-zinc-800 pl-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <SectionLabel as="p" className="text-[10px] font-medium">
                    {rowLabel}
                  </SectionLabel>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={atMin}
                    aria-label={`Remove ${rowLabel}`}
                    onClick={() => setPointer(rowPointer, undefined)}
                  >
                    Remove
                  </Button>
                </div>
                <div className="mt-2">
                  <SchemaField
                    schema={items}
                    value={row}
                    pointer={rowPointer}
                    owner={rowLabel}
                    required={false}
                    removable={false}
                    // An object row already has this shell for a header, so it
                    // renders bare inside it; a scalar row has nothing else to
                    // label its input.
                    {...(itemIsObject ? {} : { name: rowLabel })}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          variant="default"
          size="sm"
          disabled={atMax}
          onClick={() => {
            const next = `${pointer}/${rows.length}`;
            setPointer(next, seedRequired(items, schemas));
            focusAfterAdd(next);
          }}
        >
          Add {singular}
        </Button>
        {atMax && (
          <p className="text-xs text-zinc-400">
            PayPal takes at most {max} here. Remove one to add another.
          </p>
        )}
        {rows.length > 0 && atMin && min > 0 && (
          <p className="text-xs text-zinc-400">
            PayPal needs at least {min} here, so this one cannot be removed.
          </p>
        )}
      </div>
    </fieldset>
  );
}

// ─── Add field ───────────────────────────────────────────────────────────────

/**
 * The searchable "Add field", which is the whole difference between this and
 * an accordion.
 *
 * The combobox is the one already in components/layout/command-palette.tsx:
 * `role="combobox"` on the input, `aria-activedescendant` naming the
 * highlighted `role="option"`, arrow keys moving a highlight the input never
 * leaves. Copied rather than reinvented, because two comboboxes that behave
 * differently is worse than either of them.
 */
function AddField({
  resolved,
  value,
  pointer,
  owner,
}: {
  resolved: CatalogSchema;
  value: unknown;
  pointer: string;
  owner: string;
}) {
  const { schemas, idPrefix, setPointer, focusAfterAdd } = useRuntime();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);

  const baseId = `${fieldId(idPrefix, pointer)}-add`;
  const listId = `${baseId}-list`;

  // Walked only while the list is open. Closed, this is a 300-node walk per
  // keystroke anywhere else in the form, for a list nobody is looking at.
  const options = useMemo(() => {
    if (!open) return [];
    return optionalFieldOptions(resolved, schemas, value).map((option) => ({
      option,
      // Folded the way the command palette folds its haystack, so "purchase
      // unit" finds `purchase_units` and "amount value" finds
      // `purchase_units.0.amount.value`.
      search: `${option.label} ${option.typeLabel}`
        .toLowerCase()
        .replace(/[_.]/g, " "),
    }));
  }, [open, resolved, schemas, value]);

  const results = useMemo(() => {
    const needle = query.trim().toLowerCase().replace(/[_.]/g, " ");
    const matches =
      needle === ""
        ? options
        : options.filter((entry) => entry.search.includes(needle));
    return matches.slice(0, MAX_OPTIONS_SHOWN);
  }, [options, query]);

  // Reset the highlight when the query changes. Adjusting state during render
  // rather than in an effect saves the extra pass, as the palette does.
  const [prevQuery, setPrevQuery] = useState(query);
  if (query !== prevQuery) {
    setPrevQuery(query);
    setActive(0);
  }

  const activeIndex = Math.min(active, Math.max(results.length - 1, 0));

  const add = useCallback(
    (option: FieldOption) => {
      const target = `${pointer}${option.path}`;
      const branch = schemaAtPointer(resolved, schemas, option.path);
      setPointer(target, branch === null ? "" : seedRequired(branch, schemas));
      focusAfterAdd(target);
      setQuery("");
    },
    [pointer, resolved, schemas, setPointer, focusAfterAdd],
  );

  return (
    <div
      className="relative min-w-0"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <label
        htmlFor={baseId}
        className="block text-xs font-medium text-zinc-400"
      >
        Add field to {owner}
      </label>
      <Input
        id={baseId}
        type="text"
        value={query}
        placeholder="Search optional fields"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={
          open && results.length > 0
            ? `${baseId}-option-${activeIndex}`
            : undefined
        }
        onFocus={() => setOpen(true)}
        onChange={(event) => {
          setQuery(event.target.value);
          setOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setOpen(true);
            setActive((index) => Math.min(index + 1, results.length - 1));
            return;
          }
          if (event.key === "ArrowUp") {
            event.preventDefault();
            setActive((index) => Math.max(index - 1, 0));
            return;
          }
          if (event.key === "Enter") {
            // Always swallowed: inside a <form>, an unhandled Enter in a text
            // input submits it, and the submit here is "send this request to
            // PayPal".
            event.preventDefault();
            const picked = results[activeIndex];
            if (picked) add(picked.option);
            return;
          }
          if (event.key === "Escape") {
            // Escape clears a query first and closes the list second, so it
            // never reaches a dialog behind the form while there is still
            // something here to undo.
            event.stopPropagation();
            if (query !== "") setQuery("");
            else setOpen(false);
          }
        }}
      />

      {/* The panel holds the listbox and its status line. The status is OUT of
          the listbox: a listbox owns options, and a stray text row inside one
          is what axe reports as aria-required-children. */}
      <div
        hidden={!open}
        className="absolute inset-x-0 z-10 mt-1 overflow-hidden rounded-lg border border-zinc-700 bg-zinc-900 shadow-2xl"
      >
        <ul
          id={listId}
          role="listbox"
          aria-label={`Optional fields for ${owner}`}
          className="max-h-72 overflow-y-auto py-1"
        >
          {results.map((entry, index) => (
            // role="presentation" on the <li> for the reason the palette
            // gives: a listbox owns its options, and an intervening listitem
            // breaks that ownership.
            <li key={entry.option.path} role="presentation">
              <div
                id={`${baseId}-option-${index}`}
                role="option"
                aria-selected={index === activeIndex}
                // The click has to land before the input's blur closes the list.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => add(entry.option)}
                onMouseEnter={() => setActive(index)}
                className={cn(
                  "cursor-pointer px-3 py-2",
                  index === activeIndex
                    ? "bg-zinc-800"
                    : "hover:bg-zinc-800/50",
                )}
              >
                <p className="flex items-baseline justify-between gap-2">
                  <span className="break-all font-mono text-xs text-zinc-200">
                    {entry.option.label}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-zinc-400">
                    {entry.option.typeLabel}
                  </span>
                </p>
                {entry.option.description !== undefined && (
                  <span className="mt-0.5 line-clamp-2 block text-[11px] text-zinc-400">
                    {plainText(entry.option.description)}
                  </span>
                )}
              </div>
            </li>
          ))}
        </ul>

        {/* One status line, read by everyone: the count a sighted developer
            scans is the same sentence the live region announces. */}
        <p
          aria-live="polite"
          className="border-t border-zinc-800 px-3 py-1.5 text-[11px] text-zinc-400"
        >
          {!open
            ? ""
            : options.length === 0
              ? "Every field this operation documents here is already on the form."
              : results.length === 0
                ? `No optional field matches "${query}".`
                : options.length > results.length
                  ? `${results.length} of ${options.length} fields shown. Type to narrow the list.`
                  : `${results.length} fields shown.`}
        </p>
      </div>
    </div>
  );
}

/**
 * The schema at a pointer, so a picked option can be seeded with the shape it
 * declares. Array segments step into `items`: a pointer only ever names a row
 * that already exists.
 */
function schemaAtPointer(
  root: CatalogSchema,
  schemas: CatalogSchemas,
  pointer: string,
): CatalogSchema | null {
  let current = resolveSchema(root, schemas);

  for (const segment of pointer.split("/")) {
    if (segment === "") continue;
    if (fieldKind(current) === "array") {
      const items = current.items;
      if (items === undefined) return null;
      current = resolveSchema(items, schemas);
      continue;
    }
    const next = current.properties?.[segment];
    if (next === undefined) return null;
    current = resolveSchema(next, schemas);
  }

  return current;
}

// ─── The form ────────────────────────────────────────────────────────────────

export interface SchemaFormProps {
  schema: CatalogSchema;
  schemas: CatalogSchemas;
  value: unknown;
  onChange: (next: unknown) => void;
  violations: ExplorerViolation[];
  idPrefix: string;
}

export function SchemaForm({
  schema,
  schemas,
  value,
  onChange,
  violations,
  idPrefix,
}: SchemaFormProps): React.ReactElement {
  // A ref, not state: which field to focus next is not something this renders,
  // and clearing it from an effect would be the cascading setState the React
  // lint rule refuses (react-hooks/set-state-in-effect).
  const pendingFocus = useRef<string | null>(null);
  const matched = useMemo(
    () => matchViolations(violations, value, schema, schemas),
    [violations, value, schema, schemas],
  );

  const setPointer = useCallback(
    (pointer: string, next: unknown) => {
      onChange(setAtPointer(value, pointer, next));
    },
    [onChange, value],
  );

  const violationsAt = useCallback(
    (pointer: string) => matched.byPointer.get(pointer) ?? [],
    [matched],
  );

  const runtime = useMemo<FormRuntime>(
    () => ({
      schemas,
      idPrefix,
      setPointer,
      violationsAt,
      focusAfterAdd: (pointer: string) => {
        pendingFocus.current = pointer;
      },
    }),
    [schemas, idPrefix, setPointer, violationsAt],
  );

  // No dependency array: the request is placed in the same handler that adds
  // the field, so the render it must run after is the very next one.
  useEffect(() => {
    const pointer = pendingFocus.current;
    if (pointer === null) return;
    pendingFocus.current = null;
    // The field that was just added is rendered by a DESCENDANT of this
    // component (the top-level search can add `payment_source.card.name`), so
    // no ref reaches it and the id is the only handle. An array row is a <li>,
    // which is not focusable: its first control is what the developer wants.
    const target = document.getElementById(fieldId(idPrefix, pointer));
    if (!target) return;
    if (target.matches(FOCUSABLE)) target.focus();
    else target.querySelector<HTMLElement>(FOCUSABLE)?.focus();
  });

  return (
    <Runtime.Provider value={runtime}>
      <div className="flex min-w-0 flex-col gap-4">
        {matched.unclaimed.length > 0 && (
          <div
            role="alert"
            className="rounded-lg border border-red-900 bg-red-950/40 p-3"
          >
            <p className="text-xs font-medium text-red-300">
              These problems do not match a field on this form. Fix them on the
              JSON tab, then send again.
            </p>
            <ul className="mt-2 flex flex-col gap-1">
              {matched.unclaimed.map((violation, position) => (
                <li
                  key={`${position}-${violation.field}`}
                  className="break-words text-xs text-red-400"
                >
                  <span className="font-mono">{violation.field}</span>{" "}
                  {violation.description}
                </li>
              ))}
            </ul>
          </div>
        )}

        <SchemaField schema={schema} value={value} pointer="" required />
      </div>
    </Runtime.Provider>
  );
}
