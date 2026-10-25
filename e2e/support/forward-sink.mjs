/**
 * The developer's app, for test purposes — a minimal HTTP sink that records
 * every webhook PayPal Emulator forwards to it.
 *
 * The fail-closed policy is a claim about what NEVER leaves PayPal Emulator, and the
 * only way to prove that is to stand at the other end and confirm nothing
 * arrived. Two PayPal Emulator servers deliver here (fail-closed and bypass); specs
 * tell their deliveries apart by transmission id, so the inbox is never reset
 * mid-run.
 *
 *   POST /hook       record a delivery, answer 200 (or what /_answer scripted)
 *   GET  /_received  the inbox as JSON (also the readiness probe)
 *   POST /_reset     empty the inbox
 *   POST /_answer    script the next answers for one PayPal event id:
 *                    `{ "eventId": "WH-1", "answers": [500, "hang"] }` makes
 *                    the next two deliveries of WH-1 get a 500 and then no
 *                    answer at all, and every one after that a 200 again. A
 *                    receiver that fails and then recovers is the case
 *                    PayPal Emulator's acknowledgment has to report to PayPal (#345).
 *                    Keyed by event id, like the inbox, so the servers that
 *                    share this sink cannot spend each other's script. A
 *                    script that does not parse is answered 400 with the
 *                    reason and changes nothing.
 */
import { createServer } from "node:http";

const PORT = Number(process.env.SINK_PORT ?? 3995);
const received = [];
/** event id -> the answers still to give, in order. */
const scripted = new Map();

/** The PayPal event id in a delivery body, or null. */
function eventIdOf(body) {
  try {
    const id = JSON.parse(body).id;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

/**
 * The script a /_answer body asks for, or the reason it cannot be one. Only
 * final statuses (200 to 599) and "hang" are answers, so a typo scripts
 * nothing rather than a status the sink cannot send.
 */
function parseScript(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { error: "The body is not JSON." };
  }
  const { eventId, answers } = parsed ?? {};
  if (typeof eventId !== "string" || eventId === "") {
    return { error: "eventId must be a non-empty string." };
  }
  const valid = (answer) =>
    answer === "hang" ||
    (Number.isInteger(answer) && answer >= 200 && answer <= 599);
  if (!Array.isArray(answers) || !answers.every(valid)) {
    return {
      error:
        'answers must be an array of HTTP statuses (200 to 599) or "hang".',
    };
  }
  return { eventId, answers };
}

function readBody(req, done) {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => done(body));
}

createServer((req, res) => {
  const url = req.url ?? "/";

  if (req.method === "GET" && url.startsWith("/_received")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(received));
    return;
  }

  if (req.method === "POST" && url.startsWith("/_reset")) {
    received.length = 0;
    scripted.clear();
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
    return;
  }

  if (req.method === "POST" && url.startsWith("/_answer")) {
    // Shared by every project's server: a bad script is refused with its
    // reason, never thrown, so it cannot take the sink down for the others.
    readBody(req, (body) => {
      const script = parseScript(body);
      if ("error" in script) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: script.error }));
        return;
      }
      scripted.set(script.eventId, [...script.answers]);
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
    return;
  }

  readBody(req, (body) => {
    received.push({ url, headers: req.headers, body });
    const eventId = eventIdOf(body);
    const answer = eventId ? scripted.get(eventId)?.shift() : undefined;
    // A handler that accepted the request and never answered: the socket
    // stays open until the caller gives up on it.
    if (answer === "hang") return;
    const status = typeof answer === "number" ? answer : 200;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ received: status < 300 }));
  });
}).listen(PORT, "127.0.0.1");
