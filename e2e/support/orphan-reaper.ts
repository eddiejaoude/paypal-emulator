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
 *     publishing a port in the map. The tie is checked on the holder AND on
 *     its ancestors, because the process that actually holds the port is
 *     `next-server (v16.3.4)` — Next rewrites the title — whose parent is the
 *     `npm exec next start -p <port>` the config asked for.
 *   • Never a process this run started: a holder that is a descendant of the
 *     current process is this run's own server, and reuseExistingServer is
 *     Playwright's decision to make, not ours.
 *   • cloudflared is named in #450's acceptance criteria, and its rule is the
 *     narrow one on purpose: the suite cannot spawn one at all (every server
 *     is pointed at a missing binary, e2e/support/cloudflared.ts) and a
 *     Studio-spawned tunnel publishes `DEFAULT_PORT` (lib/env.ts), which is
 *     2999 and never a suite port. So the only cloudflared this can reap is
 *     one holding a suite port AND publishing one, and the tunnel a developer
 *     started deliberately over `npm run dev` survives by construction.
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

export type Sweep = {
  readonly attributed: readonly Attributed[];
  readonly foreign: readonly Foreign[];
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
export function studioStartPort(command: string): number | undefined {
  const match = /\bnext start\b.*?(?:--port|-p)[= ]?(\d{2,5})\b/.exec(command);
  const port = match?.[1];
  return port === undefined ? undefined : Number(port);
}

/** A command line that runs a file under `e2e/support/`: the suite's fakes. */
export function isSupportScript(command: string): boolean {
  return /(?:^|[\s"'/])e2e\/support\/[\w.-]+\.(?:mjs|cjs|js|ts)\b/.test(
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
 * The holder and its nearest ancestors, children first, stopping at pid 1.
 *
 * Four deep, because that is the measured distance from the process that
 * holds the port to the command that named it: `next-server (v16.3.4)` is the
 * listener, its parent is `npm exec next start -p <port>`, and Playwright
 * wraps that in one `sh -c`. Walking further would start reading the shell,
 * the editor or the agent that happened to launch the run, and none of those
 * is the suite. Cycle-guarded: a `ps` snapshot is not a tree anyone promised.
 */
function lineage(
  pid: number,
  byPid: ReadonlyMap<number, ProcessRow>,
): ProcessRow[] {
  const chain: ProcessRow[] = [];
  const seen = new Set<number>();
  let current = byPid.get(pid);
  while (
    current !== undefined &&
    current.pid > 1 &&
    !seen.has(current.pid) &&
    chain.length < 4
  ) {
    seen.add(current.pid);
    chain.push(current);
    current = byPid.get(current.ppid);
  }
  return chain;
}

/**
 * Split the processes holding suite ports into the ones the suite may kill and
 * the ones it must only name.
 *
 * A holder with no `ps` row was already exiting when the two snapshots were
 * taken: it holds nothing by the time anyone acts on it, so it is neither.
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
    // This run's own server. Playwright's reuseExistingServer decides here.
    if (chain.some((row) => row.pid === selfPid)) continue;

    // The tie can sit on the holder or on an ancestor, because the process
    // that holds the port is `next-server (v16.3.4)`: Next rewrites the
    // title, so only its parent still says which port was asked for. The
    // kill list stops at the row that matched, so nothing above the suite's
    // own command is ever signalled.
    const pids: number[] = [];
    let tie: string | undefined;
    for (const row of chain) {
      pids.push(row.pid);
      tie = tieToSuite(row.command, holder.port, suite);
      if (tie !== undefined) break;
    }

    if (tie === undefined) {
      foreign.push({
        port: holder.port,
        pid: holderRow.pid,
        command: holderRow.command,
      });
      continue;
    }
    attributed.push({
      port: holder.port,
      pid: holderRow.pid,
      command: holderRow.command,
      tie,
      pids,
    });
  }

  return { attributed, foreign };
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
  if (studioStartPort(command) === port) return `next start -p ${port}`;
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
 * `lsof` in machine-readable mode, which is the only way to learn which pid
 * holds a port. `-F pn` prints `p<pid>` then `n<address>` per file, so the
 * current pid carries down to the next `n` line.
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
    // Exit 1 is lsof's "nothing matched", which is the good day.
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

/** `ps` over every process: pid, parent, process group, full command line. */
function listProcessesWithPs(): readonly ProcessRow[] {
  const output = execFileSync("ps", ["-Awwo", "pid=,ppid=,pgid=,command="], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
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

function isAlive(io: ReaperIo, pid: number): boolean {
  try {
    io.signal(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * SIGTERM first, and SIGKILL only for what is still there afterwards.
 *
 * SIGTERM for the same reason `playwright.config.ts` asks for it on shutdown:
 * `next start` flushes its V8 coverage dump on SIGTERM, and a leftover server
 * from an interrupted COVERAGE=1 run is exactly the one that still has a dump
 * to write. A pid that disappears between the two signals is the normal case,
 * not an error.
 */
function stopPids(
  io: ReaperIo,
  pids: readonly number[],
  graceMs: number,
): void {
  for (const pid of pids) {
    try {
      io.signal(pid, "SIGTERM");
    } catch {
      // Already gone between discovery and the kill.
    }
  }
  let waited = 0;
  while (waited < graceMs && pids.some((pid) => isAlive(io, pid))) {
    io.sleep(100);
    waited += 100;
  }
  for (const pid of pids) {
    if (!isAlive(io, pid)) continue;
    try {
      io.signal(pid, "SIGKILL");
    } catch {
      // Same race, one signal later.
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

  const { attributed, foreign } = classifyHolders(
    holders,
    io.listProcesses(),
    ports,
    process.pid,
  );

  if (foreign.length > 0)
    throw new Error(refusalMessage(foreign, PORT_MAP.BASE_PORT));
  if (attributed.length === 0) {
    io.log(`[e2e preflight] no leftover suite servers on ports ${window}`);
    return [];
  }

  const pids = [...new Set(attributed.flatMap((one) => one.pids))];
  stopPids(io, pids, graceMs);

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
