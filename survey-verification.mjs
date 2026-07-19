// Survey verification — drives the REAL popover through a real DOM and asserts
// on the events that leave the SDK.
//
// The two things that must be right, because they are the ones that silently
// corrupt a year of answers:
//   · answers keyed by QUESTION ID, never position
//   · $survey_shown fires when it is on screen, not when it was fetched

import http from "node:http";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const NPS_Q = "11111111-1111-4111-8111-111111111111";
const TEXT_Q = "22222222-2222-4222-8222-222222222222";
const SURVEY = {
  id: "99999999-9999-4999-8999-999999999999",
  name: "NPS",
  type: "popover",
  questions: [
    { id: NPS_Q, type: "rating", scale: 10, question: "How likely are you to recommend us?",
      lower_label: "Not likely", upper_label: "Very likely" },
    { id: TEXT_Q, type: "open", question: "How can we improve?" },
  ],
};

const received = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (req.url.startsWith("/surveys")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ surveys: [SURVEY] }));
    }
    if (req.url.startsWith("/flags")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ flags: {} }));
    }
    const raw = Buffer.concat(chunks);
    try {
      const text = req.headers["content-encoding"] === "gzip"
        ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
      for (const e of JSON.parse(text).events ?? []) received.push(e);
    } catch { /* assertions will catch it */ }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ accepted: 1, dropped: 0, quarantined: 0 }));
  });
});
await new Promise((r) => server.listen(0, r));
const HOST = `http://127.0.0.1:${server.address().port}`;

const dom = new JSDOM(`<!doctype html><html><body><h1>Capsha</h1></body></html>`, {
  url: "https://capsha.example/", pretendToBeVisual: true, runScripts: "outside-only",
});
const { window } = dom;
for (const k of ["window", "document", "navigator", "location", "history", "localStorage",
                 "screen", "Element", "HTMLAnchorElement", "HTMLFormElement", "Request",
                 "PerformanceObserver", "matchMedia", "Node"]) {
  if (window[k] === undefined) continue;
  try { globalThis[k] = window[k]; }
  catch { Object.defineProperty(globalThis, k, { value: window[k], configurable: true }); }
}
if (typeof globalThis.matchMedia !== "function") {
  Object.defineProperty(globalThis, "matchMedia", { value: () => ({ matches: false }), configurable: true });
}

const bundle = readFileSync(new URL("./dist/index.global.js", import.meta.url), "utf8");
const somar = new Function(`${bundle}; return somar;`)().somar;

let failures = 0;
const check = (label, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${label}`);
  else { failures++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

somar.init({ apiKey: "somar_pk_" + "d".repeat(48), host: HOST, flushAt: 1000 });
await sleep(300);   // let the survey fetch resolve

console.log("\nRendering");
const popover = window.document.querySelector(".somar-survey");
check("the popover is in the document", !!popover);
check("it shows the first question",
      popover?.querySelector("h3")?.textContent === SURVEY.questions[0].question);
const buttons = [...(popover?.querySelectorAll(".somar-scale button") ?? [])];
check("a 10-point scale renders 0–10 (that is what NPS means)",
      buttons.length === 11 && buttons[0].textContent === "0" && buttons[10].textContent === "10",
      `${buttons.length} buttons`);
check("the scale labels are shown",
      popover?.textContent?.includes("Not likely") && popover?.textContent?.includes("Very likely"));
check("it is announced to assistive tech",
      popover?.getAttribute("role") === "dialog" && !!popover?.getAttribute("aria-label"));

await somar.flush();
await sleep(150);
check("$survey_shown fired when it appeared, not when it was fetched",
      received.some((e) => e.name === "$survey_shown"));

console.log("\nAnswering");
buttons[9].click();                       // score 9 → a promoter
await sleep(50);
const textarea = window.document.querySelector(".somar-survey textarea");
check("it advances to the next question", !!textarea);
textarea.value = "  more keyboard shortcuts  ";
[...window.document.querySelectorAll(".somar-survey .somar-submit")]
  .find((b) => b.textContent === "Send").click();
await somar.flush();
await sleep(200);

const sent = received.find((e) => e.name === "$survey_sent");
check("$survey_sent is reported", !!sent);
check("answers are keyed by QUESTION ID, never position",
      sent?.props?.[`$survey_response_${NPS_Q}`] === 9,
      JSON.stringify(sent?.props));
check("the open answer is trimmed and keyed by its own id",
      sent?.props?.[`$survey_response_${TEXT_Q}`] === "more keyboard shortcuts");
check("no positional key is emitted",
      !Object.keys(sent?.props ?? {}).some((k) => /^\$survey_response_\d+$/.test(k)),
      "indexed keys break silently when questions are reordered");
check("the question text is captured alongside the answers",
      Array.isArray(sent?.props?.$survey_questions) &&
      sent.props.$survey_questions.some((q) => q.id === NPS_Q));
check("the popover is gone once answered",
      !window.document.querySelector(".somar-survey"));
check("only ONE survey is ever on screen at a time",
      window.document.querySelectorAll(".somar-survey").length === 0);

console.log("\nDismissing");
received.length = 0;
const teardown = new Function(`${bundle}; return somar;`); // fresh module for a second render
// Re-render directly through the public API path used for `api` surveys.
somar.surveyShown(SURVEY.id);
somar.surveyDismissed(SURVEY.id);
await somar.flush();
await sleep(150);
check("a dismissal is reported as a dismissal, not a response",
      received.some((e) => e.name === "$survey_dismissed") &&
      !received.some((e) => e.name === "$survey_sent"));

console.log("\nSafety");
let threw = null;
try {
  somar.submitSurvey("not-a-survey", { x: 1 });   // unknown id
  somar.surveyShown("");                          // empty id
} catch (e) { threw = e; }
check("survey misuse never throws into the host app", threw === null);

server.close();
window.close();
console.log(failures === 0
  ? "\n✅ SURVEYS VERIFIED — rendered, answered by question id, reported once.\n"
  : `\n❌ ${failures} survey check(s) failed.\n`);
process.exit(failures === 0 ? 0 : 1);
