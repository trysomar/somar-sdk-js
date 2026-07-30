// Replay TRIGGER + PRE-BUFFER verification.
//
//   node replay-trigger-verification.mjs
//
// `replay-verification.mjs` proves the promise the whole feature was
// conditioned on — a value a person types never leaves the page — plus the
// sample salt and the duration floor. This file proves the two halves that
// arrived later, and it proves them by DRIVING THE SHIPPING BUNDLE through a
// real DOM against a real server, not by reading the source:
//
//   · EVENT TRIGGERS — until a named event is captured, nothing is uploaded.
//   · THE PRE-BUFFER — when one fires, the seconds BEFORE it go out first,
//     because a recording that starts at the error is useless.
//
// Four properties are load-bearing and each is asserted from the direction it
// would actually break:
//
//   1 · MASKED BEFORE BUFFERED, asserted against the BUFFER and not the wire.
//       The exposure record-time masking exists to prevent is a heap dump, and
//       a heap dump reads memory. A wire assertion cannot tell "masked on the
//       way in" from "masked on the way out" — and only one of those is safe.
//   2 · BOUNDED IN TIME **AND** SIZE. An unbounded buffer in a customer's page
//       is a memory leak in THEIR app. The bounds are transcribed here from the
//       shipping literals (which are pinned by a source scan below), so making
//       the buffer unbounded fails both halves rather than moving the goalposts.
//   3 · SAMPLING GATES THE TRIGGER. A recording is weighted 2,500 in the
//       signals pool, so the sample rate is the dial that bounds the bill; a
//       trigger that could override it is not a dial. Asserted behaviourally
//       AND as a source ORDERING, because it is an ordering.
//   4 · BACKWARDS COMPATIBLE. `session_replay: true` with no trigger option
//       must upload exactly as it always has. A silent behaviour change to a
//       shipping SDK is worse than a missing feature, so the FIRST scenario
//       here is the old configuration.
//
// The clock is FAKE (`performance.now` is replaced), so the 30-second bound and
// the 5-second duration floor are exercised at their exact boundaries in
// milliseconds of real time rather than waited out.

import http from "node:http";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const failures = [];
const ok = (m) => console.log(`  ✓ ${m}`);
const bad = (m) => { failures.push(m); console.log(`  ✗ ${m}`); };

// ── The bounds, TRANSCRIBED from the shipping literals ───────────────────────
// Deliberately not imported. A test that reads the constant it is checking
// asserts that the code equals itself, so `PREBUFFER_MAX_BYTES = Infinity`
// would sail through. The literals are pinned by the source scan in section 5,
// so a widening has to defeat both.
const PREBUFFER_MS = 30_000;
const PREBUFFER_MAX_BYTES = 512 * 1024;   // 524288
const MIN_DURATION_MS = 5_000;

const SECRET = "hunter2-super-secret";

// ── A throwaway server that keeps every /replay chunk, keyed by api_key ─────
// Keyed because several independent SDK instances share this one page (see
// below): a DOM event reaches all of them, so chunks must be attributable.
const replayChunks = new Map();
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    if (req.url.startsWith("/replay")) {
      try {
        const envelope = JSON.parse(raw);
        const key = envelope.api_key ?? "?";
        if (!replayChunks.has(key)) replayChunks.set(key, []);
        replayChunks.get(key).push(envelope);
      } catch { /* the assertions will catch a malformed body */ }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.url.startsWith("/flags")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ flags: {} }));
    }
    if (req.url.startsWith("/surveys")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ surveys: [] }));
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ accepted: 1, dropped: 0, quarantined: 0 }));
  });
});
await new Promise((r) => server.listen(0, r));
const HOST = `http://127.0.0.1:${server.address().port}`;

const chunksFor = (key) => replayChunks.get(key) ?? [];
/** The lines inside a chunk, decoded exactly as the worker would. */
const linesOf = (envelope) =>
  gunzipSync(Buffer.from(envelope.body, "base64")).toString("utf8")
    .split("\n").filter(Boolean).map((l) => JSON.parse(l));
const rawOf = (envelope) =>
  gunzipSync(Buffer.from(envelope.body, "base64")).toString("utf8");

// ── A real page, holding something that must never travel ───────────────────
const dom = new JSDOM(`<!doctype html><html><body>
  <h1>Checkout</h1>
  <input id="pw" type="password">
  <button id="go">Pay</button>
</body></html>`, { url: "https://shop.example/checkout", pretendToBeVisual: true,
                   runScripts: "outside-only" });
const { window } = dom;
for (const k of ["window", "document", "navigator", "location", "history", "localStorage",
                 "screen", "Element", "HTMLAnchorElement", "HTMLFormElement",
                 "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement",
                 "Request", "MutationObserver", "Event", "MouseEvent", "Node"]) {
  if (window[k] === undefined) continue;
  try { globalThis[k] = window[k]; }
  catch { Object.defineProperty(globalThis, k, { value: window[k], configurable: true }); }
}
Object.defineProperty(globalThis, "matchMedia",
  { value: () => ({ matches: false }), configurable: true });

// ── THE FAKE CLOCK ──────────────────────────────────────────────────────────
// jsdom's own `performance` delegates to the global one, so re-exporting it
// recurses (see the note in capture-verification.mjs). A PLAIN object does not,
// and it is what lets a 35-second pre-buffer and a 200ms trigger be tested in
// the same millisecond of real time.
let nowMs = 0;
Object.defineProperty(globalThis, "performance",
  { value: { now: () => nowMs }, configurable: true, writable: true });

// The SHIPPING bundle. Loaded FRESH per scenario: the recorder is module state
// and `init()` is a no-op the second time, so three independent recordings need
// three independent module instances — which is also what a customer gets.
const bundle = readFileSync(new URL("./dist/index.global.js", import.meta.url), "utf8");
const loadSDK = () => new Function(`${bundle}; return somar;`)();
const settle = () => new Promise((r) => setTimeout(r, 120));

document.getElementById("pw").value = SECRET;
const click = () => document.getElementById("go").click();
const pagehide = () => window.dispatchEvent(new window.Event("pagehide"));

const baseInit = {
  host: HOST, session_replay: true, webVitals: false, networkCapture: false,
  surveys: false, autoPageviews: false, flushAt: 1000,
};

// ═══════════════════════════════════════════════════════════════════════════
// 1 · BACKWARDS COMPATIBILITY — the old configuration, unchanged
// ═══════════════════════════════════════════════════════════════════════════
// FIRST, deliberately. Triggers are opt-in, and the way this feature fails
// worst is not by not working: it is by quietly arming an existing customer's
// recorder so their replay list stops filling and nothing says why.
console.log("\nBackwards compatibility — session_replay: true is untouched");
const KEY_A = "somar_pk_" + "a".repeat(48);
{
  const ns = loadSDK();
  nowMs = 0;
  ns.somar.init({ ...baseInit, apiKey: KEY_A });
  nowMs = 1_000;
  click();
  if (ns.__replayBuffer().length !== 0) {
    bad(`a recorder with NO trigger option buffered ${ns.__replayBuffer().length} line(s) — ` +
        `it is armed, so this customer's uploads have silently stopped`);
  } else ok("no trigger option means nothing is held back — the recorder is not armed");

  nowMs = 6_000;               // past MIN_DURATION_MS, so the floor is not what is being tested
  pagehide();
  await settle();
  if (chunksFor(KEY_A).length === 0) {
    bad("an untriggered recorder uploaded NOTHING — session_replay: true has regressed");
  } else ok(`an untriggered recorder uploads with no trigger at all (${chunksFor(KEY_A).length} chunk)`);
  const first = chunksFor(KEY_A)[0];
  if (first && !first.has_snapshot) bad("the first chunk claims no frame");
  else if (first) ok("the first chunk carries a frame, as before");
  if (first && rawOf(first).includes(SECRET)) bad("the password LEAKED — masking has regressed");
  else if (first) ok("nothing typed travelled");
}

// ═══════════════════════════════════════════════════════════════════════════
// 2 · ARMED — nothing is uploaded, and what is held is already masked
// ═══════════════════════════════════════════════════════════════════════════
console.log("\nArmed — masked in memory, and not a byte on the wire");
const KEY_B = "somar_pk_" + "b".repeat(48);
const nsB = loadSDK();
{
  nowMs = 6_000;
  nsB.somar.init({ ...baseInit, apiKey: KEY_B, session_replay_trigger_events: ["$error"] });

  // ── THE ONE THAT MATTERS: MASKED BEFORE BUFFERED ──────────────────────────
  // Read off the BUFFER, in memory, before anything has been sent. If a
  // buffered snapshot held the raw value, a crash dump, a heap snapshot or a
  // paused debugger would hand over exactly what masking exists to prevent —
  // and no assertion on the wire can tell that apart from a safe recorder,
  // because both wires look identical.
  const held = nsB.__replayBuffer();
  if (held.length === 0) {
    bad("an armed recorder buffered nothing at all — there is no pre-roll to release");
  } else ok(`the armed recorder holds ${held.length} line(s) in memory`);
  if (held.some((l) => l.includes(SECRET))) {
    bad("A BUFFERED LINE HOLDS THE RAW PASSWORD — masking is happening on FLUSH, so the " +
        "value sits in the page's heap for up to 30 seconds where a crash dump reads it");
  } else ok("every buffered line is ALREADY masked — nothing raw is ever held");
  if (!held.some((l) => JSON.parse(l).t === "snapshot")) {
    bad("the buffer holds no frame, so its interactions could never be rendered");
  } else ok("the buffer holds a frame");

  nowMs = 7_000;  click();       // offset 1000 — stale by the time the trigger fires
  nowMs = 41_000; click();       // offset 35000 — inside the 30s window

  pagehide();                    // the flush path a bounce takes
  await settle();
  if (chunksFor(KEY_B).length !== 0) {
    bad(`an armed recorder uploaded ${chunksFor(KEY_B).length} chunk(s) before any trigger fired — ` +
        `"nothing is uploaded until a trigger" is the whole promise`);
  } else ok("an explicit pagehide flush uploads nothing while armed");
}

// ═══════════════════════════════════════════════════════════════════════════
// 3 · THE TRIGGER FIRES — and the pre-roll goes out FIRST
// ═══════════════════════════════════════════════════════════════════════════
console.log("\nThe trigger fires — the seconds BEFORE the error are in the recording");
{
  nsB.somar.captureError(new Error("kaboom"));      // $error, this session's trigger
  await settle();
  const chunks = chunksFor(KEY_B);
  if (chunks.length === 0) {
    bad("the trigger fired and nothing was uploaded");
  } else {
    ok(`the trigger released a chunk (${chunks.length})`);
    const lines = linesOf(chunks[0]);

    // The point of the whole exercise: content that PREDATES the trigger.
    const trigger = lines.find((l) => l.t === "trigger");
    if (!trigger) bad("the chunk does not say WHY it exists — no trigger line");
    else if (trigger.event !== "$error") bad(`the trigger line names "${trigger.event}", not the event that fired`);
    else ok("the chunk says which event started it");

    const before = lines.filter((l) => l.t !== "trigger" && l.ms < (trigger?.ms ?? 0));
    if (before.length === 0) {
      bad("the recording STARTS at the trigger — the pre-buffer released nothing, which is " +
          "exactly the useless recording this feature exists to avoid");
    } else ok(`the recording begins BEFORE the trigger (${before.length} earlier line(s))`);
    if (!lines.some((l) => l.t === "snapshot")) {
      bad("no frame in the released chunk — the pre-roll cannot be rendered");
    } else ok("the released pre-roll carries its frame");
    if (!chunks[0].has_snapshot) {
      bad("the envelope says has_snapshot: false while the body carries one");
    } else ok("the envelope agrees with the body about the frame");

    // ── THE TIME BOUND, END TO END ────────────────────────────────────────
    // The click at offset 1000 is 34 seconds old when the trigger fires and
    // must be gone; the frame at offset 0 is older still and must NOT be,
    // because interactions with no frame before them render as a blank screen.
    // The first version of the trim STOPPED at the frame instead of hoisting
    // it, which kept both — a 30-second window holding 35 seconds.
    const cutoff = 35_000 - PREBUFFER_MS;
    const stale = lines.filter((l) => l.t !== "snapshot" && l.t !== "trigger" && l.ms < cutoff);
    if (stale.length > 0) {
      bad(`${stale.length} line(s) older than the ${PREBUFFER_MS}ms window survived ` +
          `(ms ${stale.map((l) => l.ms).join(", ")}) — the buffer is not bounded in TIME`);
    } else ok(`nothing older than the ${PREBUFFER_MS}ms window survived`);
    if (!lines.some((l) => l.t === "snapshot" && l.ms < cutoff)) {
      bad("the frame was evicted with the stale interactions — the pre-roll now renders as a blank page");
    } else ok("the frame outlived the window it predates (hoisted, not evicted)");

    if (rawOf(chunks[0]).includes(SECRET)) {
      bad("THE PASSWORD TRAVELLED in the released pre-roll");
    } else ok("the released pre-roll carries nothing that was typed");
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 4 · MIN_DURATION_MS AND A TRIGGER — the floor DELAYS, it never truncates
// ═══════════════════════════════════════════════════════════════════════════
// A trigger 200ms into a session is the most common bounce there is: a page
// that throws on load and a person who leaves. The floor is not exempted for
// it, and both sides of the boundary are asserted — because "held" and
// "discarded" look identical from one side of it.
console.log("\nThe duration floor, with a trigger on either side of it");
const KEY_C = "somar_pk_" + "c".repeat(48);
{
  const ns = loadSDK();
  nowMs = 50_000;
  ns.somar.init({ ...baseInit, apiKey: KEY_C,
                  session_replay_trigger_events: ["Checkout Failed"] });
  nowMs = 50_100; click();
  nowMs = 50_200;
  // Named with spaces and capitals on purpose: capture() normalises the name it
  // enqueues, so a trigger compared against the raw string would never match
  // the way a customer actually writes the call.
  ns.somar.capture("Checkout Failed", { step: "card" });
  await settle();
  if (chunksFor(KEY_C).length !== 0) {
    bad(`a trigger 200ms into a session uploaded immediately — a ${MIN_DURATION_MS}ms floor ` +
        `that a trigger can step over lets through exactly the bounce it exists to stop`);
  } else ok(`a trigger at 200ms is HELD by the ${MIN_DURATION_MS}ms floor, not uploaded`);

  // ⚠️ ONE MILLISECOND SHORT OF THE FLOOR, MEASURED FROM **SESSION START**.
  // Written from the TRIGGER first (50_200 + MIN_DURATION_MS - 1) and it failed
  // — correctly. That is 55_199, which is 5,199 ms into a session that started
  // at 50_000, so the floor had already been cleared and the "early" chunk this
  // asserted against was a chunk that was properly due. Worth keeping: the test
  // made exactly the mistake the recorder's own comment forbids, which is the
  // reason the boundary is asserted at all.
  nowMs = 50_000 + MIN_DURATION_MS - 1;
  pagehide();
  await settle();
  if (chunksFor(KEY_C).length !== 0) {
    bad("the floor let a chunk through one millisecond early");
  } else ok("one millisecond under the floor is still held");

  nowMs = 50_000 + MIN_DURATION_MS + 500;  // past it, measured from SESSION start
  pagehide();
  await settle();
  const chunks = chunksFor(KEY_C);
  if (chunks.length === 0) {
    bad("the held chunk was never sent — the floor DISCARDED a triggered recording " +
        "instead of delaying it, and the pre-roll is gone");
  } else {
    ok("past the floor, the held chunk goes out — delayed, not discarded");
    const lines = linesOf(chunks[0]);
    const trigger = lines.find((l) => l.t === "trigger" && l.event === "Checkout Failed");
    if (!trigger) bad("the delayed chunk lost its trigger line (or the name was not normalised to match)");
    else ok("a trigger named the way capture() is called still matches");
    if (!lines.some((l) => l.t === "snapshot" && l.ms < (trigger?.ms ?? Infinity))) {
      bad("the delayed chunk lost the pre-roll it was holding");
    } else ok("the pre-roll survived the delay intact");
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 5 · SAMPLING GATES THE TRIGGER
// ═══════════════════════════════════════════════════════════════════════════
// A recording is weighted 2,500 in the signals pool, so `sample_pct` is the
// dial that bounds the bill. If a trigger overrode it, `pct: 5` + `["$error"]`
// would mean "5% of sessions PLUS every session that errors" — on a page with a
// 20% error rate, ~24% of sessions and five times the configured cost, worst on
// the day error rates spike and nobody is watching. A ceiling an event in the
// customer's own app can lift is not a ceiling.
console.log("\nSampling gates the trigger, not the other way round");
const KEY_D = "somar_pk_" + "d".repeat(48);
{
  const ns = loadSDK();
  nowMs = 100_000;
  ns.somar.init({ ...baseInit, apiKey: KEY_D, session_replay_sample_pct: 0,
                  session_replay_trigger_events: ["$error"] });
  if (ns.__replayBuffer().length !== 0) {
    bad("an out-of-sample session is buffering — it pays memory for a recording it will never make");
  } else ok("an out-of-sample session records nothing, so it buffers nothing");
  ns.somar.captureError(new Error("kaboom"));
  nowMs = 110_000;
  pagehide();
  await settle();
  if (chunksFor(KEY_D).length !== 0) {
    bad("A TRIGGER OVERRODE THE SAMPLE RATE — the dial that bounds the bill can be lifted " +
        "by an event in the customer's own app");
  } else ok("a trigger cannot record a session the sample excluded");
}

// ═══════════════════════════════════════════════════════════════════════════
// 6 · AN EMPTY TRIGGER LIST IS A STATEMENT, AND THE CHEAP READING IS THE SAFE ONE
// ═══════════════════════════════════════════════════════════════════════════
console.log("\nAn empty trigger list uploads nothing, rather than everything");
const KEY_E = "somar_pk_" + "e".repeat(48);
{
  const ns = loadSDK();
  nowMs = 200_000;
  ns.somar.init({ ...baseInit, apiKey: KEY_E, session_replay_trigger_events: [] });
  nowMs = 200_100; click();
  nowMs = 210_000;
  ns.somar.captureError(new Error("kaboom"));
  pagehide();
  await settle();
  if (chunksFor(KEY_E).length !== 0) {
    bad("an EXPLICIT empty trigger list fell back to uploading everything — a customer who " +
        "emptied the list on purpose is billed for the whole session");
  } else ok("an explicit empty list arms and never fires — nothing is uploaded");
  if (ns.__replayBuffer().length === 0) {
    bad("it is not even recording — an empty list should arm, not switch the recorder off");
  } else ok("it is still recording into memory, so a trigger added later has a pre-roll");
}

// ═══════════════════════════════════════════════════════════════════════════
// 7 · THE BOUNDS, DIRECTLY — an unbounded buffer is a leak in the customer's app
// ═══════════════════════════════════════════════════════════════════════════
// Against the pure trim, because a memory guarantee inside someone else's page
// deserves an assertion that does not depend on an upload happening.
console.log("\nThe pre-buffer is bounded in TIME and in SIZE");
const trim = nsB.__trimPrebuffer;
const entry = (t, ms, bytes = 100) => ({ line: { t, ms }, bytes });
const total = (kept) => kept.reduce((n, e) => n + e.bytes, 0);
{
  // TIME
  const timed = trim([entry("click", 0), entry("click", 4_999), entry("click", 40_000)], 40_000);
  if (timed.length !== 1 || timed[0].line.ms !== 40_000) {
    bad(`the time bound kept ${timed.length} line(s) at a ${PREBUFFER_MS}ms window ` +
        `(ms ${timed.map((e) => e.line.ms).join(", ")}) — want only 40000`);
  } else ok(`lines older than ${PREBUFFER_MS}ms are evicted`);
  const boundary = trim([entry("click", 10_000), entry("click", 40_000)], 40_000);
  if (boundary.length !== 2) {
    bad("a line exactly on the window edge was evicted — the bound is off by one");
  } else ok("a line exactly on the window edge is kept");

  // THE FRAME IS HOISTED, NOT A STOP
  const hoisted = trim([entry("snapshot", 0, 500), entry("click", 1_000), entry("click", 40_000)], 40_000);
  if (!hoisted.some((e) => e.line.t === "snapshot")) {
    bad("the frame was evicted — the pre-roll would render as a blank page");
  } else if (hoisted.some((e) => e.line.t === "click" && e.line.ms === 1_000)) {
    bad("a stale line survived BEHIND the retained frame — the time bound stops at the frame " +
        "instead of hoisting it, so a page that stops mutating holds an unbounded window");
  } else if (hoisted[0].line.t !== "snapshot") {
    bad("the hoisted frame is not first — the released lines are out of time order");
  } else ok("the frame is hoisted past the window; the stale lines behind it still go");

  // SIZE
  const fat = Array.from({ length: 10 }, (_, i) => entry("click", 1_000 + i, 100_000));
  const trimmed = trim(fat, 1_010);
  if (total(trimmed) > PREBUFFER_MAX_BYTES) {
    bad(`${total(trimmed)} bytes held against a ${PREBUFFER_MAX_BYTES}-byte bound — the buffer ` +
        `is not bounded in SIZE, which is a memory leak in the CUSTOMER'S page`);
  } else ok(`the size bound holds (${total(trimmed)} ≤ ${PREBUFFER_MAX_BYTES} bytes)`);
  if (total(trimmed) + 100_000 <= PREBUFFER_MAX_BYTES) {
    bad("the size bound evicted more than it had to — the pre-roll is shorter than it was paid for");
  } else ok("it evicts no more than it must");

  // The hoisted frame COUNTS against the budget, or retaining it is a hole in it.
  const fatFrame = [entry("snapshot", 0, 300_000),
                    ...Array.from({ length: 10 }, (_, i) => entry("click", 40_000 + i, 30_000))];
  const withFrame = trim(fatFrame, 40_010);
  if (!withFrame.some((e) => e.line.t === "snapshot")) {
    bad("the frame was dropped by the size bound rather than counted against it");
  } else if (total(withFrame) > PREBUFFER_MAX_BYTES) {
    bad(`${total(withFrame)} bytes held once the frame is counted — retaining the frame is a ` +
        `hole in the size guarantee, not an exception to it`);
  } else ok(`the hoisted frame counts against the budget (${total(withFrame)} bytes held)`);

  // NEVER EMPTIES: a single oversized frame must not evict itself the instant it exists.
  const huge = trim([entry("snapshot", 0, 2 * 1024 * 1024)], 0);
  if (huge.length !== 1) bad("a single oversized line evicted itself — the buffer holds nothing at all");
  else ok("the newest line always survives, however large");
}

// ═══════════════════════════════════════════════════════════════════════════
// 8 · THE SOURCE, for the properties an upload cannot show
// ═══════════════════════════════════════════════════════════════════════════
console.log("\nThe shipping source says what this file transcribes");
const replaySrc = readFileSync(new URL("./src/replay.ts", import.meta.url), "utf8");
const indexSrc = readFileSync(new URL("./src/index.ts", import.meta.url), "utf8");
{
  // The bounds this file transcribes. Both halves must agree or section 7 is
  // asserting against numbers nobody ships.
  if (!/const PREBUFFER_MS = 30_000;/.test(replaySrc)) {
    bad("PREBUFFER_MS is not 30_000 — this file's transcription is now wrong, which is worse " +
        "than a failing bound");
  } else ok("the time bound is the one this file transcribes");
  if (!/const PREBUFFER_MAX_BYTES = 512 \* 1024;/.test(replaySrc)) {
    bad("PREBUFFER_MAX_BYTES is not 512 * 1024 — an unbounded buffer would pass section 7 " +
        "against its own constant");
  } else ok("the size bound is the one this file transcribes");

  // MASKED BEFORE BUFFERED, at the source of the only line that carries text.
  if (!/html: maskedSnapshot\(\),/.test(replaySrc)) {
    bad("a snapshot is no longer built through maskedSnapshot() — whatever is buffered is raw");
  } else ok("a snapshot is masked where it is built, so what is buffered is masked");

  // SAMPLING GATES THE TRIGGER — an ORDERING, asserted as one.
  const sampleGate = replaySrc.indexOf("if (pct < 100 && replayBucket(sessionID()) >= pct)");
  const arming = replaySrc.indexOf("const armed = triggerEvents !== undefined;");
  if (sampleGate < 0 || arming < 0) {
    bad("cannot find the sample gate or the arming decision — this assertion has gone stale");
  } else if (sampleGate > arming) {
    bad("the recorder ARMS before it samples — an out-of-sample session would buffer, and " +
        "the order is the cost story");
  } else ok("the sample gate precedes arming, so out-of-sample sessions never buffer");

  // NOTHING UPLOADS WHILE ARMED, guarded at the flush door as well as at push.
  if (!/if \(state\.armed\) return;/.test(replaySrc)) {
    bad("flushChunk has no armed guard — the feature fails OPEN the day something appends to " +
        "state.lines without going through push()");
  } else ok("flushChunk refuses while armed, so the promise does not rest on one call site");

  // BACKWARDS COMPATIBILITY, from the caller's side.
  if (!/triggerEvents\?: readonly string\[\]/.test(replaySrc)) {
    bad("triggerEvents is not optional — every existing caller of startReplay breaks");
  } else ok("triggerEvents is optional, so an existing caller compiles unchanged");
  if (!/Array\.isArray\(configured\) \? configured : undefined/.test(indexSrc)) {
    bad("init passes something other than undefined when the option is absent — a malformed " +
        "option would arm the recorder and silently stop a customer's uploads");
  } else ok("an absent (or malformed) option passes undefined, which is today's behaviour");

  // The trigger must be read from the ENQUEUED name, after the vetoes.
  const add = indexSrc.indexOf("queue.add(event);");
  const note = indexSrc.indexOf("noteReplayEvent(name);");
  if (add < 0 || note < 0) bad("cannot find the trigger call site — this assertion has gone stale");
  else if (note < add) {
    bad("a recording can be started by an event before_send VETOED — the event did not happen, " +
        "so it must not be the reason a recording of it exists");
  } else ok("only an event that was actually queued can start a recording");
}

console.log("");
if (failures.length) {
  console.error(`✗ ${failures.length} replay trigger/pre-buffer failure(s) — DO NOT SHIP THIS.`);
  process.exit(1);
}
console.log("✓ triggers hold the upload, the pre-roll is masked and bounded, and " +
            "session_replay: true is unchanged\n");
process.exit(0);
