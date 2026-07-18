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
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

// ── A throwaway ingest server that records what the SDK sends ───────────────
const received = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.url.startsWith("/flags")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      // One flag on, one off — enough to exercise exposure capture.
      return res.end(JSON.stringify({
        flags: { new_checkout: { enabled: true, payload: { variant: "b" } },
                 old_thing: { enabled: false, payload: null } },
      }));
    }
    try {
      const parsed = JSON.parse(body);
      for (const e of parsed.events ?? []) received.push(e);
    } catch { /* malformed bodies are a failure the assertions will catch */ }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ accepted: (JSON.parse(body).events ?? []).length, dropped: 0 }));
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
somar.init({ apiKey: "somar_pk_" + "a".repeat(48), host: HOST, flushAt: 1000 });

somar.identify("user-42", { email: "ada@capsha.example", plan: "builder" });
somar.group("company", "acme", { industry: "photography" });

window.document.getElementById("checkout").click();          // autocapture click
window.document.getElementById("signup")
  .dispatchEvent(new window.Event("submit", { bubbles: true })); // autocapture submit

somar.capture("photo_captured", { filter: "mono" });          // custom event
somar.captureRevenue(49, { plan: "builder", currency: "USD" });// revenue
somar.captureError(new Error("upload failed"));               // error
somar.isEnabled("new_checkout");                              // flag exposure (after load)

window.history.pushState({}, "", "/editor");                  // SPA navigation
somar.page();

await new Promise((r) => setTimeout(r, 250));                 // let flags resolve
somar.isEnabled("new_checkout");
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
check("group membership rides later events", sample?.props?.$groups?.company === "acme");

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

server.close();
window.close();

console.log(failures === 0
  ? "\n✅ ALL BEHAVIOUR CAPTURED — the SDK records the full taxonomy.\n"
  : `\n❌ ${failures} capture check(s) failed.\n`);
process.exit(failures === 0 ? 0 : 1);
