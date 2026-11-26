"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { authClient } from "@/lib/auth-client";

const FAILED =
  "Log out did not finish, so you are still signed in. Check the terminal " +
  "running this app for the reason, then select Log out again.";

/**
 * Ends the Better Auth session through its client, then refreshes the route
 * so the server renders the signed-out page. Logging out of this app does not
 * sign anyone out of PayPal.
 */
export function SignOutButton() {
  const router = useRouter();
  const [status, setStatus] = useState<"idle" | "signing-out" | "failed">(
    "idle",
  );

  async function signOut() {
    if (status === "signing-out") return;
    setStatus("signing-out");
    try {
      const { error } = await authClient.signOut();
      if (error) {
        console.error("Log out failed", error);
        setStatus("failed");
        return;
      }
      router.refresh();
    } catch (thrown: unknown) {
      console.error("Log out failed", thrown);
      setStatus("failed");
    }
  }

  return (
    <div className="auth-action">
      <button
        type="button"
        className="secondary-button"
        onClick={signOut}
        aria-disabled={status === "signing-out"}
      >
        Log out
      </button>
      <p className="action-status" role="status" aria-live="polite">
        {status === "signing-out" ? "Logging you out." : ""}
      </p>
      {status === "failed" && (
        <p className="notice notice-error" role="alert">
          {FAILED}
        </p>
      )}
    </div>
  );
}
