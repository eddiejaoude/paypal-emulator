/**
 * JSON → TypeScript declarations for observed webhook payloads.
 *
 * Powers the payload drawer's "Copy TS type" button: a developer inspects a
 * real delivery, copies a ready-to-paste set of interfaces for it, and types
 * their handler against what PayPal actually sent instead of hand-rolling
 * types from staring at JSON.
 *
 * Deliberately dependency-free and client-safe — it runs in the browser.
 *
 * Inference rules:
 *   • identical object shapes are deduped into one named interface (PayPal
 *     repeats `{ currency_code, value }` money objects everywhere)
 *   • array element shapes are merged — a field present on only some
 *     elements becomes optional
 *   • optionality across DIFFERENT deliveries can't be inferred from a
 *     single sample; the generated header says so
 */

type TsType =
  | {
      kind: "primitive";
      name: "string" | "number" | "boolean" | "null" | "unknown";
    }
  | {
      kind: "object";
      fields: Map<string, { type: TsType; optional: boolean }>;
    }
  | { kind: "array"; element: TsType }
  | { kind: "union"; members: TsType[] };

const UNKNOWN: TsType = { kind: "primitive", name: "unknown" };

// ─── Inference ───────────────────────────────────────────────────────────────

function infer(value: unknown): TsType {
  if (value === null) return { kind: "primitive", name: "null" };
  if (typeof value === "string") return { kind: "primitive", name: "string" };
  if (typeof value === "number") return { kind: "primitive", name: "number" };
  if (typeof value === "boolean") return { kind: "primitive", name: "boolean" };
  if (Array.isArray(value)) {
    if (value.length === 0) return { kind: "array", element: UNKNOWN };
    return {
      kind: "array",
      element: value.map(infer).reduce((a, b) => merge(a, b)),
    };
  }
  if (typeof value === "object") {
    const fields = new Map<string, { type: TsType; optional: boolean }>();
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      fields.set(k, { type: infer(v), optional: false });
    }
    return { kind: "object", fields };
  }
  return UNKNOWN;
}

/** Stable structural signature — the dedupe key for interfaces and unions. */
function canonical(t: TsType): string {
  switch (t.kind) {
    case "primitive":
      return t.name;
    case "array":
      return `A<${canonical(t.element)}>`;
    case "object": {
      const parts = [...t.fields.entries()]
        .map(([k, f]) => `${k}${f.optional ? "?" : ""}:${canonical(f.type)}`)
        .sort();
      return `O{${parts.join(",")}}`;
    }
    case "union":
      return `U(${t.members.map(canonical).sort().join("|")})`;
  }
}

function merge(a: TsType, b: TsType): TsType {
  // unknown only arises from empty arrays — any concrete type wins over it
  if (a.kind === "primitive" && a.name === "unknown") return b;
  if (b.kind === "primitive" && b.name === "unknown") return a;
  if (canonical(a) === canonical(b)) return a;

  if (a.kind === "object" && b.kind === "object") {
    const fields = new Map<string, { type: TsType; optional: boolean }>();
    for (const [k, fa] of a.fields) {
      const fb = b.fields.get(k);
      fields.set(
        k,
        fb
          ? {
              type: merge(fa.type, fb.type),
              optional: fa.optional || fb.optional,
            }
          : { type: fa.type, optional: true },
      );
    }
    for (const [k, fb] of b.fields) {
      if (!a.fields.has(k)) fields.set(k, { type: fb.type, optional: true });
    }
    return { kind: "object", fields };
  }

  if (a.kind === "array" && b.kind === "array") {
    return { kind: "array", element: merge(a.element, b.element) };
  }

  // Anything else becomes a deduped, flattened union
  const members: TsType[] = [];
  const seen = new Set<string>();
  for (const m of [
    ...(a.kind === "union" ? a.members : [a]),
    ...(b.kind === "union" ? b.members : [b]),
  ]) {
    const sig = canonical(m);
    if (!seen.has(sig)) {
      seen.add(sig);
      members.push(m);
    }
  }
  const [only] = members;
  return members.length === 1 && only ? only : { kind: "union", members };
}

// ─── Naming ──────────────────────────────────────────────────────────────────

const VALID_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function pascalCase(input: string): string {
  const joined = input
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => {
      // ALL-CAPS words (PayPal event segments) lowercase their tail;
      // mixed-case words (camelCase keys) keep theirs.
      const tail = /^[A-Z0-9]+$/.test(w)
        ? w.slice(1).toLowerCase()
        : w.slice(1);
      // `filter(Boolean)` above leaves only non-empty words, and charAt is
      // typed for any index, so the head needs no assertion.
      return w.charAt(0).toUpperCase() + tail;
    })
    .join("");
  if (!joined) return "Nested";
  return /^[0-9]/.test(joined) ? `N${joined}` : joined;
}

/** "links" → "Link", "purchase_units" → "PurchaseUnit" — but never "ss". */
function singularize(key: string): string {
  return key.length > 3 && key.endsWith("s") && !key.endsWith("ss")
    ? key.slice(0, -1)
    : key;
}

/** "PAYMENT.CAPTURE.COMPLETED" → "PaymentCaptureCompletedEvent". */
export function eventInterfaceName(eventType: string): string {
  const base = pascalCase(eventType);
  if (base === "Nested" || base === "Unknown") return "WebhookEvent";
  return base.endsWith("Event") ? base : `${base}Event`;
}

function renderKey(key: string): string {
  return VALID_IDENTIFIER.test(key) ? key : JSON.stringify(key);
}

// ─── Rendering ───────────────────────────────────────────────────────────────

interface InterfaceEntry {
  name: string;
  body: string[];
}

class Renderer {
  private entries: InterfaceEntry[] = [];
  private nameBySignature = new Map<string, string>();
  private usedNames = new Set<string>();

  private claimName(candidate: string): string {
    if (!this.usedNames.has(candidate)) {
      this.usedNames.add(candidate);
      return candidate;
    }
    for (let i = 2; ; i++) {
      const next = `${candidate}${i}`;
      if (!this.usedNames.has(next)) {
        this.usedNames.add(next);
        return next;
      }
    }
  }

  /** Render a type expression, hoisting object shapes into named interfaces. */
  expr(t: TsType, keyHint: string): string {
    switch (t.kind) {
      case "primitive":
        return t.name;
      case "array": {
        const el = this.expr(t.element, singularize(keyHint));
        return t.element.kind === "union" ? `(${el})[]` : `${el}[]`;
      }
      case "union":
        return t.members.map((m) => this.expr(m, keyHint)).join(" | ");
      case "object":
        return this.interfaceFor(t, keyHint);
    }
  }

  interfaceFor(
    t: Extract<TsType, { kind: "object" }>,
    keyHint: string,
  ): string {
    const sig = canonical(t);
    const existing = this.nameBySignature.get(sig);
    if (existing) return existing;

    const name = this.claimName(pascalCase(keyHint));
    this.nameBySignature.set(sig, name);

    // Register the entry BEFORE rendering fields so parents appear above the
    // nested interfaces they reference.
    const entry: InterfaceEntry = { name, body: [] };
    this.entries.push(entry);
    for (const [key, field] of t.fields) {
      entry.body.push(
        `  ${renderKey(key)}${field.optional ? "?" : ""}: ${this.expr(field.type, key)};`,
      );
    }
    return name;
  }

  declarations(): string {
    return this.entries
      .map((e) => `export interface ${e.name} {\n${e.body.join("\n")}\n}`)
      .join("\n\n");
  }
}

/**
 * Generate TypeScript declarations for a JSON value. The root becomes
 * `rootName`; nested object shapes become their own named, deduped
 * interfaces.
 */
export function jsonToTypescript(rootName: string, value: unknown): string {
  const t = infer(value);
  const renderer = new Renderer();

  let declarations: string;
  if (t.kind === "object") {
    renderer.interfaceFor(t, rootName);
    declarations = renderer.declarations();
  } else {
    const expr = renderer.expr(t, rootName);
    const nested = renderer.declarations();
    declarations = `export type ${pascalCase(rootName)} = ${expr};${
      nested ? `\n\n${nested}` : ""
    }`;
  }

  return `${declarations}\n`;
}

/**
 * Full "Copy TS type" output for an observed webhook delivery: a provenance
 * header plus the generated interfaces.
 */
export function eventPayloadTypes(eventType: string, payload: unknown): string {
  const rootName = eventInterfaceName(eventType);
  return (
    `// Generated by PayPal Emulator from an observed ${eventType || "webhook"} delivery.\n` +
    `// Shapes reflect this one payload: optionality across deliveries cannot be\n` +
    `// inferred from a single sample, so treat rarely-present fields as optional.\n` +
    jsonToTypescript(rootName, payload)
  );
}

/** "PAYMENT.CAPTURE.COMPLETED", "WH-1" → "PAYMENT.CAPTURE.COMPLETED-WH-1.json" */
export function fixtureFileName(eventType: string, id: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "-");
  return `${clean(eventType || "event")}-${clean(id)}.json`;
}
