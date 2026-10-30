import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ConsentForm } from "@/components/login/consent-form";
import { isOffline } from "@/lib/env";
import {
  LOGIN_CLIENTS_ENV,
  READ_PARAMS,
  SCOPE_DESCRIPTIONS,
  SYNTHETIC_USERS,
  validateAuthorizationRequest,
  type AuthorizationPageError,
  type AuthorizationParams,
} from "@/lib/emulator/login";
import { isTunnelRequest } from "@/lib/request-origin";

export const metadata: Metadata = {
  title: "Log in with PayPal, local mock",
};

/** Where the provider guide lives, linked from every state of this page. */
const GUIDE = "/docs/log-in-with-paypal";

/**
 * The mock Log in with PayPal authorization endpoint and consent page (#983):
 * `http://localhost:2999/connect?…` is the local twin of
 * `https://www.sandbox.paypal.com/connect?…`, with the same parameters
 * (https://developer.paypal.com/log-in/build-button/). lib/emulator/login.ts
 * holds the rules; this page shows their outcome:
 *
 *   • an unknown client or an unregistered redirect URI is an error page and
 *     never a redirect, because the redirect URI is what cannot be trusted;
 *   • any later failure (response type, scope, PKCE) goes back to the app as
 *     an OAuth error with its state, by a server redirect;
 *   • a valid request offers the synthetic identities and two choices, which
 *     the client form turns into a navigation with `window.location.assign`,
 *     as /approve does, so `form-action 'self'` never sees a cross-origin
 *     redirect.
 *
 * Offline and loopback only, like the emulator itself: proxy.ts already 404s
 * a tunnelled request, and this page refuses one again rather than trust a
 * single gate; on the sandbox target it explains instead of answering.
 */
export default async function ConnectPage({
  searchParams,
}: {
  searchParams: Promise<AuthorizationParams>;
}) {
  const [params, requestHeaders, offline] = await Promise.all([
    searchParams,
    headers(),
    isOffline(),
  ]);
  if (isTunnelRequest(requestHeaders)) notFound();

  if (!offline) {
    return (
      <ConnectFrame>
        <ProblemCard title="Log in with PayPal is offline only">
          <p>
            PayPal Emulator is on the PayPal sandbox, so its mock sign-in is
            switched off and nothing was sent to your app. Point your app at
            PayPal&apos;s sandbox authorization URL to sign in with a sandbox
            account, or switch PayPal Emulator back to offline mode and start
            the sign-in again.
          </p>
        </ProblemCard>
      </ConnectFrame>
    );
  }

  const validation = validateAuthorizationRequest(params);
  if (validation.kind === "redirect-error") redirect(validation.redirectTo);
  if (validation.kind === "page-error") {
    return (
      <ConnectFrame>
        <PageError error={validation.error} />
      </ConnectFrame>
    );
  }

  const { request } = validation;
  const returnTo = new URL(request.redirectUri);
  // Only the parameters the provider reads go back to the actions, as plain
  // strings: the actions validate them again and trust nothing else.
  const forwarded: Record<string, string> = {};
  for (const key of READ_PARAMS) {
    const value = params[key];
    if (typeof value === "string") forwarded[key] = value;
  }

  return (
    <ConnectFrame>
      <h1 className="text-lg font-semibold text-zinc-100">
        Sign in to your app with a synthetic identity
      </h1>
      <p className="mt-2 text-sm text-zinc-300">
        The app{" "}
        <code className="break-all font-mono text-zinc-100">
          {request.client.clientId}
        </code>{" "}
        asked to sign you in with PayPal. This is PayPal Emulator&apos;s local
        mock of Log in with PayPal: it is not PayPal, it never asks for a
        password, and every identity below is synthetic.
      </p>

      <h2 className="mt-5 text-sm font-semibold text-zinc-100">
        Your app will receive
      </h2>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-zinc-300">
        {request.scopes.map((scope) => (
          <li key={scope}>{SCOPE_DESCRIPTIONS[scope]}</li>
        ))}
      </ul>
      <p className="mt-3 text-sm text-zinc-300">
        Either choice returns you to{" "}
        <code className="break-all font-mono text-zinc-100">
          {returnTo.origin}
          {returnTo.pathname}
        </code>
        .
      </p>

      <ConsentForm
        params={forwarded}
        users={SYNTHETIC_USERS.map((user) => ({
          id: user.id,
          name: `${user.givenName} ${user.familyName}`,
          email: user.email,
          detail: `${user.accountType === "BUSINESS" ? "Business" : "Personal"} account, email ${user.emailVerified ? "verified" : "not verified"}`,
        }))}
      />
    </ConnectFrame>
  );
}

/**
 * The frame every state of the page shares: the product name and a badge
 * that says this is a local mock, the card, and the line under it. The one
 * `<main>` on the page, as /approve has (#670).
 */
function ConnectFrame({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-zinc-950 p-6">
      <div className="w-full max-w-md">
        <div className="mb-4 flex items-center justify-center gap-2">
          <span className="font-semibold text-zinc-200">PayPal Emulator</span>
          <span className="rounded border border-amber-700 bg-amber-950/40 px-2 py-0.5 text-[11px] font-medium text-amber-300">
            Local mock sign-in
          </span>
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-6">
          {children}
        </div>
        <p className="mt-4 text-center text-xs text-zinc-400">
          Synthetic identities for development only. They are not PayPal
          accounts and prove no PayPal account ownership.{" "}
          <Link
            href={GUIDE}
            className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400"
          >
            Read the Log in with PayPal guide
          </Link>
        </p>
      </div>
    </main>
  );
}

/** A state that ends here, with its heading and what to do next. */
function ProblemCard({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-3 text-sm text-zinc-300">
      <h1 className="text-lg font-semibold text-zinc-100">{title}</h1>
      {children}
    </div>
  );
}

/**
 * The request could not be answered at the app, so it is answered here. The
 * sentence says what was wrong, that nothing went back to the app, and where
 * the fix lives.
 */
function PageError({ error }: { error: AuthorizationPageError }) {
  const nothingSent = (
    <p>
      Nothing was sent back to the app, because PayPal Emulator cannot trust the
      address it asked to return to.
    </p>
  );
  const registry = (
    <p>
      Register the app&apos;s client id, secret and exact redirect URI in{" "}
      <code className="font-mono text-zinc-100">{LOGIN_CLIENTS_ENV}</code>,
      restart PayPal Emulator, then start the sign-in again from the app.
    </p>
  );
  switch (error.kind) {
    case "unconfigured":
      return (
        <ProblemCard title="No mock login client is registered">
          <p>
            PayPal Emulator answers Log in with PayPal only for the apps you
            register, and none is registered yet.
          </p>
          {registry}
        </ProblemCard>
      );
    case "misconfigured":
      return (
        <ProblemCard title="The mock login client list cannot be read">
          <p>{error.problem}.</p>
          <p>
            Fix the value, restart PayPal Emulator, then start the sign-in again
            from the app.
          </p>
        </ProblemCard>
      );
    case "invalid_client":
      return (
        <ProblemCard title="This sign-in request names an unknown app">
          <p>{error.description}</p>
          {nothingSent}
          {registry}
        </ProblemCard>
      );
    case "invalid_redirect_uri":
      return (
        <ProblemCard title="This sign-in request's return address is not registered">
          <p>{error.description}</p>
          {nothingSent}
          {registry}
        </ProblemCard>
      );
    case "invalid_request":
      return (
        <ProblemCard title="This sign-in request is malformed">
          <p>{error.description}</p>
          {nothingSent}
          <p>Fix how the app builds its authorization URL, then try again.</p>
        </ProblemCard>
      );
  }
}
