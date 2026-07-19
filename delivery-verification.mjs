// Delivery verification — proves the SDK's retry policy against a REAL server
// speaking real status codes (docs/ingestion.md §response contract).
//
//   node delivery-verification.mjs
//
// The capture suite proves events are recorded. This proves they survive the
// trip: that a permanent 4xx is dropped instead of blocking the queue forever,
// that a 429 is retried when Retry-After says to and not before, and that
// compressed batches arrive intact.
//
// Runs the SHIPPING bundle in plain Node (no DOM): the SDK must work in SSR
// and server contexts without touching window/localStorage.

import http from "node:http";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";

const requests = [];
let mode = "ok";

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const rawBody = Buffer.concat(chunks);
    const encoding = req.headers["content-encoding"];
    let text;
    try {
      text = encoding === "gzip" ? gunzipSync(rawBody).toString("utf8") : rawBody.toString("utf8");
    } catch {
      text = "";
    }
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* recorded as null */ }
    requests.push({
      at: Date.now(),
      encoding: encoding ?? null,
      rawBytes: rawBody.length,
      events: parsed?.events ?? [],
      names: (parsed?.events ?? []).map((e) => e.name),
    });

    if (mode === "400") {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Bad JSON", code: "bad_json" }));
    }
    if (mode === "429-once") {
      mode = "ok";                                  // next attempt succeeds
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "1" });
      return res.end(JSON.stringify({ error: "Too many requests", code: "rate_limited", retry_after: 1 }));
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ accepted: (parsed?.events ?? []).length, dropped: 0, quarantined: 0 }));
  });
});
await new Promise((r) => server.listen(0, r));
const HOST = `http://127.0.0.1:${server.address().port}`;

const { somar } = await import("./dist/index.js");

let failures = 0;
const check = (label, condition, detail = "") => {
  if (condition) console.log(`  ✓ ${label}`);
  else { failures++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The SDK must initialise outside a browser without throwing.
somar.init({ apiKey: "somar_pk_" + "b".repeat(48), host: HOST, flushAt: 1000 });

console.log("\nPermanent failures (4xx) are dropped, never retried");
mode = "400";
somar.capture("doomed_event");
await somar.flush();
await sleep(300);
const doomedAttempts = requests.filter((r) => r.names.includes("doomed_event")).length;
check("the 400'd batch is sent exactly once", doomedAttempts === 1,
      `sent ${doomedAttempts} times`);

mode = "ok";
somar.capture("later_event");
await somar.flush();
await sleep(300);
const later = requests.find((r) => r.names.includes("later_event"));
check("a later event still gets through", !!later);
check("the dropped batch does not ride along with it",
      !!later && !later.names.includes("doomed_event"),
      "a permanently-rejected batch was re-sent, blocking the queue");

console.log("\nRate limiting (429) is retried, on the server's schedule");
mode = "429-once";
const before = requests.length;
somar.capture("throttled_event");
await somar.flush();
await sleep(300);
check("first attempt is made immediately", requests.length === before + 1);
const firstAt = requests[requests.length - 1].at;
await sleep(1600);
const retries = requests.filter((r) => r.names.includes("throttled_event"));
check("the batch is retried after the 429", retries.length === 2,
      `${retries.length} attempt(s)`);
if (retries.length === 2) {
  const gap = retries[1].at - firstAt;
  check("the retry waits for Retry-After (~1s), not sooner", gap >= 900 && gap < 3000,
        `waited ${gap}ms`);
  check("the retried batch carries the same event",
        retries[1].names.includes("throttled_event"));
}

console.log("\nCompression");
mode = "ok";
const bulkBefore = requests.length;
for (let i = 0; i < 40; i++) {
  somar.capture(`bulk_event_${i}`, { note: "x".repeat(200) });
}
await somar.flush();
await sleep(400);
const bulk = requests.slice(bulkBefore);
const gzipped = bulk.find((r) => r.encoding === "gzip");
if (typeof CompressionStream === "undefined") {
  console.log("  - gzip skipped (no CompressionStream in this runtime)");
} else {
  check("a large batch is sent gzip-encoded", !!gzipped,
        `encodings seen: ${bulk.map((r) => r.encoding).join(", ")}`);
  check("the server decodes it to the original events",
        !!gzipped && gzipped.names.includes("bulk_event_0") && gzipped.names.includes("bulk_event_39"));
  check("compression actually shrinks the payload",
        !!gzipped && gzipped.rawBytes < 40 * 200,
        `${gzipped?.rawBytes} bytes on the wire`);
}

// The delivery path must also honour the contract's batch ceiling.
const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
console.log("\nBatching");
check("no request exceeds 100 events",
      requests.every((r) => r.events.length <= 100),
      `largest was ${Math.max(...requests.map((r) => r.events.length))}`);
check(`built from @somar-labs/sdk ${pkg.version}`, !!pkg.version);

server.close();
console.log(failures === 0
  ? "\n✅ DELIVERY VERIFIED — the retry policy behaves as documented.\n"
  : `\n❌ ${failures} delivery check(s) failed.\n`);
process.exit(failures === 0 ? 0 : 1);
