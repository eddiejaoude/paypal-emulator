/**
 * The developer's app, for test purposes — a minimal HTTP sink that records
 * every webhook Studio forwards to it.
 *
 * The fail-closed policy is a claim about what NEVER leaves Studio, and the
 * only way to prove that is to stand at the other end and confirm nothing
 * arrived. Two Studio servers deliver here (fail-closed and bypass); specs
 * tell their deliveries apart by transmission id, so the inbox is never reset
 * mid-run.
 *
 *   POST /hook       record a delivery, answer 200
 *   GET  /_received  the inbox as JSON (also the readiness probe)
 *   POST /_reset     empty the inbox
 */
import { createServer } from "node:http";

const PORT = Number(process.env.SINK_PORT ?? 3995);
const received = [];

createServer((req, res) => {
  const url = req.url ?? "/";

  if (req.method === "GET" && url.startsWith("/_received")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(received));
    return;
  }

  if (req.method === "POST" && url.startsWith("/_reset")) {
    received.length = 0;
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
    return;
  }

  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    received.push({ url, headers: req.headers, body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"received":true}');
  });
}).listen(PORT, "127.0.0.1");
