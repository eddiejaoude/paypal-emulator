/**
 * A Node preload that refuses every outbound TCP connection to an address
 * that is not loopback, so the e2e run proves the sign-in works with the
 * network switched off: the example and PayPal Emulator both run under it
 * (playwright.config.ts passes it in NODE_OPTIONS as `--import`, which every
 * child process Next starts inherits).
 *
 *   NODE_OPTIONS="--import file:///…/tests/support/loopback-only.mjs"
 *
 * It wraps `net.Socket.prototype.connect`, the one method every TCP client in
 * Node goes through: `net.connect`, `tls.connect` (a TLSSocket is a Socket),
 * `http` and `https` agents, and `fetch`, whose bundled undici dials through
 * `net.connect` and `tls.connect`. A refused connection fails the way an
 * unplugged network does, with an error event on the socket, and the refused
 * host is printed to stderr so the server log says what was attempted.
 *
 * Unix domain sockets and named pipes stay open: they never leave the
 * machine.
 */
import net from "node:net";

/** Hostnames that name this machine. */
const LOOPBACK_NAMES = new Set(["localhost"]);

/**
 * @param {string} host
 * @returns {boolean} whether `host` is a loopback name or address
 */
export function isLoopbackHost(host) {
  const bare =
    host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const lower = bare.toLowerCase();
  if (LOOPBACK_NAMES.has(lower)) return true;
  if (net.isIPv4(lower)) return lower.startsWith("127.");
  if (net.isIPv6(lower)) {
    return lower === "::1" || /^::ffff:127\.\d+\.\d+\.\d+$/.test(lower);
  }
  return false;
}

/**
 * Where a `connect` call is going, from any of its documented shapes:
 * `(options[, listener])`, `(path[, listener])`, `(port[, host][, listener])`,
 * or the normalized `[options, listener]` array `net.connect` passes in.
 *
 * @param {unknown[]} args
 * @returns {{ kind: "ipc" } | { kind: "tcp"; host: string }}
 */
export function connectTarget(args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof first === "object" && first !== null) {
    if ("path" in first && typeof first.path === "string") {
      return { kind: "ipc" };
    }
    const host =
      "host" in first && typeof first.host === "string" ? first.host : "";
    return { kind: "tcp", host: host || "localhost" };
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) {
    return { kind: "ipc" };
  }
  const host = typeof args[1] === "string" ? args[1] : "";
  return { kind: "tcp", host: host || "localhost" };
}

const originalConnect = net.Socket.prototype.connect;

/**
 * @this {import("node:net").Socket}
 * @param {unknown[]} args
 */
function loopbackOnlyConnect(...args) {
  const target = connectTarget(args);
  if (target.kind === "tcp" && !isLoopbackHost(target.host)) {
    const error = Object.assign(
      new Error(
        `loopback-only: refused a connection to ${target.host}, which is not loopback. ` +
          "This test run has no network beyond this machine.",
      ),
      { code: "ENETUNREACH" },
    );
    process.stderr.write(`[loopback-only] refused ${target.host}\n`);
    process.nextTick(() => this.destroy(error));
    return this;
  }
  return Reflect.apply(originalConnect, this, args);
}

net.Socket.prototype.connect = loopbackOnlyConnect;
