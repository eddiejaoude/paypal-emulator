#!/usr/bin/env node
/**
 * catalog-as-code CLI — a thin client to PayPal Emulator's own /api/catalog route, so
 * there is one code path to PayPal (the lockfile, retries, and the emulator
 * all live server-side). PayPal Emulator must be running.
 *
 *   npm run catalog:status -- offline    quick in-sync / drift summary
 *   npm run catalog:plan   -- offline    dry-run diff (no writes)
 *   npm run catalog:apply  -- offline    reconcile the environment
 *
 * Env: PAYPAL_EMULATOR_URL (default http://127.0.0.1:2999) points at a running PayPal Emulator.
 * Environments: offline (the built-in emulator) and sandbox (real PayPal
 * sandbox — PayPal Emulator must be running in that mode).
 */

const BASE = process.env.PAYPAL_EMULATOR_URL ?? "http://127.0.0.1:2999";
const NO_COLOR = !!process.env.NO_COLOR || !process.stdout.isTTY;

const c = (code, s) => (NO_COLOR ? s : `\x1b[${code}m${s}\x1b[0m`);
const dim = (s) => c("2", s);
const bold = (s) => c("1", s);
const green = (s) => c("32", s);
const yellow = (s) => c("33", s);
const red = (s) => c("31", s);
const blue = (s) => c("36", s);

function usage() {
  console.log(`Usage: npm run catalog:<command> -- <env>

Commands:
  status   in-sync / drift summary
  plan     dry-run diff: what apply would change (no writes)
  apply    reconcile the environment with paypal.catalog.ts

Env:
  offline  the built-in emulator (no credentials)
  sandbox  PayPal sandbox; PayPal Emulator must be running in sandbox mode

Requires a running PayPal Emulator (npm run dev). Override its URL with PAYPAL_EMULATOR_URL.`);
}

async function call(method, path, body) {
  let res;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    if (err?.cause?.code === "ECONNREFUSED" || err?.code === "ECONNREFUSED") {
      console.error(
        red("✗ Can't reach PayPal Emulator at ") +
          bold(BASE) +
          red(".\n") +
          `  Start it first:  ${bold("npm run dev")}\n` +
          `  Or point the CLI elsewhere with PAYPAL_EMULATOR_URL.`,
      );
      process.exit(1);
    }
    throw err;
  }
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

/** Print a route error body and exit. */
function fail(json) {
  console.error(red(`✗ ${json.name ?? "ERROR"}`) + `\n  ${json.message ?? ""}`);
  process.exit(1);
}

const SYM = {
  "product-create": green("+"),
  "plan-create": green("+"),
  "plan-price-update": blue("~"),
  "plan-update": blue("~"),
  "plan-activate": yellow("↻"),
  "plan-immutable-block": red("✗"),
  noop: dim("="),
};

function printChanges(changes, { includeNoop = false } = {}) {
  for (const ch of changes) {
    if (ch.kind === "noop" && !includeNoop) continue;
    const sym = SYM[ch.kind] ?? " ";
    console.log(`  ${sym} ${ch.summary}`);
    if (ch.kind === "plan-immutable-block") {
      console.log(`      ${yellow(ch.reason)}`);
      if (ch.detail) console.log(dim(`      ${ch.detail}`));
    } else if (ch.detail) {
      console.log(dim(`      ${ch.detail}`));
    }
  }
}

function printSummary(s) {
  const parts = [
    `${s.create} to create`,
    `${s.update} to change`,
    `${s.blocked} blocked`,
  ];
  if (s.orphaned) parts.push(`${s.orphaned} orphaned`);
  console.log("\n  " + bold("Summary: ") + parts.join(", ") + ".");
}

function header(env, mode) {
  console.log(bold(`PayPal catalog · ${env}`) + dim(`  (mode: ${mode})`));
}

async function cmdStatus(env) {
  const { status, json } = await call(
    "GET",
    `/api/catalog/status?env=${encodeURIComponent(env)}`,
  );
  if (status >= 400) fail(json);
  header(env, json.mode);
  const s = json.summary;
  if (json.blocked) {
    console.log(yellow("  ⚠ blocked: an immutable change needs a revision"));
  } else if (json.drift) {
    console.log(
      yellow(`  ⚠ drift: ${s.create} to create, ${s.update} to change`),
    );
  } else {
    console.log(green("  ✓ in sync"));
  }
  // Non-zero exit on drift so CI can gate on it.
  if (json.drift || json.blocked) process.exit(1);
}

async function cmdPlan(env) {
  const { status, json } = await call("POST", "/api/catalog/plan", { env });
  if (status >= 400) fail(json);
  header(env, json.mode);
  console.log("");
  const actionable = json.changes.filter((ch) => ch.kind !== "noop");
  if (actionable.length === 0) {
    console.log(green("  ✓ in sync: nothing to apply."));
    return;
  }
  printChanges(json.changes);
  if (json.orphaned?.length) {
    console.log(
      dim(
        `\n  ! ${json.orphaned.length} plan(s) this catalog no longer describes, left as-is.`,
      ),
    );
  }
  printSummary(json.summary);
  if (json.blocked) {
    console.log(
      yellow("\n  Resolve the immutable change before applying.") +
        dim(" (revision flow: a later phase)"),
    );
  } else {
    console.log(dim(`\n  Run: npm run catalog:apply -- ${env}`));
  }
}

async function cmdApply(env) {
  const { status, json } = await call("POST", "/api/catalog/apply", { env });
  if (status >= 400) fail(json);
  header(env, json.mode);
  console.log("");

  if (json.blocked) {
    printChanges(
      json.changes.filter((ch) => ch.kind === "plan-immutable-block"),
    );
    console.log(
      red("\n  ✗ Nothing applied: an immutable change needs a revision.") +
        dim(" (revision flow: a later phase)"),
    );
    process.exit(1);
  }

  if (json.applied.length === 0) {
    console.log(green("  ✓ Already in sync: nothing to apply."));
    return;
  }

  const APPLIED_LABEL = {
    "create-product": green("+ product"),
    "create-plan": green("+ plan   "),
    "update-price": blue("~ price  "),
    "update-details": blue("~ details"),
    "activate-plan": yellow("↻ enable "),
  };
  for (const a of json.applied) {
    console.log(
      `  ${APPLIED_LABEL[a.action] ?? dim(`· ${a.action}`)} ${a.key} ${dim(a.id)} ✓`,
    );
  }
  console.log(
    green(`\n  Done. ${env} matches paypal.catalog.ts.`) +
      "\n" +
      dim(
        "  New subscriptions use the updated plans; existing subscribers keep\n" +
          "  the price they subscribed at.",
      ),
  );
}

/**
 * The environments this CLI can target, and the command that runs each.
 * Checked here rather than left to the route's 400: `live` was a real target
 * before live mode was removed, so a stale command line in a shell history
 * or a Makefile has to fail with a sentence a developer can act on instead of
 * a round-tripped HTTP error body.
 */
const TARGET_ENVS = ["offline", "sandbox"];
const COMMANDS = { status: cmdStatus, plan: cmdPlan, apply: cmdApply };

async function main() {
  const command = process.argv[2];
  const env = process.argv[3] ?? "offline";
  if (!command || command === "help" || command === "--help") {
    usage();
    process.exit(command ? 0 : 1);
  }
  const run = COMMANDS[command];
  if (!run) {
    console.error(red(`Unknown command "${command}".\n`));
    usage();
    process.exit(1);
  }
  if (!TARGET_ENVS.includes(env)) {
    console.error(
      red(
        `Unknown environment "${env}". PayPal Emulator has no live mode: ` +
          `target offline or sandbox.\n`,
      ),
    );
    usage();
    process.exit(1);
  }
  return run(env);
}

main().catch((err) => {
  console.error(red("✗ " + (err?.message ?? String(err))));
  process.exit(1);
});
