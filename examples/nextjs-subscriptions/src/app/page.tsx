import { ActionForm } from "@/app/action-form";
import { subscribe } from "@/app/actions";
import { paypalEmulatorPageUrl } from "@/lib/paypal";
import {
  formatInterval,
  formatMoney,
  loadConfiguredPlan,
  type PlanSummary,
} from "@/lib/plan";

export const dynamic = "force-dynamic";

function trialLine(trial: NonNullable<PlanSummary["trial"]>): string {
  const length = formatInterval(trial.interval);
  return !trial.price || Number(trial.price.value) === 0
    ? `Free for the first ${length}.`
    : `${formatMoney(trial.price)} for the first ${length}.`;
}

export default async function PricingPage() {
  const plan = await loadConfiguredPlan(crypto.randomUUID());

  if (!plan.ok) {
    return (
      <main className="page">
        <section className="card" aria-labelledby="plan-missing-title">
          <h1 id="plan-missing-title">No plan can be offered right now</h1>
          <p className="lead">{plan.message}</p>
          {plan.status === 404 ? (
            <p>
              <a
                className="text-link"
                href={paypalEmulatorPageUrl("/dashboard/catalog")}
              >
                Open the Catalog page in PayPal Emulator
              </a>
            </p>
          ) : null}
        </section>
      </main>
    );
  }

  const { value } = plan;
  return (
    <main className="page">
      <section className="card" aria-labelledby="plan-title">
        <p className="eyebrow">Acme Pro</p>
        <h1 id="plan-title">{value.name}</h1>
        <p className="price">
          {formatMoney(value.price)}{" "}
          <span className="price-interval">
            every {formatInterval(value.interval)}
          </span>
        </p>
        {value.trial ? <p className="lead">{trialLine(value.trial)}</p> : null}
        <ul className="facts">
          <li>Cancel any time from your account page.</li>
          <li>PayPal bills each cycle and tells this app with a webhook.</li>
        </ul>
        <ActionForm
          action={subscribe}
          label="Subscribe"
          pendingLabel="Opening PayPal"
          requestId={crypto.randomUUID()}
        />
        <p className="fine-print">
          Plan {value.id}. Approval happens on PayPal Emulator&apos;s buyer
          page, and no real payment is made.
        </p>
      </section>
    </main>
  );
}
