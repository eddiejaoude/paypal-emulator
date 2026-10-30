/**
 * The preflight reaper's decisions: which ports it looks at, what it is
 * allowed to kill, what it must only name, and what it stops when a run is
 * interrupted (#450, e2e/support/orphan-reaper.ts).
 *
 * Decisions, not plumbing. Each `it` below is a rule the reaper would break
 * silently and expensively:
 *
 *   • a port missing from the sweep leaves the suite failing on it, which is
 *     the state #450 was filed about (eighteen `next start` processes and
 *     five support fakes, and a Playwright refusal that read as a branch
 *     regression);
 *   • a tie that is too loose kills a developer's own process on a suite
 *     port, which is the one cost option 3 was accepted with;
 *   • a tie that is too tight kills nothing, because the process that holds
 *     the port is `next-server (v16.3.4)` and only its parent still says
 *     which port was asked for;
 *   • a refusal that does not name the port, the PID and the command line is
 *     the paragraph-of-explanation problem the issue exists to remove.
 *
 * The process-level halves (real orphans, a real interrupt, a real cloudflared
 * stand-in) are in the pull request's evidence: a unit test cannot prove a
 * SIGTERM reached a process group.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyHolders,
  cloudflaredPublishedPorts,
  installInterruptCleanup,
  isSupportScript,
  ownedRunMessage,
  ownWebServerGroups,
  parseLsofHolders,
  reapOrphanedSuiteServers,
  refusalMessage,
  suitePorts,
} from "../../e2e/support/orphan-reaper";
import type {
  PortHolder,
  ProcessRow,
  ReaperIo,
} from "../../e2e/support/orphan-reaper";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** The port map as a fresh module sees it under one E2E_PORT. */
async function portsFor(base: string | undefined) {
  vi.stubEnv("E2E_PORT", base);
  // Dynamic import: ports.ts computes the whole map at module scope from the
  // environment, so a second answer needs a second evaluation.
  vi.resetModules();
  const reaper = await import("../../e2e/support/orphan-reaper");
  return reaper.suitePorts();
}

function row(
  pid: number,
  ppid: number,
  command: string,
  pgid = pid,
): ProcessRow {
  return { pid, ppid, pgid, command };
}

/** The error `process.kill` really raises, which the reaper branches on. */
function systemError(code: string): Error {
  return Object.assign(new Error(code.toLowerCase()), { code });
}

/** An `io` that records every signal instead of sending it. */
function fakeIo(
  holders: readonly PortHolder[],
  processes: readonly ProcessRow[],
  options: {
    readonly immortal?: readonly number[];
    /** Pids that answer EPERM: alive, and owned by somebody else. */
    readonly forbidden?: readonly number[];
    /** Rows `listProcesses` returns after the first call, for pid reuse. */
    readonly rowsAfterGrace?: readonly ProcessRow[];
  } = {},
): ReaperIo & {
  readonly signals: [number, NodeJS.Signals | 0][];
  readonly lines: string[];
  readonly sleeps: number[];
} {
  const signals: [number, NodeJS.Signals | 0][] = [];
  const lines: string[] = [];
  const sleeps: number[] = [];
  const dead = new Set<number>();
  let reads = 0;
  return {
    signals,
    lines,
    sleeps,
    listHolders: () => holders,
    listProcesses: () => {
      reads += 1;
      return reads > 1 && options.rowsAfterGrace !== undefined
        ? options.rowsAfterGrace
        : processes;
    },
    signal: (pid, signal) => {
      signals.push([pid, signal]);
      if (options.forbidden?.includes(pid)) throw systemError("EPERM");
      if (signal === 0) {
        if (dead.has(pid)) throw systemError("ESRCH");
        return;
      }
      if (signal === "SIGTERM" && !options.immortal?.includes(pid))
        dead.add(pid);
    },
    sleep: (ms) => {
      sleeps.push(ms);
    },
    log: (line) => {
      lines.push(line);
    },
  };
}

describe("the ports the reaper sweeps", () => {
  it("includes every port the map exports, not a copy of some of them", async () => {
    const ports = await portsFor("3999");
    const map = await import("../../e2e/support/ports");
    // Named rather than recomputed from the same expression the reaper uses:
    // the newest ports and the one nothing ever binds are the ones a
    // hand-written list forgets, and a sweep that misses one leaves the run
    // failing on it.
    expect(ports).toContain(map.BASE_PORT);
    expect(ports).toContain(map.SINK_PORT);
    expect(ports).toContain(map.FAKE_PAYPAL_PORT);
    expect(ports).toContain(map.SETUP_PORT);
    expect(ports).toContain(map.SETUP_FAKE_PAYPAL_PORT);
    expect(ports).toContain(map.DEAD_FORWARD_PORT);
    expect(ports).toContain(map.CASSETTE_REPLAY_PORT);
    expect(ports).toContain(map.SWITCH_FAKE_PAYPAL_PORT);
    expect(ports).toContain(map.LOGIN_CALLBACK_PORT);
  });

  it("holds no duplicate and no URL, and is sorted", async () => {
    const ports = await portsFor("3999");
    expect(ports).toEqual([...new Set(ports)].sort((a, b) => a - b));
    expect(ports.every((port) => Number.isInteger(port))).toBe(true);
  });

  it("follows E2E_PORT, so two bases share no port", async () => {
    const mine = await portsFor("3699");
    const theirs = await portsFor("3799");
    expect(mine).toContain(3699);
    expect(mine).toContain(3682);
    expect(theirs).toContain(3799);
    expect(mine.filter((port) => theirs.includes(port))).toEqual([]);
  });

  it("skips a fetch-blocked port the way the map does (E2E_PORT=4199)", async () => {
    // 4190 is ManageSieve, which `fetch` refuses outright: ports.ts steps over
    // it, so the reaper must sweep 4189 and must not claim 4190 is the
    // suite's.
    const ports = await portsFor("4199");
    expect(ports).not.toContain(4190);
    expect(ports).toContain(4189);
    expect(ports).toContain(4199);
  });
});

describe("what the reaper may kill", () => {
  const ports = [3695, 3697, 3699];

  it("attributes the port holder through the parent that named the port", () => {
    // Measured shape: Next rewrites the process title, so the listener says
    // nothing and its parent says everything.
    const sweep = classifyHolders(
      [{ pid: 28063, port: 3699 }],
      [
        row(28063, 28045, "next-server (v16.3.4)"),
        row(28045, 1, "npm exec next start -p 3699"),
      ],
      ports,
      999999,
    );
    expect(sweep.foreign).toEqual([]);
    expect(sweep.attributed).toEqual([
      {
        port: 3699,
        pid: 28063,
        command: "next-server (v16.3.4)",
        tie: "next start -p 3699",
        pids: [28063, 28045],
      },
    ]);
  });

  it("refuses a next start that named a different port", () => {
    const sweep = classifyHolders(
      [{ pid: 40, port: 3699 }],
      [row(40, 39, "next-server (v16.3.4)"), row(39, 1, "next start -p 3000")],
      ports,
      999999,
    );
    expect(sweep.attributed).toEqual([]);
    expect(sweep.foreign).toEqual([
      { port: 3699, pid: 40, command: "next-server (v16.3.4)" },
    ]);
  });

  it("attributes a support fake, which holds its port with no port in its argv", () => {
    const sweep = classifyHolders(
      [{ pid: 51, port: 3695 }],
      [row(51, 1, "node e2e/support/forward-sink.mjs")],
      ports,
      999999,
    );
    expect(sweep.attributed.map((one) => one.tie)).toEqual([
      "a file under e2e/support/",
    ]);
    expect(sweep.attributed.map((one) => one.pids)).toEqual([[51]]);
  });

  it("attributes a cloudflared only when it publishes a suite port", () => {
    const suite = classifyHolders(
      [{ pid: 61, port: 3697 }],
      [row(61, 1, "/opt/cloudflared tunnel --url http://127.0.0.1:3699")],
      ports,
      999999,
    );
    expect(suite.attributed.map((one) => one.tie)).toEqual([
      "a cloudflared publishing port 3699",
    ]);

    // The developer's own tunnel: lib/tunnel.ts publishes the port PayPal Emulator is
    // bound to, 2999 under `npm run dev`. It must survive, and the run must
    // stop instead.
    const developers = classifyHolders(
      [{ pid: 62, port: 3697 }],
      [row(62, 1, "/opt/cloudflared tunnel --url http://127.0.0.1:2999")],
      ports,
      999999,
    );
    expect(developers.attributed).toEqual([]);
    expect(developers.foreign.map((one) => one.pid)).toEqual([62]);
  });

  it("reads no port out of a command that is not cloudflared", () => {
    expect(
      cloudflaredPublishedPorts("curl --url http://127.0.0.1:3699"),
    ).toEqual([]);
    expect(
      cloudflaredPublishedPorts("cloudflared tunnel --url http://x:3699"),
    ).toEqual([3699]);
  });

  it("never touches this run's own server", () => {
    const sweep = classifyHolders(
      [{ pid: 70, port: 3699 }],
      [
        row(70, 69, "next-server (v16.3.4)"),
        row(69, process.pid, "npm exec next start -p 3699"),
        row(process.pid, 1, "node cli.js test"),
      ],
      ports,
      process.pid,
    );
    expect(sweep).toEqual({ attributed: [], foreign: [], owned: [] });
  });

  it("ignores a port whose holder has already gone", () => {
    // lsof and ps are two snapshots: a process that exited in between holds
    // nothing by the time anyone acts on it, so it is neither reaped nor
    // grounds for stopping the run.
    const sweep = classifyHolders(
      [{ pid: 80, port: 3699 }],
      [row(1234, 1, "node e2e/support/fake-paypal.mjs")],
      ports,
      999999,
    );
    expect(sweep).toEqual({ attributed: [], foreign: [], owned: [] });
  });

  it("counts one server holding one port once, however many addresses lsof lists", () => {
    // A `localhost` bind answers on 127.0.0.1 and ::1, and lsof prints a row
    // per address. Two rows must not read as two processes reaped.
    const sweep = classifyHolders(
      [
        { pid: 85, port: 3695 },
        { pid: 85, port: 3695 },
      ],
      [row(85, 1, "node e2e/support/forward-sink.mjs")],
      ports,
      999999,
    );
    expect(sweep.attributed).toHaveLength(1);
  });

  it("ignores a port outside the derived map", () => {
    const sweep = classifyHolders(
      [{ pid: 90, port: 3799 }],
      [row(90, 1, "node e2e/support/forward-sink.mjs")],
      ports,
      999999,
    );
    expect(sweep).toEqual({ attributed: [], foreign: [], owned: [] });
  });

  it("accepts only the next start tie above the holder", () => {
    // The walk exists because the listener's title says nothing and its
    // parent names the port. Every other tie describes the process that is
    // executing, so an unrelated chain with a suite command four rows up is
    // not the suite's.
    const sweep = classifyHolders(
      [{ pid: 100, port: 3699 }],
      [
        row(100, 101, "next-server (v16.3.4)"),
        row(101, 102, "node something"),
        row(102, 103, "node something else"),
        row(103, 104, "node one more"),
        row(104, 1, "npm exec next start -p 3699"),
      ],
      ports,
      999999,
    );
    expect(sweep.attributed).toEqual([]);
    expect(sweep.foreign.map((one) => one.pid)).toEqual([100]);
  });

  it("never kills a live run's servers, and names the run that owns them", () => {
    // Measured on this machine with six workers on one board: a second
    // runner's server ties at the `npm exec` row exactly as an orphan does,
    // and nothing below the owner tells them apart. Killing it would fail
    // somebody else's gate and read as a regression in their branch, which
    // is the whole failure this issue is about, one machine over.
    const sweep = classifyHolders(
      [{ pid: 34069, port: 3699 }],
      [
        row(34069, 34033, "next-server (v16.3.4)"),
        row(34033, 34030, "npm exec next start -p 3699"),
        row(34030, 33998, "/bin/sh -c npx next start -p 3699"),
        row(33998, 500, "node node_modules/.bin/playwright test"),
        row(500, 1, "zsh"),
      ],
      ports,
      999999,
    );
    expect(sweep.attributed).toEqual([]);
    expect(sweep.foreign).toEqual([]);
    expect(sweep.owned).toEqual([
      {
        port: 3699,
        pid: 34069,
        command: "next-server (v16.3.4)",
        ownerPid: 33998,
        ownerCommand: "node node_modules/.bin/playwright test",
      },
    ]);
  });

  it("reaps a leftover whose owner is gone, and one whose parent left no row", () => {
    const orphaned = classifyHolders(
      [{ pid: 200, port: 3699 }],
      [
        row(200, 201, "next-server (v16.3.4)"),
        row(201, 1, "npm exec next start -p 3699"),
      ],
      ports,
      999999,
    );
    expect(orphaned.owned).toEqual([]);
    expect(orphaned.attributed.map((one) => one.pids)).toEqual([[200, 201]]);

    // The wrapper's parent died between the two snapshots: nothing owns it.
    const reparenting = classifyHolders(
      [{ pid: 210, port: 3699 }],
      [
        row(210, 211, "next-server (v16.3.4)"),
        row(211, 9999, "npm exec next start -p 3699"),
      ],
      ports,
      999999,
    );
    expect(reparenting.attributed.map((one) => one.pids)).toEqual([[210, 211]]);
  });

  it("never attributes a holder to an editor that merely has a support file open", () => {
    // `nvim e2e/support/orphan-reaper.ts` with a terminal under it used to
    // tie at depth 3 and put the editor in the kill list.
    const sweep = classifyHolders(
      [{ pid: 300, port: 3699 }],
      [
        row(300, 301, "python3 -m http.server 3699"),
        row(301, 302, "/bin/zsh -i"),
        row(302, 1, "nvim e2e/support/orphan-reaper.ts"),
      ],
      ports,
      999999,
    );
    expect(sweep.attributed).toEqual([]);
    expect(sweep.owned).toEqual([]);
    expect(sweep.foreign).toEqual([
      { port: 3699, pid: 300, command: "python3 -m http.server 3699" },
    ]);
  });

  it("matches a support script only when it is the executing process", () => {
    expect(isSupportScript("node e2e/support/fake-paypal.mjs")).toBe(true);
    expect(
      isSupportScript("/usr/bin/node --enable-source-maps e2e/support/x.mjs"),
    ).toBe(true);
    expect(isSupportScript("nvim e2e/support/orphan-reaper.ts")).toBe(false);
    expect(isSupportScript("code -g e2e/support/ports.ts:12")).toBe(false);
    expect(isSupportScript("tail -f logs/e2e/support/fake-paypal.mjs")).toBe(
      false,
    );
  });

  it("attributes every port when a whole previous run is still up", () => {
    const all = suitePorts();
    const holders = all.map((port, index) => ({ pid: 1000 + index, port }));
    const processes = all.map((port, index) =>
      row(1000 + index, 1, `npm exec next start -p ${port}`),
    );
    const sweep = classifyHolders(holders, processes, all, 999999);
    expect(sweep.foreign).toEqual([]);
    expect(sweep.attributed).toHaveLength(all.length);
  });
});

describe("what the reaper does about it", () => {
  it("signals nothing when no port is held, and still says the sweep ran", () => {
    // A silent preflight cannot be told apart from one that did not run, and
    // "reaped nothing on a clean window" is the answer a reader needs.
    const io = fakeIo([], []);
    expect(reapOrphanedSuiteServers(io)).toEqual([]);
    expect(io.signals).toEqual([]);
    const ports = suitePorts();
    expect(io.lines).toEqual([
      `[e2e preflight] no leftover suite servers on ports ${ports[0]} to ${ports[ports.length - 1]}`,
    ]);
  });

  it("stops one orphan with SIGTERM and names what it reaped", () => {
    const port = suitePorts()[0] ?? 0;
    const io = fakeIo(
      [{ pid: 200, port }],
      [row(200, 1, "node e2e/support/fake-paypal.mjs")],
    );
    const reaped = reapOrphanedSuiteServers(io, 1_000);
    expect(reaped.map((one) => one.pid)).toEqual([200]);
    expect(io.signals.at(0)).toEqual([200, "SIGTERM"]);
    // It stopped on SIGTERM, so nothing is escalated: `next start` needs that
    // signal to flush its coverage dump, and SIGKILL would lose it.
    expect(io.signals.filter(([, signal]) => signal === "SIGKILL")).toEqual([]);
    expect(io.lines.join("\n")).toContain(
      `port ${port}, pid 200: node e2e/support/fake-paypal.mjs`,
    );
  });

  it("escalates to SIGKILL for a process that ignores SIGTERM, and gives up waiting", () => {
    const port = suitePorts()[1] ?? 0;
    const io = fakeIo(
      [{ pid: 300, port }],
      [row(300, 1, "node e2e/support/forward-sink.mjs")],
      { immortal: [300] },
    );
    reapOrphanedSuiteServers(io, 300);
    expect(io.signals.at(0)).toEqual([300, "SIGTERM"]);
    expect(io.signals.at(-1)).toEqual([300, "SIGKILL"]);
    // Bounded: it waits the grace and no longer.
    expect(io.sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(300);
  });

  it("survives a pid that disappears between discovery and the kill", () => {
    const port = suitePorts()[2] ?? 0;
    const io = fakeIo(
      [{ pid: 400, port }],
      [row(400, 1, "node e2e/support/fake-paypal.mjs")],
    );
    const gone = new Set([400]);
    const io2: ReaperIo = {
      ...io,
      signal: (pid, signal) => {
        io.signals.push([pid, signal]);
        if (gone.has(pid)) throw systemError("ESRCH");
      },
    };
    expect(() => reapOrphanedSuiteServers(io2, 200)).not.toThrow();
    // Reported, because it was holding the port when the sweep looked.
    expect(io.lines.join("\n")).toContain("pid 400");
  });

  it("never reports a reap for a process it was refused permission to signal", () => {
    // EPERM means alive and owned by another user. Read as dead, the reaper
    // would print that it cleared a port that is still held, with
    // Playwright's "is already used" on the next line.
    const port = suitePorts()[3] ?? 0;
    const io = fakeIo(
      [{ pid: 600, port }],
      [row(600, 1, "node e2e/support/fake-paypal.mjs")],
      { forbidden: [600] },
    );
    expect(() => reapOrphanedSuiteServers(io, 200)).toThrow(/could not stop/);
    expect(io.lines.join("\n")).not.toContain("reaped");
  });

  it("does not SIGKILL a pid the system reissued during the grace", () => {
    // Alive after the grace, but no longer the process that was attributed:
    // SIGKILL is the one signal a target cannot catch, so it never goes to a
    // command nothing tied to the suite.
    const port = suitePorts()[4] ?? 0;
    const io = fakeIo(
      [{ pid: 700, port }],
      [row(700, 1, "node e2e/support/fake-paypal.mjs")],
      {
        immortal: [700],
        rowsAfterGrace: [row(700, 1, "vim notes.md")],
      },
    );
    reapOrphanedSuiteServers(io, 200);
    expect(io.signals.at(0)).toEqual([700, "SIGTERM"]);
    expect(io.signals.filter(([, signal]) => signal === "SIGKILL")).toEqual([]);
  });

  it("escalates a tied wrapper that ignores SIGTERM, not only the holder", () => {
    // The kill list is the holder AND the wrappers that named the port, so
    // the reuse guard has to know every one of their command lines. Carrying
    // only the holder's would skip each wrapper unconditionally, which reads
    // as "re-checked" and behaves as "never escalated".
    const port = suitePorts()[6] ?? 0;
    const io = fakeIo(
      [{ pid: 900, port }],
      [
        row(900, 901, "next-server (v16.3.4)"),
        row(901, 1, `npm exec next start -p ${port}`),
      ],
      { immortal: [900, 901] },
    );
    reapOrphanedSuiteServers(io, 200);
    expect(
      io.signals
        .filter(([, signal]) => signal === "SIGKILL")
        .map(([pid]) => pid),
    ).toEqual([900, 901]);
  });

  it("refuses the run before signaling anything when one holder is foreign", () => {
    const [first, second] = suitePorts();
    const io = fakeIo(
      [
        { pid: 500, port: first ?? 0 },
        { pid: 501, port: second ?? 0 },
      ],
      [
        row(500, 1, "node e2e/support/fake-paypal.mjs"),
        row(501, 1, "python3 -m http.server"),
      ],
    );
    expect(() => reapOrphanedSuiteServers(io)).toThrow(/did not start/);
    // The attributable orphan is not killed either: one unknown holder means
    // the developer decides, not the reaper.
    expect(io.signals).toEqual([]);
  });

  it("refuses without signaling when a live run owns the port", () => {
    const port = suitePorts()[5] ?? 0;
    const io = fakeIo(
      [{ pid: 800, port }],
      [
        row(800, 801, "next-server (v16.3.4)"),
        row(801, 802, `npm exec next start -p ${port}`),
        row(802, 803, "node node_modules/.bin/playwright test"),
        row(803, 1, "zsh"),
      ],
    );
    expect(() => reapOrphanedSuiteServers(io)).toThrow(/still going/);
    expect(io.signals).toEqual([]);
  });
});

describe("the refusal a developer reads", () => {
  const message = refusalMessage(
    [{ port: 3697, pid: 41234, command: "python3 -m http.server 3697" }],
    3699,
  );

  it("names the port, the pid and the command line", () => {
    expect(message).toContain("3697");
    expect(message).toContain("41234");
    expect(message).toContain("python3 -m http.server 3697");
  });

  it("gives both next steps, one of them a command that works", () => {
    expect(message).toContain("kill 41234");
    expect(message).toContain("E2E_PORT=3599");
  });

  it("says nothing was killed, because that is the promise", () => {
    expect(message).toContain("Nothing was killed");
  });

  it("carries no dash as punctuation, per the house voice rule", () => {
    expect(message).not.toMatch(/[\u2013\u2014]/);
  });
});

describe("the other refusal, when a run still owns the port", () => {
  const message = ownedRunMessage(
    [
      {
        port: 3999,
        pid: 34069,
        command: "next-server (v16.3.4)",
        ownerPid: 33998,
        ownerCommand: "node node_modules/.bin/playwright test",
      },
    ],
    3999,
  );

  it("names the port, the holder and the run that owns it", () => {
    expect(message).toContain("port 3999");
    expect(message).toContain("pid 34069");
    expect(message).toContain("owned by pid 33998");
    expect(message).toContain("node node_modules/.bin/playwright test");
  });

  it("offers waiting or a window of its own, and never a kill", () => {
    expect(message).toContain("wait for that run to finish");
    expect(message).toContain("E2E_PORT=3899");
    expect(message).not.toContain("kill ");
  });

  it("carries no dash as punctuation, per the house voice rule", () => {
    expect(message).not.toMatch(/[\u2013\u2014]/);
  });
});

describe("reading lsof's machine format", () => {
  it("takes a pid and a port from each address shape lsof writes", () => {
    // Measured on this suite: a dual-stack `next start` writes `*:3999`, a
    // loopback fake writes `127.0.0.1:3995`, an IPv6-only bind writes
    // `[::1]:3999`, and lsof puts an `f<fd>` row between `p` and `n` even
    // when only those two fields were asked for.
    expect(
      parseLsofHolders(
        [
          "p34069",
          "f12",
          "n*:3999",
          "p34083",
          "f12",
          "n127.0.0.1:3995",
          "p34090",
          "f13",
          "n[::1]:3999",
          "",
        ].join("\n"),
      ),
    ).toEqual([
      { pid: 34069, port: 3999 },
      { pid: 34083, port: 3995 },
      { pid: 34090, port: 3999 },
    ]);
  });

  it("reads nothing out of empty output or a row it does not know", () => {
    expect(parseLsofHolders("")).toEqual([]);
    expect(parseLsofHolders("cUNKNOWN\nf12\n")).toEqual([]);
    // An `n` row with no `p` row before it belongs to no process.
    expect(parseLsofHolders("n*:3999\n")).toEqual([]);
  });
});

describe("what an interrupted run stops", () => {
  const self = 900;
  const ourGroup = 800;

  it("stops the web server groups this run leads", () => {
    expect(
      ownWebServerGroups(
        [
          row(self, 1, "node cli.js test", ourGroup),
          // Two detached webServer shells: each leads its own group.
          row(910, self, "/bin/sh -c npx next start -p 3699", 910),
          row(920, self, "/bin/sh -c node e2e/support/fake-paypal.mjs", 920),
        ],
        self,
        ourGroup,
      ),
    ).toEqual([910, 920]);
  });

  it("never signals our own group, which holds this process and the workers", () => {
    expect(
      ownWebServerGroups(
        [
          row(self, 1, "node cli.js test", ourGroup),
          // A test worker: forked, so it shares our group.
          row(930, self, "node workerProcessEntry.js", ourGroup),
          // Not a group leader, so not something Playwright detached.
          row(940, self, "node helper.js", 910),
        ],
        self,
        ourGroup,
      ),
    ).toEqual([]);
  });

  it("handles SIGTERM and SIGHUP, and leaves SIGINT to Playwright's own watcher", () => {
    const before = {
      SIGTERM: process.listenerCount("SIGTERM"),
      SIGHUP: process.listenerCount("SIGHUP"),
      SIGINT: process.listenerCount("SIGINT"),
    };
    try {
      installInterruptCleanup();
      installInterruptCleanup();
      expect(process.listenerCount("SIGTERM")).toBe(before.SIGTERM + 1);
      expect(process.listenerCount("SIGHUP")).toBe(before.SIGHUP + 1);
      expect(process.listenerCount("SIGINT")).toBe(before.SIGINT);
    } finally {
      for (const signal of ["SIGTERM", "SIGHUP"] as const)
        for (const listener of process.listeners(signal).slice(before[signal]))
          process.off(signal, listener);
    }
  });
});
