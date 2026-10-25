import { execFileSync } from "node:child_process";
import type { Reporter } from "@playwright/test/reporter";
import * as PORT_MAP from "./ports";

/**
 * The suite's own leftovers, cleared before a run, and not left behind by the
 * next interruption (#450).
 *
 * WHAT WENT WRONG. A cancelled or crashed run leaves its web servers and
 * support fakes running, and the next run fails in whichever projects share
 * the ports they hold — as a Playwright refusal that reads exactly like a
 * regression in the branch under test ("http://127.0.0.1:3984/_mode is
 * already used"). Measured while integrating #444: eighteen `next start`
 * processes and five support fakes alive with PPID 1, so nothing owned them.
 * It was misread as a branch regression on three separate handoffs, and every
 * push in between used `--no-verify`.
 *
 * WHY THE PROCESSES SURVIVE, from the installed Playwright (1.62.1):
 *
 *   • Every `webServer` entry is spawned through playwright-core's
 *     `launchProcess` with `detached: true` (coreBundle.js, "packages/utils/
 *     processLauncher.ts"), so each server leads its OWN process group. A
 *     Ctrl-C in the terminal goes to the runner's foreground group and never
 *     reaches them.
 *   • The only process-wide hook that kills those groups is the `exit`
 *     handler `launchProcess` always installs. `webServerPlugin.ts` calls it
 *     WITHOUT `handleSIGTERM` or `handleSIGHUP`, and a signal nothing listens
 *     for terminates node by default action, which does not run `exit`
 *     handlers. So `kill <runner>`, a closed terminal, and a wrapper that
 *     times a long push out all leave every started server alive.
 *   • SIGINT is different: `TaskRunner.runDeferCleanup` arms a
 *     `SigIntWatcher` around the whole task list, webServer boot included, so
 *     Ctrl-C runs the plugin teardowns. That path is left alone here.
 *
 * So there are two halves, and the order matters: the interrupt handler below
 * is the MECHANISM (it stops the servers this run started, on the signals
 * nothing else handles), and the preflight is the SAFETY NET (SIGKILL, a
 * panic, a power cut, and anything a previous version of this file missed
 * cannot be handled from inside the process that dies).
 *
 * WHAT THE PREFLIGHT MAY TOUCH, which is the whole argument for killing
 * rather than only reporting (#450, option 3):
 *
 *   • Only a port in the derived map. `suitePorts()` reads the numeric
 *     exports of e2e/support/ports.ts itself, so a port added there is swept
 *     the moment it exists and no second list can drift from it.
 *   • Only a process the suite can tie to itself: `next start` on the exact
 *     port being held, a file under `e2e/support/`, or a cloudflared
 *     publishing a port in the map. All three are tested on the holder;
 *     above it only the `next start` tie counts, because that is what the
 *     walk is for: the process that actually holds the port is
 *     `next-server (v16.3.4)` — Next rewrites the title — whose parent is the
 *     `npm exec next start -p <port>` the config asked for. The other two
 *     describe the process that is EXECUTING, so an editor with a support
 *     file open is not a tie to anything under it.
 *   • Only a LEFTOVER. Past the tied wrappers, the first row that does not
 *     tie is the owner, and it decides: this process means the server is
 *     ours and reuseExistingServer is Playwright's decision rather than the
 *     reaper's; pid 1 or no `ps` row at all means nothing owns it, so it is
 *     a leftover; any other live process means a run is still going, and its
 *     servers are named with the runner that owns them and never signalled.
 *     That third answer is what makes "scoped by construction" true on a
 *     machine with more than one run on it: a sibling's servers tie exactly
 *     as a leftover does, and killing them would fail somebody else's gate
 *     and read as a regression in their branch.
 *   • "Nothing owns it" is read as pid 1 or a missing row, which is macOS:
 *     launchd reparents every orphan. A Linux session has a subreaper
 *     (`systemd --user`, PR_SET_CHILD_SUBREAPER), so a leftover there
 *     arrives with a live row above its wrappers and would be refused as
 *     owned rather than reaped. Unmeasured, because this suite has no Linux
 *     run today; the shape to add when it does is to read a session
 *     subreaper as no owner rather than as a run.
 *   • cloudflared is named in #450's acceptance criteria, and its rule is the
 *     narrow one on purpose, for two separate reasons. The suite cannot
 *     spawn one at all: every server it starts is pointed at a missing
 *     binary (e2e/support/cloudflared.ts), even though those servers are
 *     bound to suite ports and a tunnel from one would now publish that port.
 *     And a developer's PayPal Emulator publishes the port it was started on
 *     (lib/tunnel.ts `getTunnelTarget`), which is 2999 under `npm run dev`,
 *     outside the window e2e/support/ports.ts derives (E2E_PORT, descending
 *     from 3999). So the only cloudflared this can reap is one holding a
 *     suite port AND publishing one, and the tunnel a developer started
 *     deliberately survives by construction only while their `-p` stays
 *     outside that window. A developer who moves PayPal Emulator into it collides
 *     with the suite on PayPal Emulator's own port first, and that holder is
 *     judged by the `next start` rule above, not by this one.
 *
 * Anything else holding a suite port is NOT killed. The run stops instead,
 * naming the port, the PID and the command line, which is #450's option 2
 * message kept for exactly the case option 3 must not decide on its own.
 *
 * WHY A REPORTER. `globalSetup` runs AFTER the web servers are up
 * (`createGlobalSetupTasks` orders plugin setup before the globalSetup
 * files), so a preflight there is too late by eleven servers, and the port
 * check that fails is Playwright's own `isPortUsed` inside the plugin. A
 * reporter's constructor runs at config load, before a single server boots,
 * which is the same seam and the same reason e2e/support/clean-tree-reporter.ts
 * is a reporter rather than a teardown.
 */

/** A row of `ps`, which is where a command line and a parent come from. */
export type ProcessRow = {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly command: string;
};

/** A process listening on one port, which is where `lsof` stops. */
export type PortHolder = {
  readonly pid: number;
  readonly port: number;
};

/** A holder the suite can answer for, with the pids that have to go with it. */
export type Attributed = {
  readonly port: number;
  readonly pid: number;
  readonly command: string;
  /** What tied it to the suite, printed so the kill is auditable. */
  readonly tie: string;
  /** The holder and the matching ancestors, children first. */
  readonly pids: readonly number[];
};

/** A holder the suite cannot answer for. Named, never killed. */
export type Foreign = {
  readonly port: number;
  readonly pid: number;
  readonly command: string;
};

/**
 * A holder that IS one of the suite's servers and is not an orphan: a run
 * that is still going owns it. Named, never killed, because a sibling's
 * servers are nobody's leftovers.
 */
export type Owned = {
  readonly port: number;
  readonly pid: number;
  readonly command: string;
  readonly ownerPid: number;
  readonly ownerCommand: string;
};

export type Sweep = {
  readonly attributed: readonly Attributed[];
  readonly foreign: readonly Foreign[];
  readonly owned: readonly Owned[];
};

/**
 * Every port the suite can bind, derived from the port map's own exports.
 *
 * Enumerated rather than listed: `ports.ts` exports one number per port and
 * strings for the URLs built from them, so every numeric export IS a suite
 * port and a port added there needs no second edit here. The same read is
 * what makes E2E_PORT work, because that module computes the whole map from
 * it.
 */
export function suitePorts(): readonly number[] {
  const ports = Object.values(PORT_MAP).filter(
    (value): value is number => typeof value === "number",
  );
  return [...new Set(ports)].sort((a, b) => a - b);
}

/**
 * The port `next start` was told to bind, from a command line that starts it.
 * Matches the `-p <port>` the config writes and the `--port`/`-p=`/`-p<port>`
 * spellings of the same flag.
 */
export function paypalEmulatorStartPort(command: string): number | undefined {
  const match = /\bnext start\b.*?(?:--port|-p)[= ]?(\d{2,5})\b/.exec(command);
  const port = match?.[1];
  return port === undefined ? undefined : Number(port);
}

/**
 * A command line that is EXECUTING a file under `e2e/support/`: the suite's
 * fakes, and nothing that merely mentions the path.
 *
 * The interpreter and the script argument, because "mentions the path" is
 * satisfied by `nvim e2e/support/orphan-reaper.ts`, and an editor with a
 * terminal under it is then an ancestor of whatever that terminal is
 * running.
 */
export function isSupportScript(command: string): boolean {
  return /^(?:\S*\/)?(?:node|nodejs|bun)(?:\s+-{1,2}[\w=./-]+)*\s+(?:\S*\/)?e2e\/support\/[\w.-]+\.(?:mjs|cjs|js|ts)(?:\s|$)/.test(
    command,
  );
}

/**
 * The ports a cloudflared command line publishes. Empty for anything that is
 * not cloudflared, so a developer's own tunnel can never match a suite port
 * it does not name.
 */
export function cloudflaredPublishedPorts(command: string): number[] {
  if (!/(?:^|[\s/])cloudflared\b/.test(command)) return [];
  const ports: number[] = [];
  for (const match of command.matchAll(/--url[= ]\S*?:(\d{2,5})\b/g)) {
    const port = match[1];
    if (port !== undefined) ports.push(Number(port));
  }
  return ports;
}

/**
 * The holder and every ancestor of it, children first, stopping at pid 1.
 *
 * Uncapped and cycle-guarded. It used to stop at four, the measured distance
 * from the listener to the `sh -c` Playwright wraps it in, and that cap was
 * the bug: the row ABOVE the suite's own wrappers is what says whether a
 * process is a leftover or a live run's server, and in `--ui` mode this
 * run's own process sits further up still. A `ps` snapshot is not a tree
 * anyone promised, so the walk guards against a cycle rather than against
 * depth.
 */
function lineage(
  pid: number,
  byPid: ReadonlyMap<number, ProcessRow>,
): ProcessRow[] {
  const chain: ProcessRow[] = [];
  const seen = new Set<number>();
  let current = byPid.get(pid);
  while (current !== undefined && current.pid > 1 && !seen.has(current.pid)) {
    seen.add(current.pid);
    chain.push(current);
    current = byPid.get(current.ppid);
  }
  return chain;
}

/**
 * Split the processes holding suite ports three ways: the leftovers the suite
 * may kill, the processes it cannot answer for, and its own servers that a
 * run which is still going owns.
 *
 * The third bucket is the one that makes "scoped by construction" true. A
 * holder that is a descendant of THIS process is skipped, but that guard
 * only covers this run: a sibling run on the same base has servers that are
 * the suite's by every tie and are not leftovers by any measure. Measured on
 * this machine with six workers: a second runner's `next-server` under
 * `npm exec next start -p 3999` under `/bin/sh -c` under a live
 * `playwright test` ties at the `npm exec` row, and nothing below the owner
 * distinguishes it from an orphan. So the walk continues past the tie to the
 * parent of the outermost tied wrapper, and that row decides:
 *
 *   this process            ours, and reuseExistingServer is Playwright's
 *                           decision to make, so leave it alone
 *   pid 1, or no `ps` row   nothing owns it: a leftover, reap it
 *   any other live process  a run that is still going owns it: name it,
 *                           never kill it
 *
 * A holder with no `ps` row was already exiting when the two snapshots were
 * taken: it holds nothing by the time anyone acts on it, so it is in no
 * bucket at all.
 */
export function classifyHolders(
  holders: readonly PortHolder[],
  processes: readonly ProcessRow[],
  ports: readonly number[],
  selfPid: number,
): Sweep {
  const suite = new Set(ports);
  const byPid = new Map(processes.map((row) => [row.pid, row]));
  const attributed: Attributed[] = [];
  const foreign: Foreign[] = [];
  const owned: Owned[] = [];
  // One server can hold one port twice: a `localhost` bind answers on both
  // 127.0.0.1 and ::1, and lsof reports a row per address. Reporting it
  // twice would say two processes were reaped when one was.
  const seen = new Set<string>();

  for (const holder of holders) {
    if (!suite.has(holder.port)) continue;
    if (seen.has(`${holder.pid}:${holder.port}`)) continue;
    seen.add(`${holder.pid}:${holder.port}`);
    const chain = lineage(holder.pid, byPid);
    const holderRow = chain[0];
    if (holderRow === undefined) continue;
    // This run's own server, however far up this process sits.
    if (chain.some((row) => row.pid === selfPid)) continue;

    // The holder is tied by any of the three rules. Above it, only the
    // `next start` tie counts, and that is what the walk was ever for: the
    // process holding the port is `next-server (v16.3.4)` because Next
    // rewrites the title, so only its parent still names the port. The
    // support-script and cloudflared ties describe the process that is
    // EXECUTING, so accepting either on an ancestor would attribute anything
    // under an editor with such a file open to the suite.
    //
    // The run of tied ancestors is contiguous and it is the suite's own
    // wrappers: `npm exec next start -p <port>` and the one `sh -c` around
    // it, both of which name the port. The first row that does not tie is
    // the OWNER, and it is what tells a leftover from a live run.
    const tied: ProcessRow[] = [holderRow];
    let tie = tieToSuite(holderRow.command, holder.port, suite);
    let depth = 1;
    for (; depth < chain.length; depth++) {
      const row = chain[depth];
      if (row === undefined) break;
      if (paypalEmulatorStartPort(row.command) !== holder.port) break;
      tied.push(row);
      tie ??= `next start -p ${holder.port}`;
    }

    if (tie === undefined) {
      foreign.push({
        port: holder.port,
        pid: holderRow.pid,
        command: holderRow.command,
      });
      continue;
    }

    // Nothing above the wrappers means nothing owns them: `lineage` stops at
    // pid 1 and at a parent with no `ps` row, which are the two shapes a
    // leftover has.
    const ownerRow = chain[depth];
    if (ownerRow !== undefined) {
      owned.push({
        port: holder.port,
        pid: holderRow.pid,
        command: holderRow.command,
        ownerPid: ownerRow.pid,
        ownerCommand: ownerRow.command,
      });
      continue;
    }

    attributed.push({
      port: holder.port,
      pid: holderRow.pid,
      command: holderRow.command,
      tie,
      pids: tied.map((row) => row.pid),
    });
  }

  return { attributed, foreign, owned };
}

/**
 * What ties one command line to this suite, or undefined for "nothing does".
 * The three rules #450 settled on, and no fourth.
 */
function tieToSuite(
  command: string,
  port: number,
  suite: ReadonlySet<number>,
): string | undefined {
  if (paypalEmulatorStartPort(command) === port) return `next start -p ${port}`;
  if (isSupportScript(command)) return "a file under e2e/support/";
  const published = cloudflaredPublishedPorts(command).filter((candidate) =>
    suite.has(candidate),
  );
  const first = published[0];
  if (first !== undefined) return `a cloudflared publishing port ${first}`;
  return undefined;
}

/**
 * The refusal, which a developer reads instead of eleven timeouts.
 *
 * Says what happened, what it stopped, and the two things that fix it: free
 * the port, or move the suite off it. No dash anywhere in it, per the house
 * voice rule.
 */
export function refusalMessage(
  foreign: readonly Foreign[],
  base: number,
): string {
  const held = foreign.map((one) => one.port).join(", ");
  const lines = [
    `The e2e suite did not start: something is listening on ${foreign.length === 1 ? "a port" : "ports"} it needs (${held}), and the preflight cannot tie ${foreign.length === 1 ? "it" : "them"} to this suite.`,
    "",
    ...foreign.map(
      (one) => `  port ${one.port}, pid ${one.pid}: ${one.command}`,
    ),
    "",
    'Nothing was killed. The preflight only ever stops a `next start` on one of its own ports, a file under `e2e/support/`, or a cloudflared publishing one of those ports, and the above matches none of them. Starting anyway would have failed on that port with Playwright\'s own "is already used".',
    "",
    `Next step: stop that process yourself (\`kill ${foreign.map((one) => one.pid).join(" ")}\`), or move the whole suite off it with \`E2E_PORT=${base - 100} npm test\`. E2E_PORT shifts every port the suite uses down from the base you give it (e2e/support/ports.ts).`,
  ];
  return lines.join("\n");
}

/**
 * The other refusal: the port belongs to a run that has not finished.
 *
 * Separate copy, because the next step is different. There is nothing wrong
 * to fix here and nothing to kill: either that run finishes, or this one
 * moves off its ports.
 *
 * The last paragraph is for the reader this could be wrong for. "Owned" is
 * decided by the row above the suite's wrappers, and on macOS an orphan has
 * launchd there, so it reads as a leftover. A Linux session has a subreaper
 * that adopts orphans instead, which would make every leftover read as a
 * live run, so the message says what it concluded and how to override it
 * rather than leaving a developer to argue with it.
 */
export function ownedRunMessage(owned: readonly Owned[], base: number): string {
  const lines = [
    `The e2e suite did not start: ${owned.length === 1 ? "a port" : "ports"} it needs ${owned.length === 1 ? "is" : "are"} held by a run that is still going.`,
    "",
    ...owned.map(
      (one) =>
        `  port ${one.port}, pid ${one.pid}: ${one.command}\n` +
        `    owned by pid ${one.ownerPid}: ${one.ownerCommand}`,
    ),
    "",
    "Nothing was killed. Those are this suite's own servers and they are not leftovers: something still owns them, so stopping them would fail somebody else's run and report it as a regression in their branch.",
    "",
    `Next step: wait for that run to finish, or start this one on its own ports with \`E2E_PORT=${base - 100} npm test\`. E2E_PORT shifts every port the suite uses down from the base you give it (e2e/support/ports.ts).`,
    "",
    "If nothing is actually running, read the owner named above. A leftover reaches this check with launchd or nothing above it, which is how macOS reparents an orphan, while a Linux session has a subreaper (`systemd --user`) that adopts orphans itself, so a real leftover there is reported as owned by it. That case is unmeasured in this repository, which runs the suite on macOS today: if the owner above is a session manager rather than a test runner, this refusal is wrong and e2e/support/orphan-reaper.ts is where the owner rule lives.",
  ];
  return lines.join("\n");
}

/** Everything the reaper does to the machine, in one place, so it is fakeable. */
export type ReaperIo = {
  listHolders(ports: readonly number[]): readonly PortHolder[];
  listProcesses(): readonly ProcessRow[];
  /** `process.kill`. Signal 0 is the liveness probe. */
  signal(pid: number, signal: NodeJS.Signals | 0): void;
  sleep(ms: number): void;
  log(line: string): void;
};

/**
 * `lsof -Fpn` output, as pid and port pairs.
 *
 * The machine-readable format emits a process set (`p<pid>`) followed by one
 * file set per open file, and lsof always writes an `f<fd>` row between the
 * two even when only `p` and `n` were asked for, so the current pid carries
 * down to the next `n` line. Addresses come in three shapes, all measured on
 * this suite: `*:3999` from a dual-stack `next start`, `127.0.0.1:3995` from
 * a loopback fake, and `[::1]:3999` from an IPv6-only bind. Parsed here
 * rather than inline because it is the one piece of real IO the fakes cannot
 * stand in for, and a change to the field set would otherwise turn the whole
 * sweep silently empty.
 */
export function parseLsofHolders(output: string): PortHolder[] {
  const holders: PortHolder[] = [];
  let pid: number | undefined;
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
      continue;
    }
    if (!line.startsWith("n") || pid === undefined) continue;
    const port = Number(line.slice(line.lastIndexOf(":") + 1));
    if (Number.isInteger(port)) holders.push({ pid, port });
  }
  return holders;
}

/**
 * `lsof` in machine-readable mode, which is the only way to learn which pid
 * holds a port.
 */
function listHoldersWithLsof(ports: readonly number[]): readonly PortHolder[] {
  if (ports.length === 0) return [];
  let output: string;
  try {
    output = execFileSync(
      "lsof",
      ["-nP", "-sTCP:LISTEN", `-iTCP:${ports.join(",")}`, "-Fpn"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch (error) {
    // Exit 1 is lsof's "nothing matched", which is the good day. A partial
    // match is exit 0 with output, measured with one port of two held.
    if (
      typeof error === "object" &&
      error !== null &&
      "status" in error &&
      error.status === 1
    )
      return [];
    throw new Error(
      "The e2e preflight could not read which processes hold the suite's " +
        "ports, so it cannot clear a previous run's leftovers. `lsof -nP " +
        "-iTCP -sTCP:LISTEN` is what it needs. Install lsof, or stop any " +
        "leftover server yourself before the run.",
      { cause: error },
    );
  }

  return parseLsofHolders(output);
}

/** `ps` over every process: pid, parent, process group, full command line. */
function listProcessesWithPs(): readonly ProcessRow[] {
  let output: string;
  try {
    output = execFileSync("ps", ["-Awwo", "pid=,ppid=,pgid=,command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (error) {
    throw new Error(
      "The e2e preflight could not read the process table, so it cannot " +
        "tell a previous run's leftovers from a run that is still going. " +
        "`ps -Awwo pid=,ppid=,pgid=,command=` is what it needs. Stop any " +
        "leftover server yourself before the run.",
      { cause: error },
    );
  }
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    const [, pid, ppid, pgid, command] = match;
    if (
      pid === undefined ||
      ppid === undefined ||
      pgid === undefined ||
      command === undefined
    )
      continue;
    rows.push({
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      command: command.trimEnd(),
    });
  }
  return rows;
}

/**
 * A synchronous wait, because the preflight runs at config load where nothing
 * can be awaited and every later step depends on the ports being free.
 */
function sleepSync(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

const realIo: ReaperIo = {
  listHolders: listHoldersWithLsof,
  listProcesses: listProcessesWithPs,
  signal: (pid, signal) => {
    process.kill(pid, signal);
  },
  sleep: sleepSync,
  log: (line) => {
    console.log(line);
  },
};

/**
 * Whether a pid is still there, by the signal that sends nothing.
 *
 * EPERM means alive and owned by somebody else, which is the answer that
 * matters: read as dead it would make the reaper skip the SIGKILL and then
 * print that it reaped a server that is still listening, with Playwright's
 * "is already used" one line underneath. Anything other than ESRCH or EPERM
 * is unexpected and is rethrown with its cause rather than swallowed.
 */
function isAlive(io: ReaperIo, pid: number): boolean {
  try {
    io.signal(pid, 0);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw new Error(
      `The e2e preflight could not tell whether pid ${pid} is still running.`,
      { cause: error },
    );
  }
}

/** The `code` of a node system error, for the two the signals really raise. */
function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const { code } = error as { code?: unknown };
    if (typeof code === "string") return code;
  }
  return undefined;
}

/**
 * SIGTERM first, and SIGKILL only for what is still there afterwards.
 *
 * SIGTERM for the same reason `playwright.config.ts` asks for it on shutdown:
 * `next start` flushes its V8 coverage dump on SIGTERM, and a leftover server
 * from an interrupted COVERAGE=1 run is exactly the one that still has a dump
 * to write. A pid that disappears between the two signals is the normal case
 * and is ESRCH; anything else is rethrown with its cause, because a SIGTERM
 * that was refused must not be reported as a reap.
 *
 * `expected` maps a pid to the command line it was attributed by. Up to
 * `graceMs` passes before the SIGKILL, and a pid that died and was reissued
 * inside that window would receive the one signal its target cannot catch
 * with no attribution behind it, so the row is re-read and skipped when the
 * command no longer matches. Omitted for a process GROUP, which has no one
 * command line to check and is this run's own child by construction.
 */
function stopPids(
  io: ReaperIo,
  pids: readonly number[],
  graceMs: number,
  expected?: ReadonlyMap<number, string>,
): void {
  for (const pid of pids) {
    try {
      io.signal(pid, "SIGTERM");
    } catch (error) {
      if (errorCode(error) === "ESRCH") continue;
      throw new Error(
        `The e2e preflight could not stop pid ${pid}, so the port it holds ` +
          `is still held. Stop it yourself, or move the suite with E2E_PORT.`,
        { cause: error },
      );
    }
  }
  let waited = 0;
  while (waited < graceMs && pids.some((pid) => isAlive(io, pid))) {
    io.sleep(100);
    waited += 100;
  }
  const survivors = pids.filter((pid) => isAlive(io, pid));
  if (survivors.length === 0) return;
  const now =
    expected === undefined
      ? undefined
      : new Map(io.listProcesses().map((row) => [row.pid, row.command]));
  for (const pid of survivors) {
    // Pid reuse: alive, but no longer the process that was attributed.
    if (
      expected !== undefined &&
      now !== undefined &&
      now.get(pid) !== expected.get(pid)
    )
      continue;
    try {
      io.signal(pid, "SIGKILL");
    } catch (error) {
      if (errorCode(error) === "ESRCH") continue;
      throw new Error(
        `The e2e preflight could not stop pid ${pid}, so the port it holds ` +
          `is still held. Stop it yourself, or move the suite with E2E_PORT.`,
        { cause: error },
      );
    }
  }
}

/**
 * Clear the suite's leftovers, or refuse the run and say what is in the way.
 *
 * It says so either way, including when it found nothing: silence cannot be
 * told apart from a preflight that did not run at all, which is why
 * clean-tree-reporter prints "working tree unchanged by the run" on its happy
 * path rather than only on its unhappy one.
 *
 * Returns the reaped holders, so a caller (and a test) can see what it did
 * rather than parse what it printed.
 */
export function reapOrphanedSuiteServers(
  io: ReaperIo = realIo,
  graceMs = 5_000,
): readonly Attributed[] {
  const ports = suitePorts();
  const window = `${ports[0]} to ${ports[ports.length - 1]}`;
  const holders = io.listHolders(ports);
  if (holders.length === 0) {
    io.log(`[e2e preflight] no leftover suite servers on ports ${window}`);
    return [];
  }

  const processes = io.listProcesses();
  const { attributed, foreign, owned } = classifyHolders(
    holders,
    processes,
    ports,
    process.pid,
  );

  if (foreign.length > 0)
    throw new Error(refusalMessage(foreign, PORT_MAP.BASE_PORT));
  if (owned.length > 0)
    throw new Error(ownedRunMessage(owned, PORT_MAP.BASE_PORT));
  if (attributed.length === 0) {
    io.log(`[e2e preflight] no leftover suite servers on ports ${window}`);
    return [];
  }

  const pids = [...new Set(attributed.flatMap((one) => one.pids))];
  // Every pid in the kill list, not only the holders: the tied wrappers are
  // in it too, and a pid with no entry here would be skipped by the reuse
  // guard rather than re-checked, which is the opposite of what that guard
  // is for.
  const commandByPid = new Map(processes.map((row) => [row.pid, row.command]));
  const expected = new Map<number, string>();
  for (const pid of pids) {
    const command = commandByPid.get(pid);
    if (command !== undefined) expected.set(pid, command);
  }
  stopPids(io, pids, graceMs, expected);

  io.log(
    `[e2e preflight] reaped ${attributed.length} orphaned suite ` +
      `${attributed.length === 1 ? "process" : "processes"} from an earlier run:`,
  );
  for (const one of attributed) {
    io.log(
      `[e2e preflight]   port ${one.port}, pid ${one.pid}: ${one.command} (${one.tie})`,
    );
  }
  return attributed;
}

/**
 * The process groups this run started and nothing else: a direct child that
 * leads its own group is a `webServer` Playwright detached. Our own group is
 * excluded by name as well as by that test, because it holds this process and
 * every test worker.
 */
export function ownWebServerGroups(
  processes: readonly ProcessRow[],
  selfPid: number,
  selfPgid: number,
): readonly number[] {
  return processes
    .filter(
      (row) =>
        row.ppid === selfPid && row.pgid === row.pid && row.pgid !== selfPgid,
    )
    .map((row) => row.pgid);
}

let handlersInstalled = false;

/**
 * Stop this run's web servers on the signals Playwright does not handle.
 *
 * SIGTERM and SIGHUP only, which is measured rather than reasoned. A run
 * interrupted mid-boot with eleven servers up, this handler removed:
 *
 *   SIGINT   exit 130, nothing left listening. `SigIntWatcher` covers the
 *            whole task list, so Ctrl-C already runs the plugin teardowns,
 *            and a second handler here would suppress node's default action
 *            and fight the graceful stop that flushes coverage.
 *   SIGTERM  nine servers and their shells left alive at PPID 1.
 *   SIGKILL  unhandleable from inside, which is what the preflight is for.
 *
 * With it: SIGTERM exits 143 and SIGHUP exits 129, both leaving nothing
 * listening in the window.
 *
 * The group, not the pid: each server is the leader of its own group
 * (`detached: true`), so `kill(-pgid)` is what reaches the `npm exec` shell,
 * the `next-server` under it and anything either of them spawned. It is the
 * same signal and the same group Playwright's own teardown uses.
 */
export function installInterruptCleanup(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;
  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      const code = signal === "SIGHUP" ? 129 : 143;
      try {
        const processes = realIo.listProcesses();
        const self = processes.find((row) => row.pid === process.pid);
        const groups = ownWebServerGroups(
          processes,
          process.pid,
          self?.pgid ?? process.pid,
        );
        if (groups.length > 0) {
          console.log(
            `[e2e preflight] ${signal}: stopping ${groups.length} web ` +
              `${groups.length === 1 ? "server" : "servers"} this run started.`,
          );
          stopPids(
            realIo,
            groups.map((pgid) => -pgid),
            10_000,
          );
        }
      } catch (error) {
        // Exiting either way, so this is the only place the failure can be
        // said: without it the run exits 143 with nothing to explain the
        // servers it left behind, which is the state the next preflight then
        // has to account for.
        console.error(
          `[e2e preflight] ${signal}: could not stop this run's web servers.`,
          error,
          error instanceof Error && error.cause !== undefined
            ? error.cause
            : "",
        );
      } finally {
        process.exit(code);
      }
    });
  }
}

/**
 * The preflight, hung off the one hook that runs before a server boots.
 *
 * Listed first in `playwright.config.ts`'s reporter arrays so the ports are
 * clear, and the dying servers have finished writing, before
 * clean-tree-reporter's constructor records the working tree.
 */
class OrphanReaper implements Reporter {
  constructor() {
    // `--list` loads every spec and starts nothing: its task list holds no
    // plugin setup at all (runner/index.js, `runAllTestsWithConfig`), so
    // there is no port to clear and a refusal there would stop a run that
    // never needed one.
    if (process.argv.includes("--list")) return;
    reapOrphanedSuiteServers();
    installInterruptCleanup();
  }
}

export default OrphanReaper;
