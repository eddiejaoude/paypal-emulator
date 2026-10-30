"use client";

import { useParams } from "next/navigation";
import { ButtonLink } from "@/components/ui/button";

/**
 * What /dashboard/subscriptions/<id> answers when no subscription has that
 * id (#1218): a mistyped or stale link, or a subscription a sync, a sample
 * reload or a mode switch removed. Rendered inside the dashboard shell, so it
 * brings the page's one `<h1>` and not a `<main>` of its own.
 *
 * A client component because a not-found boundary receives no props
 * (node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/
 * not-found.md, "Props"), and naming the id the developer asked for is the
 * point of the page: `useParams` reads it from the route segment this
 * boundary sits in.
 */
export default function SubscriptionNotFound() {
  const { id } = useParams<{ id: string }>();
  return (
    <div className="flex flex-col items-start gap-3 p-4 sm:p-6 lg:p-8">
      <p className="font-mono text-sm text-zinc-400">404</p>
      <h1 className="text-lg font-semibold break-all text-zinc-50">
        No subscription has the id {id}
      </h1>
      <p className="text-sm text-zinc-400">
        Check the id, or find the subscription on the list.
      </p>
      <ButtonLink href="/dashboard/subscriptions" variant="default">
        Open the Subscriptions list
      </ButtonLink>
    </div>
  );
}
