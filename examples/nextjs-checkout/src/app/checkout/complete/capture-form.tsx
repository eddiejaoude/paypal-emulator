"use client";

import { useActionState, useEffect, useRef } from "react";

import { captureCheckout } from "@/app/actions";

const INITIAL_CHECKOUT_STATE = { message: null };

export function CaptureForm({ orderId }: { orderId: string }) {
  const [state, action, pending] = useActionState(
    captureCheckout,
    INITIAL_CHECKOUT_STATE,
  );
  const errorRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (state.message) errorRef.current?.focus();
  }, [state.message]);

  return (
    <form action={action} className="capture-form">
      <input type="hidden" name="orderId" value={orderId} />
      <button className="checkout-button" type="submit" disabled={pending}>
        <span>{pending ? "Capturing payment" : "Capture payment"}</span>
        <span aria-hidden="true">→</span>
      </button>
      {state.message ? (
        <p className="form-error" ref={errorRef} role="alert" tabIndex={-1}>
          {state.message}
        </p>
      ) : null}
    </form>
  );
}
