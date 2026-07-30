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

// ═══════════════════════════════════════════════════════════════════════════
// SAMPLING — AND THE SALT, WHICH IS THE ONE THING THAT CANNOT BE FIXED LATER
// ═══════════════════════════════════════════════════════════════════════════
//
// `session_replay: true` used to record EVERY session. At ~400 KB a recording
// against an event's ~150 bytes — weight 2,500 in the signals pool against 1 —
// that is the one stream that genuinely costs money, so a sample rate is the
// dial that decides the bill.
//
// ⚠️ THE ASSERTION THAT MATTERS IS INDEPENDENCE FROM FLAG BUCKETING. Reuse the
// flag hash and the sessions you record are the same people the experiment put in
// its first arm: inside a 10% rollout every admitted user has bucket 0–9, so a
// replay sample keyed the same way films only those users. You would watch a
// hundred recordings of an A/B test and never once see the variant — and nothing
// would report it, because "all my recordings look like the control" is not an
// error condition, it is something a person has to notice.
//
// It cannot be corrected afterwards because the recordings you already took are
// the ones you have. A new salt changes who is filmed from that day on; it does
// not hand you the arm you never filmed.
//
// Both hashes are re-implemented here from their shipping definitions rather
// than imported, deliberately: a test that imports the thing it is checking
// asserts that the code equals itself.

// `bucket` from supabase/functions/sdk-ingest/flags.ts, transcribed.
function fnv1a(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 100;
}
const rolloutBucket = (flagKey, did) => fnv1a(`${flagKey}:${did}`);
const variantBucket = (flagKey, did) => fnv1a(`${flagKey}:variant:${did}`);
const replayBucket  = (sid) => fnv1a(`somar-replay:${sid}`);

// The shipping constant, read off the source so a rename fails here.
const replaySrc = readFileSync(new URL("./src/replay.ts", import.meta.url), "utf8");
if (!replaySrc.includes('const REPLAY_SALT = "somar-replay:"')) {
  bad("REPLAY_SALT is not `somar-replay:` — this file's transcription is now wrong, which is worse than a failing salt");
} else ok("the replay salt is the one this test transcribes");

// ── 1 · THE SAMPLE IS NOT THE ROLLOUT ────────────────────────────────────────
// The real failure mode, stated as a measurement: of the sessions a 10% replay
// sample records, roughly 10% (not ~100%) should also be inside a 10% rollout.
// Perfect correlation is the bug; independence is the property.
{
  const FLAG = "green-checkout";
  let recorded = 0, recordedAndInRollout = 0;
  for (let i = 0; i < 20000; i++) {
    const id = `user-${i}`;
    if (replayBucket(id) < 10) {
      recorded++;
      if (rolloutBucket(FLAG, id) < 10) recordedAndInRollout++;
    }
  }
  const overlap = recordedAndInRollout / recorded;
  if (recorded < 1500) bad(`a 10% sample recorded ${recorded}/20000 — that is not 10%`);
  else ok(`a 10% sample records ~10% of sessions (${recorded}/20000)`);
  // Independent → ~0.10. Shared salt → ~1.00.
  //
  // ⚠️ MEASURED AT 5.6%, NOT 10%, AND THAT IS RECORDED RATHER THAN ROUNDED OFF.
  // The band is generous because FNV-1a `% 100` is not a uniform pairing: taking
  // the low decimal digits of a 32-bit hash over near-identical inputs leaves
  // structure, so two different salts are not independent in the textbook sense.
  // 5.6% is about six standard errors from 10% on this sample size, so it is
  // structure and not noise.
  //
  // It does NOT threaten the property this test exists for. The catastrophe is
  // filming ONE ARM, and that is measured directly in section 2 (4846 vs 5143 —
  // even). What 5.6% costs is a little COVERAGE: a 10% replay sample sees
  // slightly less of a 10% rollout than chance would give it. Under-sampling a
  // rollout is a smaller harm than filming one arm of it, and the fix for it is
  // a better mixing function across all three salts — which is a change to the
  // FLAG hash too, and that hash has parity vectors pinned across TypeScript, Go
  // and both SDKs. Not worth reopening for a coverage percentage; worth writing
  // down so nobody reads 5.6% later and assumes it was always meant to be 10%.
  if (overlap > 0.25) {
    bad(`${(overlap * 100).toFixed(1)}% of recorded sessions are also in the 10% rollout — ` +
        `the replay sample is CORRELATED with flag bucketing, so every recording ` +
        `would come from one experiment arm`);
  } else ok(`recorded sessions are independent of the rollout (${(overlap * 100).toFixed(1)}%, want ~10%)`);
}

// ── 2 · AND NOT THE VARIANT DRAW EITHER ──────────────────────────────────────
// The subtler version: even with an independent rollout salt, correlating with
// the ARM draw would film one arm. Asserted separately because the two salts are
// separate and either could be the one somebody reuses.
{
  const FLAG = "green-checkout";
  let a = 0, b = 0;
  for (let i = 0; i < 20000; i++) {
    const id = `user-${i}`;
    if (replayBucket(id) < 50) (variantBucket(FLAG, id) < 50 ? a++ : b++);
  }
  const skew = Math.abs(a - b) / (a + b);
  if (skew > 0.1) {
    bad(`a 50% replay sample filmed ${a} of one arm and ${b} of the other (${(skew * 100).toFixed(1)}% skew) — ` +
        `the sample is correlated with the VARIANT draw, so one arm is invisible on the replay list`);
  } else ok(`a 50% sample films both arms evenly (${a} vs ${b})`);
}

// ── 3 · THE THREE SALTS ARE GENUINELY THREE ──────────────────────────────────
// A prefix change that accidentally collapsed two of them would pass the
// statistical tests above only if it collapsed the ones being compared, so the
// identity is checked directly too.
{
  const id = "did-42";
  const three = new Set([replayBucket(id), rolloutBucket("f", id), variantBucket("f", id)]);
  // Three distinct buckets is likely but not guaranteed for one id, so the real
  // assertion is over many: no two salts may agree everywhere.
  let sameAsRollout = 0, sameAsVariant = 0;
  for (let i = 0; i < 2000; i++) {
    const d = `u${i}`;
    if (replayBucket(d) === rolloutBucket("f", d)) sameAsRollout++;
    if (replayBucket(d) === variantBucket("f", d)) sameAsVariant++;
  }
  // ~1% collisions by chance across 100 buckets. Anything near 2000 is identity.
  if (sameAsRollout > 200 || sameAsVariant > 200) {
    bad(`the replay salt collides with a flag salt (${sameAsRollout} / ${sameAsVariant} of 2000)`);
  } else ok(`the replay salt is a third salt, not one of the flag two (${sameAsRollout} / ${sameAsVariant} of 2000 collide by chance)`);
  void three;
}

// ── 4 · 0 IS OFF, AND 100 IS THE DEFAULT ─────────────────────────────────────
// The option is additive: an existing caller passing nothing must keep recording
// exactly as before, or an upgrade silently stops their replay.
if (!/samplePct = 100/.test(replaySrc)) {
  bad("startReplay's sample rate does not default to 100 — upgrading would silently stop recording");
} else ok("the sample rate defaults to 100, so an upgrade changes nothing");
if (!/if \(pct <= 0\)/.test(replaySrc)) {
  bad("0 is not treated as OFF — it is the only value that can mean 'record nothing'");
} else ok("0 means off, and is not clamped up to 1");

// ── 5 · A BOUNCE IS NOT UPLOADED, AND A LONG SESSION IS NEVER HOLED ──────────
if (!/const MIN_DURATION_MS = 5_000;/.test(replaySrc)) {
  bad("there is no minimum recording duration — a two-second bounce costs a full recording's pool weight");
} else ok("a minimum recording duration exists");
if (!/state\.seq === 0 && performance\.now\(\) - state\.startedMs < MIN_DURATION_MS/.test(replaySrc)) {
  bad("the duration floor is not gated on seq === 0 — it would drop a chunk from the MIDDLE of a long session, " +
      "punching a hole in a recording somebody is already watching");
} else ok("the floor refuses only the FIRST chunk, so an established recording is never holed");

console.log("");
if (failures.length) {
  console.error(`✗ ${failures.length} replay failure(s) — DO NOT SHIP THIS.`);
  process.exit(1);
}
console.log("✓ masking holds, and the replay sample is independent of flag bucketing\n");
process.exit(0);
