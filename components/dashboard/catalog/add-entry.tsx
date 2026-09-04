"use client";

/**
 * The two add controls: a key field for a new product or plan, and the currency
 * picker inside a plan's price list. Each owns only its own draft input — the
 * catalog itself is the editor's state.
 */

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { INPUT } from "@/components/dashboard/catalog/field-class";

const CURRENCIES = ["USD", "EUR", "GBP", "CAD", "AUD", "JPY"];

/** Key input + Add button for a new product or plan, with inline validation. */
export function AddEntry({
  placeholder,
  buttonLabel,
  validate,
  onAdd,
  disabled = false,
  disabledReason,
}: {
  placeholder: string;
  buttonLabel: string;
  validate: (key: string) => string | null;
  onAdd: (key: string) => void;
  disabled?: boolean;
  disabledReason?: string;
}) {
  const [key, setKey] = useState("");
  const [err, setErr] = useState<string | null>(null);

  function add() {
    const trimmed = key.trim();
    if (!trimmed) return;
    const problem = validate(trimmed);
    if (problem) {
      setErr(problem);
      return;
    }
    setErr(null);
    setKey("");
    onAdd(trimmed);
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={key}
          placeholder={placeholder}
          aria-label={`${buttonLabel} key`}
          disabled={disabled}
          onChange={(e) => {
            setErr(null);
            setKey(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") add();
          }}
          className={`${INPUT} flex-1 font-mono disabled:opacity-40`}
        />
        <Button
          disabled={disabled || !key.trim()}
          title={disabled ? disabledReason : undefined}
          onClick={add}
          className="disabled:cursor-not-allowed"
        >
          {buttonLabel}
        </Button>
      </div>
      {err && <span className="text-[11px] text-red-400">{err}</span>}
    </div>
  );
}

export function AddCurrency({
  used,
  onAdd,
}: {
  used: string[];
  onAdd: (cur: string) => void;
}) {
  const avail = CURRENCIES.filter((c) => !used.includes(c));
  const [sel, setSel] = useState("");
  if (avail.length === 0) return null;
  return (
    <div className="flex items-center gap-2">
      <select
        value={sel}
        aria-label="Currency to add"
        onChange={(e) => setSel(e.target.value)}
        className={`${INPUT} flex-1`}
      >
        <option value="">Add currency…</option>
        {avail.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
      <Button
        disabled={!sel}
        onClick={() => {
          if (sel) onAdd(sel);
          setSel("");
        }}
        className="disabled:cursor-not-allowed"
      >
        Add
      </Button>
    </div>
  );
}
