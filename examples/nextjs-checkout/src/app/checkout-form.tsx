"use client";

import { useActionState, useEffect, useRef } from "react";

import { beginCheckout, type CheckoutActionState } from "@/app/actions";

export function CheckoutForm({ requestId }: { requestId: string }) {
  const initialState: CheckoutActionState = { message: null, requestId };
  const [state, action, pending] = useActionState(beginCheckout, initialState);
  const errorRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (state.message) errorRef.current?.focus();
  }, [state.message]);

  return (
    <form action={action} className="checkout-form">
      <button className="checkout-button" type="submit" disabled={pending}>
        <span>{pending ? "Opening checkout" : "Continue to PayPal"}</span>
        <span aria-hidden="true">→</span>
      </button>
      <p className="checkout-note">
        Runs through PayPal Studio on your machine. No live payment is made.
      </p>
      {state.message ? (
        <p className="form-error" ref={errorRef} role="alert" tabIndex={-1}>
          {state.message}
        </p>
      ) : null}
    </form>
  );
}
