// Hardening verification — the privacy and safety seams (docs/sdk.md).
//
//   node hardening-verification.mjs
//
// Runs the SHIPPING bundle against a real ingest server and proves the
// promises that protect the HOST APP and its users: field masking, the
// before_send veto, autocapture being opt-in, and that the SDK never throws
// into its caller.

import http from "node:http";
import { gunzipSync } from "node:zlib";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";

const received = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (req.url.startsWith("/flags")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ flags: {} }));
    }
    // Bodies arrive gzipped once they pass 1KB — collect as Buffers and
    // decompress, exactly as the real endpoint does.
    const raw = Buffer.concat(chunks);
    try {
      const text = req.headers["content-encoding"] === "gzip"
        ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
      for (const e of JSON.parse(text).events ?? []) received.push(e);
    } catch (e) { console.error("[harness] could not read body:", e.message); }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ accepted: 1, dropped: 0, quarantined: 0 }));
  });
});
await new Promise((r) => server.listen(0, r));
const HOST = `http://127.0.0.1:${server.address().port}`;

const dom = new JSDOM(`<!doctype html><html><body>
  <button id="tempting">Click me</button>
  <form id="signup"><input name="email"><button type="submit">Go</button></form>
</body></html>`, { url: "https://capsha.example/", pretendToBeVisual: true, runScripts: "outside-only" });
const { window } = dom;
for (const k of ["window", "document", "navigator", "location", "history",
                 "localStorage", "screen", "Element", "HTMLAnchorElement",
                 "HTMLFormElement", "Request", "PerformanceObserver", "matchMedia"]) {
  if (window[k] === undefined) continue;
  try { globalThis[k] = window[k]; }
  catch { Object.defineProperty(globalThis, k, { value: window[k], configurable: true }); }
}
if (typeof globalThis.matchMedia !== "function") {
  Object.defineProperty(globalThis, "matchMedia",
    { value: () => ({ matches: false }), configurable: true });
}

const bundle = readFileSync(new URL("./dist/index.global.js", import.meta.url), "utf8");
const somar = new Function(`${bundle}; return somar;`)().somar;

let failures = 0;
const check = (label, condition, detail = "") => {
  if (condition) console.log(`  ✓ ${label}`);
  else { failures++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); }
};

// A hook that redacts, vetoes, and (once) throws.
const seenByHook = [];
// What the hook actually received for the secret-bearing event — used to prove
// masking runs BEFORE the hook.
let hookSawEmail = null;
somar.init({
  apiKey: "somar_pk_" + "c".repeat(48),
  host: HOST,
  flushAt: 1000,
  mask: ["email", "Token"],          // case-insensitive
  before_send: (event) => {
    seenByHook.push(event.name);
    if (event.name === "with_secrets") hookSawEmail = event.props.email;
    if (event.name === "vetoed") return null;
    if (event.name === "hook_explodes") throw new Error("hook bug");
    if (event.name === "annotated") event.props.added_by_hook = true;
    return event;
  },
});

somar.capture("with_secrets", {
  email: "ada@capsha.example",
  TOKEN: "sk-live-123",
  nested: { email: "nested@capsha.example", safe: "keep" },
  safe: "keep",
});
somar.capture("vetoed", { should: "never arrive" });
somar.capture("hook_explodes", { should: "never arrive" });
somar.capture("annotated", { fine: true });
// AI spend the SDK must refuse rather than record as free. Each of these would
// reach the server as 0 tokens or a 0 cost — sdk_numeric() answers 0 for
// anything non-numeric — and be counted as a PRICED $0.00 generation, so the
// customer's AI spend under-reports with nothing anywhere saying so.
somar.captureAIGeneration({ inputTokens: 1, outputTokens: 1 });          // no model
somar.captureAIGeneration({ model: "   ", inputTokens: 1, outputTokens: 1 });
somar.captureAIGeneration({ model: "gpt-4.1", inputTokens: Number.NaN, outputTokens: 1 });
somar.captureAIGeneration({ model: "gpt-4.1", inputTokens: 1, outputTokens: -5 });
somar.captureAIGeneration({ model: "gpt-4.1", inputTokens: "1200", outputTokens: 1 });
// …and one that is fine, so "nothing arrived" cannot pass by accident.
somar.captureAIGeneration({ model: "gpt-4.1", inputTokens: 1, outputTokens: 1 });
window.document.getElementById("tempting").click();
window.document.getElementById("signup")
  .dispatchEvent(new window.Event("submit", { bubbles: true }));
await somar.flush();
await new Promise((r) => setTimeout(r, 250));

const names = received.map((e) => e.name);
const secrets = received.find((e) => e.name === "with_secrets");

console.log("\nField masking");
check("a masked key is redacted", secrets?.props?.email === "[masked]");
check("masking is case-insensitive", secrets?.props?.TOKEN === "[masked]");
check("masking reaches nested objects", secrets?.props?.nested?.email === "[masked]");
check("unmasked properties survive intact",
      secrets?.props?.safe === "keep" && secrets?.props?.nested?.safe === "keep");
check("no masked value appears anywhere on the wire",
      !JSON.stringify(received).includes("ada@capsha.example") &&
      !JSON.stringify(received).includes("sk-live-123"));

console.log("\nbefore_send");
check("the hook sees every event", seenByHook.includes("with_secrets"));
check("returning null drops the event", !names.includes("vetoed"));
check("a hook that THROWS drops the event (fails closed)", !names.includes("hook_explodes"),
      "an unredacted event escaped when the redaction hook broke");
check("the hook can annotate an event",
      received.find((e) => e.name === "annotated")?.props?.added_by_hook === true);
check("the hook sees ALREADY-MASKED data (masking is a floor, not a suggestion)",
      hookSawEmail === "[masked]",
      `hook saw ${JSON.stringify(hookSawEmail)}`);

console.log("\nAI spend is refused rather than recorded as free");
const gens = received.filter((e) => e.name === "$ai_generation");
check("only the well-formed generation was sent", gens.length === 1,
      `${gens.length} arrived: ${JSON.stringify(gens.map((e) => e.props?.$ai_model))}`);
check("the one that was sent is the good one",
      gens[0]?.props?.$ai_model === "gpt-4.1" &&
      gens[0]?.props?.$ai_input_tokens === 1 && gens[0]?.props?.$ai_output_tokens === 1);
check("no generation reached the wire with a zeroed token count",
      !gens.some((e) => e.props?.$ai_input_tokens === 0 || e.props?.$ai_output_tokens === 0),
      "a NaN or negative count was coerced to 0, which prices the call at $0.00");
check("no generation reached the wire with a null cost",
      !gens.some((e) => e.props?.$ai_cost_usd === null),
      "sdk_ai_overview reads a null cost as an exact $0.00 and counts it as priced");

console.log("\nAutocapture is opt-in");
check("no click is captured without autocapture: true",
      !names.includes("$autocapture_click"),
      `captured: ${[...new Set(names)].join(", ")}`);
check("no form submit is captured either", !names.includes("$autocapture_submit"));

console.log("\nNever throws into the host app");
let threw = null;
try {
  somar.capture("fine", { deep: { a: { b: { c: { d: { e: { f: 1 } } } } } } });
  somar.identify("");                       // empty id
  somar.group("", "");                      // empty group
  somar.captureRevenue(Number.NaN);
  somar.register({ weird: undefined });
  somar.capture(null);                      // wrong type entirely
  somar.setPersonProperties(null, null);
  somar.captureAIGeneration();              // no argument at all
  somar.captureAIGeneration(null);
  somar.captureAIGeneration({ model: 42, inputTokens: {}, outputTokens: [] });
} catch (e) { threw = e; }
check("hostile calls never throw into the caller", threw === null,
      threw ? String(threw) : "");

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
check(`packaged as ${pkg.name}@${pkg.version}`, !!pkg.name && !!pkg.version);

server.close();
window.close();
console.log(failures === 0
  ? "\n✅ HARDENING VERIFIED — masking, veto, opt-in autocapture, no host throws.\n"
  : `\n❌ ${failures} hardening check(s) failed.\n`);
process.exit(failures === 0 ? 0 : 1);
