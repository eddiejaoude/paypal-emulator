"use client";

import { useState } from "react";

import { selectCheckoutTarget } from "@/app/actions";
import type { CheckoutTarget } from "@/lib/paypal";

/**
 * The radio group is the only state this needs: submitting the target that is
 * already active is a request that changes nothing, so the button stays
 * disabled until the selection differs from what the app is using. The labels
 * arrive as props because the copy lives in a server-only module.
 */
export function TargetForm({
  active,
  options,
}: {
  active: CheckoutTarget;
  options: { value: CheckoutTarget; label: string }[];
}) {
  const [selected, setSelected] = useState<CheckoutTarget>(active);

  return (
    <form action={selectCheckoutTarget} className="target-form">
      <fieldset className="target-options">
        <legend>Send this demo&apos;s API calls to</legend>
        {options.map((option) => (
          <label className="target-option" key={option.value}>
            <input
              checked={option.value === selected}
              name="target"
              onChange={() => setSelected(option.value)}
              type="radio"
              value={option.value}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </fieldset>
      <button
        className="target-submit"
        disabled={selected === active}
        type="submit"
      >
        Switch target
      </button>
    </form>
  );
}
