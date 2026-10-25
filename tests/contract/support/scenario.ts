/**
 * The scenario model: one contract, written once, executed against either
 * surface.
 *
 * A contract test that talked to PayPal directly could not also check the
 * emulator, and two copies of the same expectations drift apart within a
 * release. So a scenario is data: an ordered list of steps, each of which
 * builds a request from what earlier steps captured and asserts what came
 * back. Two runners consume the list —
 *
 *   tests/contract/*.contract.ts       both surfaces, then the drift diff
 *   tests/unit/contract-emulator.test.ts  the emulator alone, offline, in CI
 *
 * — which is what makes the emulator half of every contract a gate that runs
 * on every pull request, with no credentials, while the sandbox half runs on
 * demand.
 *
 * `expect` holds for BOTH surfaces, so it asserts the contract an integration
 * relies on: the status, the shape, the presence of the link it has to follow.
 * Where the two surfaces legitimately differ (or differ today), the step says
 * so — `sandboxOnly` for a call the emulator does not serve at all,
 * `knownDrift` for a projected difference that is recorded rather than
 * failed, pinned to the values the run printed. Everything else is a drift
 * failure with a diff.
 */

import {
  normaliseForPrinting,
  type KnownDrift,
} from "@/lib/emulator/contract-drift";
import {
  describeExchange,
  type ContractClient,
  type ContractExchange,
  type ContractRequest,
  type Surface,
} from "./exchange";
import { redactBody } from "./redact";
import { RESOURCE_PREFIX } from "./config";

/**
 * One undo the run owes the sandbox account.
 *
 * `tolerate` names the statuses that are a normal outcome rather than a
 * failure to report — PayPal refuses to cancel a subscription that is still
 * APPROVAL_PENDING, and that refusal is the documented residue, not a broken
 * cleanup. A 404 is always tolerated: cleanup is idempotent, and a step that
 * already deleted the resource is the commonest reason for one.
 */
export interface CleanupTask {
  description: string;
  request: ContractRequest;
  tolerate?: readonly number[];
}

/**
 * What a scenario carries between its steps, per surface: the ids PayPal (or
 * the emulator) minted, the unique names this run uses, and the cleanup the
 * run owes the account.
 */
export class ScenarioContext {
  readonly runId: string;
  readonly surface: Surface;
  private readonly values = new Map<string, string>();
  private readonly requestIds = new Map<string, string>();
  private readonly names = new Map<string, string>();
  /** Newest first: a plan is deactivated before the run gives up its ids. */
  readonly cleanup: CleanupTask[] = [];
  private counter = 0;

  constructor(runId: string, surface: Surface) {
    this.runId = runId;
    this.surface = surface;
  }

  /** Remember an id a step captured. */
  set(label: string, value: string): void {
    this.values.set(label, value);
  }

  /** An id an earlier step captured, or a failure naming the label. */
  get(label: string): string {
    const value = this.values.get(label);
    if (value === undefined) {
      throw new Error(
        `Scenario step asked for "${label}", which no earlier step captured ` +
          `(have: ${[...this.values.keys()].join(", ") || "nothing"})`,
      );
    }
    return value;
  }

  /**
   * A resource name unique to this run and recognisable in the sandbox
   * account: `emulator-contract-<runid>-plan`. Products cannot be deleted
   * through PayPal's API, so this prefix is the only handle a human has on
   * what the suite left behind.
   *
   * Memoised per label, because a later step naming the same resource has to
   * get the same string.
   */
  name(label: string): string {
    const existing = this.names.get(label);
    if (existing !== undefined) return existing;
    const minted = `${RESOURCE_PREFIX}-${this.runId}-${label}`;
    this.names.set(label, minted);
    return minted;
  }

  /**
   * A `PayPal-Request-Id` unique to this run, memoised per label — two steps
   * naming the same label send the SAME id, which is how the idempotency
   * contract replays a create.
   */
  requestId(label: string): string {
    const existing = this.requestIds.get(label);
    if (existing !== undefined) return existing;
    this.counter += 1;
    const minted = `${RESOURCE_PREFIX}-${this.runId}-${this.counter}-${label}`;
    this.requestIds.set(label, minted);
    return minted;
  }
}

export interface ScenarioStep {
  /** Human name, printed by every failure. Unique within the scenario. */
  name: string;
  /** The request, from what earlier steps captured. */
  request: (
    context: ScenarioContext,
  ) => ContractRequest | Promise<ContractRequest>;
  /** Assertions that must hold on BOTH surfaces. */
  expect: (exchange: ContractExchange, context: ScenarioContext) => void;
  /** Ids and cleanup this step's answer yields. */
  capture?: (exchange: ContractExchange, context: ScenarioContext) => void;
  /**
   * Why the emulator cannot run this step. Set it and the step is skipped on
   * the emulator and excluded from the drift comparison — a deliberate
   * non-feature, recorded, not a silent hole.
   */
  sandboxOnly?: string;
  /**
   * The part of the body the drift comparison should look at, when the whole
   * body is not comparable.
   *
   * The list endpoints are the case this exists for. Even asked for one
   * product's plans (`GET /v1/billing/plans?product_id=…`, issue #314),
   * sandbox and the emulator answer different POPULATIONS: sandbox lists
   * every plan of that product the account has, including the ones earlier
   * runs left there, and the emulator lists its own. Unioning key paths
   * across those elements reports noise. Narrowing to the resource THIS run
   * created, whose id the step already knows, compares the one thing both
   * surfaces are supposed to agree about, at full depth. Whatever the
   * envelope (`plans[]`, `webhooks[]`, `total_items`) is worth asserting is
   * the step's own `expect`, which runs against both surfaces.
   */
  compareSubject?: (body: unknown, context: ScenarioContext) => unknown;
  /**
   * Projected differences already understood, each with its two values.
   * Read from lib/emulator/known-drift.ts with `knownDriftFor`, which is
   * where the entries live so the dashboard's comparison reads the same ones.
   */
  knownDrift?: readonly KnownDrift[];
}

export interface Scenario {
  name: string;
  steps: ScenarioStep[];
}

/**
 * Send one step's request and assert its answer.
 *
 * An assertion failure is re-thrown with the call, the surface, the redacted
 * request headers, PayPal's debug id and the redacted, normalised body
 * attached — everything a support ticket or an emulator bug report needs, and
 * none of it available afterwards, because the response is gone.
 *
 * Returns the exchange, so the caller can compare it with the other surface's.
 */
export async function runStep(
  scenarioName: string,
  step: ScenarioStep,
  client: ContractClient,
  context: ScenarioContext,
): Promise<ContractExchange> {
  const request = await step.request(context);
  const exchange = await client.send(request);

  try {
    step.expect(exchange, context);
  } catch (error) {
    throw new Error(
      `${scenarioName} → ${step.name}\n` +
        `  ${describeExchange(exchange)}\n` +
        `  request headers (redacted): ${JSON.stringify(exchange.requestHeaders)}\n` +
        `  ${error instanceof Error ? error.message : String(error)}\n` +
        `  response (redacted, ids and timestamps normalised):\n` +
        redactBody(exchange.path, normaliseForPrinting(exchange.body))
          .split("\n")
          .map((line) => `    ${line}`)
          .join("\n"),
      { cause: error },
    );
  }

  step.capture?.(exchange, context);
  return exchange;
}

/**
 * Undo what the run created, newest first.
 *
 * Never throws: cleanup runs in `afterAll`, and a cleanup failure must not
 * mask the assertion failure that is the reason anyone is reading the output.
 * What it cannot undo is reported, so the residue is known rather than
 * discovered later in the account.
 */
export async function runCleanup(
  client: ContractClient,
  context: ScenarioContext,
): Promise<string[]> {
  const failures: string[] = [];
  for (const task of [...context.cleanup].reverse()) {
    try {
      const exchange = await client.send(task.request);
      const tolerated =
        exchange.status < 400 ||
        exchange.status === 404 ||
        (task.tolerate ?? []).includes(exchange.status);
      if (!tolerated) {
        failures.push(
          `${task.description}: ${exchange.method} ${exchange.path} → ` +
            `${exchange.status}` +
            (exchange.debugId ? ` (paypal debug id ${exchange.debugId})` : ""),
        );
      }
    } catch (error) {
      failures.push(
        `${task.description}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return failures;
}
