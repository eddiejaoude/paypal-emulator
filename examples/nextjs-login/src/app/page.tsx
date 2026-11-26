import { headers } from "next/headers";

import { SignInButton } from "@/app/sign-in-button";
import { SignOutButton } from "@/app/sign-out-button";
import { getAuth } from "@/lib/auth";
import {
  PAYPAL_PROVIDER_ID,
  type PayPalLogin,
  type PayPalLoginTarget,
} from "@/lib/paypal-login";
import { signInError } from "@/lib/sign-in-errors";

/** Where sign-in goes, in the words the page uses, one entry per target. */
const TARGET_COPY: Record<PayPalLoginTarget, (paypal: PayPalLogin) => string> =
  {
    emulator: (paypal) =>
      `Sign-in goes to PayPal Emulator at ${new URL(paypal.endpoints.authorizationUrl).origin}, ` +
      "which offers synthetic identities and never asks for a password.",
    sandbox: () =>
      "Sign-in goes to PayPal's sandbox, where you sign in with a sandbox " +
      "personal account.",
  };

export default async function Home({ searchParams }: PageProps<"/">) {
  const [query, requestHeaders, { auth, paypal }] = await Promise.all([
    searchParams,
    headers(),
    getAuth(),
  ]);
  const session = await auth.api.getSession({ headers: requestHeaders });
  const targetNote = TARGET_COPY[paypal.target](paypal);

  if (!session) {
    const code = Array.isArray(query.error) ? query.error[0] : query.error;
    const problem = signInError(code);
    return (
      <main className="page" id="main">
        <section className="card" aria-labelledby="page-title">
          <p className="eyebrow">Log in with PayPal</p>
          <h1 id="page-title">You are signed out</h1>
          <p className="lead">
            Log in with PayPal to see the identity PayPal shares with this app.
          </p>
          {problem && (
            <div
              className="notice notice-error"
              role="alert"
              aria-labelledby="sign-in-error-title"
            >
              <h2 id="sign-in-error-title">{problem.title}</h2>
              <p>{problem.detail}</p>
            </div>
          )}
          <SignInButton />
          <p className="target-note">{targetNote}</p>
        </section>
      </main>
    );
  }

  const accounts = await auth.api.listUserAccounts({
    headers: requestHeaders,
  });
  const paypalAccount = accounts.find(
    (account) => account.providerId === PAYPAL_PROVIDER_ID,
  );
  const { user } = session;

  return (
    <main className="page" id="main">
      <section className="card" aria-labelledby="page-title">
        <p className="eyebrow">Log in with PayPal</p>
        <h1 id="page-title">You are signed in</h1>
        <p className="lead">
          PayPal shared this identity with Juniper Notes. Signing in again as
          the same identity returns you to this same account.
        </p>
        <dl className="identity">
          <div>
            <dt>Name</dt>
            <dd>{user.name || "Not shared"}</dd>
          </div>
          <div>
            <dt>Email</dt>
            <dd>{user.email}</dd>
          </div>
          <div>
            <dt>PayPal id</dt>
            <dd className="mono">
              {paypalAccount?.accountId ?? "No PayPal account linked"}
            </dd>
          </div>
        </dl>
        <SignOutButton />
        <p className="target-note">{targetNote}</p>
      </section>
    </main>
  );
}
