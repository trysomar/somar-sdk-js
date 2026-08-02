// Payload verification — MODE B, the delivery mode with no deploy at all.
//
//   node payload-verification.mjs
//
// `1.md` §1.3 calls this the sleeper, and it is nearly free: `feature_flags.
// payload` already exists, is already per-variant, and is already returned
// per-arm by capture. What was missing is a NAMED path for it, so that reading
// a variant's configuration is a documented thing to do rather than a trick.
//
// Copy, prices, ordering, images, thresholds and feature configuration in the
// payload means **hundreds of experiments with no release** — on mobile
// included, where a code variant waits on App Store review AND can only ever
// reach users whose installed build already contains it.
//
// ⚠️ THE SAFETY PROPERTY IS THAT EVERY ABSENCE IS `undefined`, NEVER `{}`.
// Three different facts — flags not loaded, unknown key, arm carries no payload
// — all mean "use what you shipped". Returning `{}` would let
// `payload.headline` be undefined silently and render a blank heading: a bad
// minute at Somar showing a customer's users an empty page.
//
// Runs the SHIPPING bundle through a real DOM, like every other verification
// here — the point is what the built file does, not what the source says.

import http from "node:http";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { JSDOM } from "jsdom";

const received = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (req.url.startsWith("/flags")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({
        flags: {
          // The ordinary case: an enabled arm carrying configuration.
          hero_copy:  { enabled: true, variant: "bold", payload: { headline: "Ship it" } },
          // ⚠️ DISABLED but with a payload. Cancelling a release is the flag
          // going to 0%; if the payload survived that, "cancel is a toggle"
          // would stop being true for every Mode B experiment.
          cancelled:  { enabled: false, variant: "b", payload: { headline: "leaked" } },
          // Shapes that are not objects. `payload.headline` on any of these is
          // a runtime error rather than a missing value, and the caller's
          // `?? DEFAULT` could not save them.
          nothing:    { enabled: true, payload: null },
          listy:      { enabled: true, payload: ["a", "b"] },
          stringy:    { enabled: true, payload: "just a string" },
        },
      }));
    }
    // ⚠️ THE SDK GZIPS, and a harness that only reads plain text throws inside
    // its own try/catch and reports "no exposure was sent" — which is
    // indistinguishable from the SDK genuinely not sending one. That happened
    // while writing this file. Decompress, and let a genuinely malformed body
    // be LOUD rather than swallowed.
    const raw = Buffer.concat(chunks);
    try {
      const text = req.headers["content-encoding"] === "gzip"
        ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
      for (const e of (JSON.parse(text).events ?? [])) received.push(e);
    } catch (err) { console.error("  ! the harness could not read a body:", err.message); }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ accepted: 1, dropped: 0, quarantined: 0 }));
  });
});
await new Promise((r) => server.listen(0, r));
const HOST = `http://127.0.0.1:${server.address().port}`;

const dom = new JSDOM(`<!doctype html><html><body><h1>Payload</h1></body></html>`, {
  url: "https://capsha.example/",
  pretendToBeVisual: true,
  runScripts: "outside-only",
});
const { window } = dom;
// Exactly the pattern capture-verification.mjs uses, and for the reason its own
// comment gives: some globals (navigator) are getter-only on modern Node, so a
// bare assignment throws.
for (const k of ["window", "document", "navigator", "location", "history",
                 "localStorage", "screen", "Element",
                 "HTMLAnchorElement", "HTMLFormElement", "Request",
                 "PerformanceObserver", "matchMedia"]) {
  if (window[k] === undefined) continue;
  try { globalThis[k] = window[k]; }
  catch { Object.defineProperty(globalThis, k, { value: window[k], configurable: true }); }
}
if (typeof globalThis.matchMedia !== "function") {
  Object.defineProperty(globalThis, "matchMedia",
    { value: window.matchMedia ?? (() => ({ matches: false })), configurable: true });
}

// The SHIPPING bundle, not the source — the point is what customers get.
const bundle = readFileSync(new URL("./dist/index.global.js", import.meta.url), "utf8");
const somar = new Function(`${bundle}; return somar;`)().somar;
if (!somar) { console.error("✗ the shipping bundle did not expose `somar`"); process.exit(1); }

// A real publishable key SHAPE — the SDK screens the prefix and length before
// it will send anything, so "somar_pk_test" silently queues nothing.
somar.init({ apiKey: "somar_pk_" + "a".repeat(48), host: HOST,
             flushAt: 1000, autocapture: false });
await new Promise((r) => setTimeout(r, 250));   // let flags resolve

let failures = 0;
const check = (ok, msg) => {
  if (ok) { console.log(`  ✓ ${msg}`); }
  else { console.error(`  ✗ ${msg}`); failures++; }
};

console.log("\nMODE B — the payload variant\n");

check(somar.getFlagPayload("hero_copy")?.headline === "Ship it",
  "an enabled arm's payload is returned");

// ⚠️ EVERY ABSENCE IS undefined, NEVER {}.
for (const key of ["unknown_key", "cancelled", "nothing", "listy", "stringy"]) {
  check(somar.getFlagPayload(key) === undefined,
    `${key} returns undefined, so the caller's \`?? DEFAULT\` is what renders`);
}

// ⚠️ A DISABLED FLAG'S PAYLOAD IS NEVER SERVED — stated separately from the
// loop because it is the one that would break a product promise rather than a
// type expectation.
check(somar.getFlagPayload("cancelled") === undefined,
  "a CANCELLED release serves no payload — cancel stays a toggle for Mode B too");

// ⚠️ READING THE PAYLOAD COUNTS AS AN EXPOSURE. Reading it IS seeing the
// variant, so an experiment measured on payload alone would otherwise collect
// no exposures and report "not enough data" forever — the bug `$variant` was
// added to fix, wearing different clothes.
await somar.flush();
await new Promise((r) => setTimeout(r, 250));
const exposures = received.filter((e) => e.name === "$feature_flag_called");
check(exposures.some((e) => e.props?.$flag_key === "hero_copy"),
  "reading a payload queued $feature_flag_called, so the experiment can be graded");
check(exposures.some((e) => e.props?.$flag_key === "hero_copy" && e.props?.$variant === "bold"),
  "the exposure carries the ARM, which is what sdk_experiment_results reads");

// ⚠️ AN EXPLICIT EXPOSURE IS IDEMPOTENT, OR IT IS A DENOMINATOR BUG. It exists
// for the app that resolves its arm during hydration and renders the variant
// several routes later — but the moment it double-counts beside a normal read,
// every experiment that uses it under-reports its effect.
somar.exposure("hero_copy");
somar.exposure("hero_copy");
await somar.flush();
await new Promise((r) => setTimeout(r, 250));
const heroExposures = received.filter(
  (e) => e.name === "$feature_flag_called" && e.props?.$flag_key === "hero_copy");
check(heroExposures.length === 1,
  "an explicit exposure beside a read did not inflate the denominator");

// An unknown key reports nothing — an exposure for a release that does not
// exist can never join to a result.
somar.exposure("never_heard_of_it");
await somar.flush();
await new Promise((r) => setTimeout(r, 250));
check(!received.some((e) => e.props?.$flag_key === "never_heard_of_it"),
  "an explicit exposure on an unknown key reported nothing");

server.close();
if (failures) { console.error(`\n✗ ${failures} failure(s)\n`); process.exit(1); }
console.log("\n✓ Mode B: a payload is served, every absence is undefined, and reading it is an exposure\n");
