"use client";

import { useActionState, useEffect, useRef } from "react";

import { captureCheckout, type CheckoutActionState } from "@/app/actions";

export function CaptureForm({
  orderId,
  requestId,
}: {
  orderId: string;
  requestId: string;
}) {
  const initialState: CheckoutActionState = { message: null, requestId };
  const [state, action, pending] = useActionState(
    captureCheckout,
    initialState,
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
