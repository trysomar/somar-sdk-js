// Capture verification — proves the SDK actually records the behaviour we
// claim, by driving a real DOM and capturing the exact HTTP payloads.
//
//   node capture-verification.mjs
//
// This is the answer to "how do I know we're grabbing all of the user
// behaviour?": it runs the SHIPPING bundle (dist/index.global.js) against a
// throwaway ingest server, performs real interactions (clicks, form submits,
// navigation, scrolling, errors, purchases, flag reads), then asserts on the
// events that actually left the SDK — names, envelope fields and context.
//
// Exit code 0 = every behaviour in the taxonomy was captured.

import http from "node:http";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

// ── A throwaway ingest server that records what the SDK sends ───────────────
// Bodies are collected as BUFFERS and decompressed when the SDK gzips them —
// the real endpoint accepts both, so the harness must too.
const received = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (req.url.startsWith("/flags")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      // One boolean flag on, one off, and one MULTIVARIATE — the server
      // assigns the arm, so the SDK's job is only to report it faithfully.
      return res.end(JSON.stringify({
        flags: { new_checkout: { enabled: true, payload: { variant: "b" } },
                 old_thing: { enabled: false, payload: null },
                 pricing_test: { enabled: true, variant: "test", payload: { price: 9 } } },
      }));
    }
    const raw = Buffer.concat(chunks);
    let events = [];
    try {
      const text = req.headers["content-encoding"] === "gzip"
        ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
      events = JSON.parse(text).events ?? [];
      for (const e of events) received.push(e);
    } catch { /* malformed bodies are a failure the assertions will catch */ }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ accepted: events.length, dropped: 0, quarantined: 0 }));
  });
});
await new Promise((r) => server.listen(0, r));
const HOST = `http://127.0.0.1:${server.address().port}`;

// ── A real browser environment ──────────────────────────────────────────────
const dom = new JSDOM(`<!doctype html><html><body>
  <h1>Capsha</h1>
  <button id="checkout" data-somar-plan="builder">Check out</button>
  <form id="signup"><input name="email"><button type="submit">Sign up</button></form>
  <a id="pricing" href="/pricing?utm_source=twitter&secret=shhh">Pricing</a>
</body></html>`, {
  url: "https://capsha.example/?utm_source=twitter&utm_campaign=launch&secret=leaky",
  pretendToBeVisual: true,
  runScripts: "outside-only",
});

const { window } = dom;
// Expose the browser globals the SDK expects, exactly as a page would.
// NOTE: `performance` is deliberately NOT re-exported — jsdom's implementation
// delegates to the global one, so overwriting it recurses infinitely. Node's
// native performance.now() is what the SDK ends up using here.
for (const k of ["window", "document", "navigator", "location", "history",
                 "localStorage", "screen", "Element",
                 "HTMLAnchorElement", "HTMLFormElement", "Request", "PerformanceObserver", "matchMedia"]) {
  if (window[k] === undefined) continue;
  // Some globals (navigator) are getter-only on modern Node — define instead.
  try { globalThis[k] = window[k]; }
  catch { Object.defineProperty(globalThis, k, { value: window[k], configurable: true }); }
}
if (typeof globalThis.matchMedia !== "function") {
  Object.defineProperty(globalThis, "matchMedia",
    { value: window.matchMedia ?? (() => ({ matches: false })), configurable: true });
}

// Load the SHIPPING bundle (not the source) so we verify what customers get.
const bundle = readFileSync(new URL("./dist/index.global.js", import.meta.url), "utf8");
const somar = new Function(`${bundle}; return somar;`)().somar;

// ── Exercise the product like a real user ───────────────────────────────────
// autocapture is OPT-IN as of 0.4.0 — this suite verifies it works when
// asked for, so it asks. hardening-verification.mjs proves the default is off.
somar.init({ apiKey: "somar_pk_" + "a".repeat(48), host: HOST, flushAt: 1000,
             autocapture: true });

somar.identify("user-42", { email: "ada@capsha.example", plan: "builder" });
somar.group("company", "acme", { industry: "photography" });

window.document.getElementById("checkout").click();          // autocapture click
window.document.getElementById("signup")
  .dispatchEvent(new window.Event("submit", { bubbles: true })); // autocapture submit

somar.capture("photo_captured", { filter: "mono" });          // custom event
somar.captureRevenue(49, { plan: "builder", currency: "USD" });// revenue
// The three-argument shape nobody has: captureRevenue(amount, currency, props).
// Object.entries("AUD") yields indexed characters, so without a type guard this
// ships {0:"A",1:"U",2:"D"} as properties and loses the real ones in silence.
somar.captureRevenue(99, "AUD", { plan: "ghost" });
somar.captureRefund(20, { plan: "builder", reason: "changed_mind" });

// AI spend. Three shapes, because the interesting property is which of them
// puts $ai_cost_usd on the wire — see the "AI spend" assertions below.
somar.captureAIGeneration({                                   // cost NOT known
  model: "gpt-4.1-mini", inputTokens: 1200, outputTokens: 340,
  latencyMs: 880, provider: "openai", traceId: "trace-1",
  props: { feature: "summarise", $ai_model: "forged" },
});
somar.captureAIGeneration({                                   // cost known
  model: "claude-sonnet-4-5", inputTokens: 10, outputTokens: 5,
  costUsd: 0.000105, isError: true,
});
somar.captureAIGeneration({                                   // genuinely free
  model: "gpt-4.1-nano", inputTokens: 7, outputTokens: 0, costUsd: 0,
});
somar.captureError(new Error("upload failed"));               // error
somar.isEnabled("new_checkout");                              // flag exposure (after load)

window.history.pushState({}, "", "/editor");                  // SPA navigation
somar.page();

await new Promise((r) => setTimeout(r, 250));                 // let flags resolve
somar.isEnabled("new_checkout");
somar.getFeatureFlag("pricing_test");                         // multivariate exposure
await somar.flush();
await new Promise((r) => setTimeout(r, 250));

// ── Assertions ──────────────────────────────────────────────────────────────
let failures = 0;
const names = received.map((e) => e.name);
const byName = (n) => received.find((e) => e.name === n);

function check(label, condition, detail = "") {
  if (condition) { console.log(`  ✓ ${label}`); }
  else { failures++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); }
}

console.log(`\nCaptured ${received.length} events: ${[...new Set(names)].join(", ")}\n`);

console.log("Behaviour taxonomy");
check("session start", names.includes("$session_start"));
check("page view", names.includes("$pageview"));
check("page engagement on navigation ($pageleave)", names.includes("$pageleave"));
check("autocaptured click", names.includes("$autocapture_click"));
check("autocaptured form submit", names.includes("$autocapture_submit"));
check("identify", names.includes("$identify"));
check("group / account", names.includes("$group"));
check("custom event", names.includes("photo_captured"));
check("revenue", names.includes("purchase"));
check("error", names.includes("$error"));
check("feature-flag exposure", names.includes("$feature_flag_called"));

// ── The experiment loop ─────────────────────────────────────────────────────
// sdk_experiment_results computes its posterior from props.$variant on THIS
// event. Before multivariate flags existed nothing ever wrote it, so an
// experiment collected exposures and reported "not enough data" forever. The
// arm must survive the trip from the server, through evaluation, onto the wire.
const exposures = received.filter((e) => e.name === "$feature_flag_called");
const arm = exposures.find((e) => e.props?.$flag_key === "pricing_test");
check("a multivariate flag reports its assigned arm",
      arm?.props?.$variant === "test", JSON.stringify(arm?.props));
check("getFeatureFlag returns the arm, not a boolean",
      somar.getFeatureFlag("pricing_test") === "test",
      String(somar.getFeatureFlag("pricing_test")));
check("getFeatureFlag returns true/false for a boolean flag",
      somar.getFeatureFlag("new_checkout") === true);
check("an unknown flag is undefined, never false",
      somar.getFeatureFlag("no_such_flag") === undefined);
// A boolean flag must not carry $variant at all: the analysis distinguishes
// "not an experiment" from "arm unknown", and a null would collapse the two.
const boolean = exposures.find((e) => e.props?.$flag_key === "new_checkout");
check("a boolean flag sends NO $variant key",
      boolean !== undefined && !("$variant" in (boolean.props ?? {})),
      JSON.stringify(boolean?.props));
check("the per-variant payload reaches the app",
      JSON.stringify(somar.getFlag("pricing_test")?.payload) === JSON.stringify({ price: 9 }));

console.log("\nEvent envelope (every event)");
const sample = byName("photo_captured");
check("event_id present", !!sample?.event_id);
check("distinct_id present", !!sample?.distinct_id);
check("session_id present", !!sample?.session_id);
check("client timestamp present", !!sample?.ts);
check("library version stamped", sample?.context?.$lib === "somar-js" && !!sample?.context?.$lib_version);

console.log("\nDevice & page context");
const ctx = sample?.context ?? {};
check("device type", !!ctx.$device_type);
check("locale", !!ctx.$locale);
check("timezone", !!ctx.$timezone);
check("viewport", ctx.$viewport_width !== undefined);
check("current url", !!ctx.$current_url);

console.log("\nAcquisition & attribution");
check("utm_source captured", ctx.$utm_source === "twitter");
check("first-touch recorded", ctx.$first_touch_utm_source === "twitter");
check("landing page recorded", !!ctx.$landing_page);

console.log("\nPrivacy");
check("query secrets scrubbed from URL",
      !JSON.stringify(received).includes("leaky") && !JSON.stringify(received).includes("shhh"),
      "a non-attribution query value survived scrubbing");
check("no raw IP collected", !JSON.stringify(received).includes("$ip"));

console.log("\nRevenue & account detail");
check("revenue amount on purchase", byName("purchase")?.props?.$revenue === 49);
check("plan rides the purchase", byName("purchase")?.props?.plan === "builder");

// A caller passing a string where props belong must not produce data. The
// amount is still real, so the event stands — but the indexed garbage must
// not be there, and it must not claim a plan it never received.
const wrongShape = received.filter((e) => e.name === "purchase" && e.props?.$revenue === 99)[0];
// A refund is its own fact, stored positive and flagged — not silently netted
// off revenue, which would hide how much was handed back.
const refund = received.filter((e) => e.name === "purchase" && e.props?.is_refund === true)[0];
check("refund is flagged and stored positive",
      refund?.props?.refund_amount === 20 && refund?.props?.$revenue === -20,
      JSON.stringify(refund?.props));
check("refund keeps its reason and plan",
      refund?.props?.plan === "builder" && refund?.props?.reason === "changed_mind");

check("wrong-shaped props are dropped, not indexed",
      wrongShape !== undefined && wrongShape.props["0"] === undefined
        && wrongShape.props["1"] === undefined && wrongShape.props.plan === undefined,
      JSON.stringify(wrongShape?.props));
check("group membership rides later events", sample?.props?.$groups?.company === "acme");

// ── AI spend ────────────────────────────────────────────────────────────────
// sdk_ai_overview / sdk_ai_cost / the six sdk.ai.* metrics read this event and
// nothing could write it: the $ namespace is platform-only, so a customer's
// hand-built `capture("$ai_generation", { $ai_model: … })` was refused by name
// and stripped by property. captureAIGeneration is the typed door.
console.log("\nAI spend");
const gens = received.filter((e) => e.name === "$ai_generation");
const unpriced = gens.find((e) => e.props?.$ai_model === "gpt-4.1-mini");
const priced = gens.find((e) => e.props?.$ai_model === "claude-sonnet-4-5");
const free = gens.find((e) => e.props?.$ai_model === "gpt-4.1-nano");
check("a generation is captured under the reserved event name", gens.length === 3,
      `saw ${gens.length}`);
check("model and token counts are on the wire",
      unpriced?.props?.$ai_input_tokens === 1200 && unpriced?.props?.$ai_output_tokens === 340,
      JSON.stringify(unpriced?.props));
check("latency, provider and trace ride along",
      unpriced?.props?.$ai_latency_ms === 880 &&
      unpriced?.props?.$ai_provider === "openai" &&
      unpriced?.props?.$ai_trace_id === "trace-1");
check("the caller's own properties survive", unpriced?.props?.feature === "summarise");
check("a caller cannot forge $ai_model through props",
      unpriced?.props?.$ai_model === "gpt-4.1-mini",
      "props.$ai_model overrode the argument — the $ keys must be added AFTER sanitisation");

// THE ASSERTION THIS METHOD EXISTS FOR. sdk_ai_overview branches on the KEY
// BEING PRESENT (`props ? '$ai_cost_usd'`) and sdk_numeric() answers 0 for
// anything non-numeric — so a null or a 0 here is read as an exact $0.00 that
// counts as PRICED and never reaches cost_unknown. Server-side pricing only
// happens when the key is ABSENT.
check("an omitted cost is ABSENT from the payload — not 0, not null",
      unpriced !== undefined && !("$ai_cost_usd" in (unpriced.props ?? {})),
      `props.$ai_cost_usd = ${JSON.stringify(unpriced?.props?.$ai_cost_usd)} — server-side pricing is now skipped and this generation reads as free`);
check("a cost the caller KNOWS is sent verbatim",
      priced?.props?.$ai_cost_usd === 0.000105);
check("a cost of exactly 0 the caller ASSERTED is sent (a cached call is free)",
      free !== undefined && free.props?.$ai_cost_usd === 0,
      "0 must survive — we must not invent a zero, but we must not discard one either");
check("the error flag is sent when the caller knows it",
      priced?.props?.$ai_is_error === true);
check("a generation that did not fail carries no error claim",
      !("$ai_is_error" in (unpriced?.props ?? {})));

console.log("\nError detail");
const err = byName("$error");
check("message", !!err?.props?.$message);
check("stack", !!err?.props?.$stack);
check("fingerprint for grouping", !!err?.props?.$fingerprint);
check("breadcrumb trail", Array.isArray(err?.props?.$breadcrumbs) && err.props.$breadcrumbs.length > 0);

console.log("\nEngagement");
const leave = byName("$pageleave");
check("scroll depth recorded", leave?.props?.$scroll_depth_max !== undefined);
check("time on page recorded", leave?.props?.$time_on_page_ms !== undefined);

// ── The event contract (docs/event-contract.md) ─────────────────────────────
// Drive the misuse paths and the reset/opt-out semantics, then assert the SDK
// enforced the contract — and that its vendored constants still match the
// canonical Somar/docs/event-contract.json.
const beforeResetDistinct = sample?.distinct_id;
somar.capture("$forged_event", { evil: true });          // reserved name → dropped
somar.capture("  Weird   Name  ");                 // messy name → normalised
let nest = "bottom";
for (let i = 0; i < 8; i++) nest = { d: nest };
somar.capture("contract_probe", {
  $user_id: "forged", ok: "yes", blob: "x".repeat(9000), deep: nest,
});
somar.register({ tier: "gold", $groups: { evil: "corp" } });  // $ key → stripped
somar.capture("after_register");
somar.reset();                                                // logout
somar.capture("after_reset");
somar.optOut();
somar.reset();                                                // reset must KEEP opt-out
somar.capture("suppressed_after_optout");
await somar.flush();
await new Promise((r) => setTimeout(r, 250));
somar.optIn();

console.log("\nEvent contract");
const allNames = received.map((e) => e.name);
const probe = byName("contract_probe");
check("$-named capture() is dropped, not sent", !allNames.includes("$forged_event"));
check("messy event name normalised to 'Weird Name'", allNames.includes("Weird Name"),
      `names seen: ${[...new Set(allNames)].join(", ")}`);
check("reserved $ prop stripped from capture props", probe?.props?.$user_id === undefined);
check("plain props survive sanitisation", probe?.props?.ok === "yes");
check("8KB string cap applied", probe?.props?.blob?.length === 8192);
check("nesting cut at depth 6",
      probe?.props?.deep?.d?.d?.d?.d?.d === "[somar:truncated]",
      JSON.stringify(probe?.props?.deep).slice(0, 120));
const afterRegister = byName("after_register");
check("register() keeps plain keys", afterRegister?.props?.tier === "gold");
check("register() strips $ keys ($groups not forgeable)",
      afterRegister?.props?.$groups?.evil === undefined &&
      afterRegister?.props?.$groups?.company === "acme");
const afterReset = byName("after_reset");
check("reset() clears super properties", afterReset?.props?.tier === undefined);
check("reset() rotates distinct_id",
      !!afterReset?.distinct_id && afterReset.distinct_id !== beforeResetDistinct);
check("opt-out survives reset()", !allNames.includes("suppressed_after_optout"));

// ── Identity (docs/identity-resolution.md) ──────────────────────────────────
// Repeated identify keeps the device id; a DIFFERENT user rotates it (the
// shared-device safeguard); $set/$set_once ride a "$set" profile event.
somar.identify("switch-a");
somar.capture("as_user_a");
somar.identify("switch-a");                                   // same user: no-op
somar.capture("as_user_a2");
somar.identify("switch-b");                                   // user switch: rotate
somar.capture("as_user_b");
somar.setPersonProperties({ title: "captain" }, { seeded: "yes" });
await somar.flush();
await new Promise((r) => setTimeout(r, 250));

console.log("\nIdentity");
const asA = byName("as_user_a"), asA2 = byName("as_user_a2"), asB = byName("as_user_b");
check("repeated identify keeps the device id",
      !!asA?.distinct_id && asA.distinct_id === asA2?.distinct_id);
check("identifying a DIFFERENT user rotates distinct_id",
      !!asB?.distinct_id && asB.distinct_id !== asA?.distinct_id);
const identifyB = received.find((e) => e.name === "$identify" && e.props?.$user_id === "switch-b");
check("switch-b's $identify carries the NEW distinct_id",
      identifyB?.distinct_id === asB?.distinct_id);
const setEvent = received.find((e) => e.name === "$set");
check("setPersonProperties sends $set / $set_once",
      setEvent?.props?.$set?.title === "captain" && setEvent?.props?.$set_once?.seeded === "yes");

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
check("$lib_version is the package version (build-injected)",
      sample?.context?.$lib_version === pkg.version,
      `context says ${sample?.context?.$lib_version}, package.json says ${pkg.version}`);

// Vendored constants must equal the canonical contract. The docs live at the
// monorepo root; a standalone checkout of just the SDK skips (and says so).
const sortKeys = (v) => Array.isArray(v) ? v.map(sortKeys)
  : v && typeof v === "object"
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]))
    : v;
try {
  const canonical = JSON.parse(
    readFileSync(new URL("../Somar/docs/event-contract.json", import.meta.url), "utf8"));
  const { CONTRACT } = await import("./dist/index.js");
  check("CONTRACT matches Somar/docs/event-contract.json",
        JSON.stringify(sortKeys(CONTRACT)) === JSON.stringify(sortKeys(canonical.enforced)),
        "vendored constants drifted from the canonical contract");
} catch (e) {
  if (e?.code === "ENOENT") {
    console.log("  - contract parity skipped (standalone checkout, no ../docs)");
  } else { check("CONTRACT matches Somar/docs/event-contract.json", false, String(e)); }
}

// ── The page-hide beacon must not need a CORS preflight ─────────────────────
// application/json is not a CORS-safelisted content type, so it forces a
// preflight — and a preflight cannot reliably complete while the page is
// unloading. The beacon is dropped and those events vanish, intermittently.
// That failure mode is invisible in tests that only exercise the timer flush,
// which is exactly how it survived until someone said "sometimes it doesn't".
let beaconType = null;
let beaconBody = null;
Object.defineProperty(globalThis.navigator, "sendBeacon", {
  configurable: true,
  value: (_url, blob) => { beaconType = blob?.type ?? null; beaconBody = blob; return true; },
});
somar.capture("beacon_probe", { via: "page-hide" });
Object.defineProperty(window.document, "visibilityState",
  { configurable: true, get: () => "hidden" });
window.document.dispatchEvent(new window.Event("visibilitychange"));

check("page-hide sends a beacon at all", beaconBody !== null);
check("the beacon uses a CORS-simple content type (no preflight on unload)",
      beaconType === "text/plain", `got ${beaconType}`);

server.close();
window.close();

console.log(failures === 0
  ? "\n✅ ALL BEHAVIOUR CAPTURED — the SDK records the full taxonomy.\n"
  : `\n❌ ${failures} capture check(s) failed.\n`);
process.exit(failures === 0 ? 0 : 1);
