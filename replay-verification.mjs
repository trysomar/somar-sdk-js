// Replay verification — proves the ONE property the reversal was conditioned
// on: a value a person types NEVER leaves the page. Everything else about
// replay is engineering; this is the promise.
//
//   node replay-verification.mjs
//
// Drives the real masking function against a JSDOM page holding a password, a
// card number, an email and a [somar-mask] subtree, then asserts the snapshot
// string — the exact bytes the recorder would ship — contains none of them.
// Also asserts the structural properties: scripts stripped, mask marker
// present, checked state preserved (a checkbox is UI state, not typed data).
//
// The masking function is imported from the BUILT bundle's source module via
// tsx-free direct TS import? No — it runs against dist, like every other
// verification here: the shipping artefact, not the source.

import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const failures = [];
const ok = (m) => console.log(`  ✓ ${m}`);
const bad = (m) => { failures.push(m); console.log(`  ✗ ${m}`); };

// ── A page full of things that must not travel ──────────────────────────────
const SECRETS = {
  password: "hunter2-super-secret",
  card: "4242424242424242",
  email: "casey@example.com",
  apiNote: "internal-api-key-abc123",
};

const dom = new JSDOM(`<!doctype html><html><head>
  <script>var leaked = "script-should-be-stripped";</script>
  <style>.fine { color: red }</style>
</head><body>
  <h1>Checkout</h1>
  <form>
    <input type="password" id="pw">
    <input type="text" id="card">
    <input type="email" id="email">
    <textarea id="notes"></textarea>
    <input type="checkbox" id="terms">
    <select id="plan"><option value="free">Free</option><option value="builder">Builder</option></select>
  </form>
  <div somar-mask id="internal">${SECRETS.apiNote}</div>
</body></html>`, { url: "https://shop.example/checkout", pretendToBeVisual: true });

globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLInputElement = dom.window.HTMLInputElement;
globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
globalThis.HTMLSelectElement = dom.window.HTMLSelectElement;

// Type the secrets the way a person would — value properties, not attributes.
document.getElementById("pw").value = SECRETS.password;
document.getElementById("card").value = SECRETS.card;
document.getElementById("email").value = SECRETS.email;
document.getElementById("notes").value = "please charge card " + SECRETS.card;
document.getElementById("terms").checked = true;
document.getElementById("plan").value = "builder";

// ── Run the SHIPPING masking code ───────────────────────────────────────────
// __maskedSnapshot is the test seam exported by the built bundle — the same
// bytes a customer ships, not the TS source.
const { __maskedSnapshot: maskedSnapshot } = await import("./dist/index.js");

console.log("\nReplay masking — nothing typed may travel");
const html = maskedSnapshot(document);

for (const [name, value] of Object.entries(SECRETS)) {
  if (html.includes(value)) bad(`the ${name} LEAKED into the snapshot`);
  else ok(`${name} does not appear in the snapshot`);
}
if (html.includes("script-should-be-stripped") || /<script\b/i.test(html)) {
  bad("scripts survived into the snapshot");
} else ok("scripts are stripped");
if (!html.includes("▪▪▪")) bad("[somar-mask] content was not replaced");
else ok("[somar-mask] subtree replaced with the marker");
if (!/checked/.test(html)) bad("checkbox state lost — checked is UI state, not typed data");
else ok("checkbox state preserved");
if (!html.includes("•")) bad("masked inputs carry no placeholder — a blank form reads as 'user typed nothing'");
else ok("masked inputs show placeholder dots");
if (html.includes('value="builder"') && /<option[^>]*selected/.test(html)) {
  bad("the chosen select option travelled");
} else ok("select choice does not travel");

console.log("");
if (failures.length) {
  console.error(`✗ ${failures.length} masking failure(s) — DO NOT SHIP THIS.`);
  process.exit(1);
}
console.log("✓ every masking property holds on the shipping code\n");
process.exit(0);
