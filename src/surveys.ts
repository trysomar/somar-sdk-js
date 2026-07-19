// Surveys: fetching, rendering, and reporting answers.
//
// Three rules, because a survey is the most intrusive thing an analytics SDK
// ever does to someone else's product:
//
//   1. **It must never break the host page.** Every DOM operation is wrapped;
//      a survey that throws while rendering would take the customer's app with
//      it. If anything goes wrong we log under `debug` and show nothing.
//   2. **Answers are keyed by QUESTION ID.** `$survey_response_<uuid>`, never
//      by index — reordering a question must not silently re-label a year of
//      answers.
//   3. **Shown means shown.** `$survey_shown` fires when it is actually on
//      screen, not when it is fetched, or the response rate is a lie.

import { Props, debugLog } from "./internal";

export interface SurveyQuestion {
  id: string;
  type: "open" | "single_choice" | "multiple_choice" | "rating" | "link";
  question: string;
  choices?: string[];
  scale?: 3 | 5 | 7 | 10;
  lower_label?: string;
  upper_label?: string;
  optional?: boolean;
  link?: string;
}

export interface Survey {
  id: string;
  name: string;
  type: "popover" | "widget" | "api";
  questions: SurveyQuestion[];
  url_contains?: string | null;
}

/** What the SDK reports back. Exported so an `api`-type survey — one the
 *  customer renders themselves — can report answers in the same shape. */
export function responseProps(survey: Survey, answers: Record<string, unknown>): Props {
  const props: Props = { $survey_id: survey.id, $survey_name: survey.name };
  for (const [questionID, value] of Object.entries(answers)) {
    if (value === undefined || value === null || value === "") continue;
    props[`$survey_response_${questionID}`] = value;
  }
  // The question text at answer time, so a later edit to the wording cannot
  // silently change what a historical answer appears to be answering.
  props.$survey_questions = survey.questions.map((q) => ({ id: q.id, question: q.question }));
  return props;
}

/** A survey only applies here if its URL condition matches. */
export function matchesURL(survey: Survey, href: string): boolean {
  if (!survey.url_contains) return true;
  return href.includes(survey.url_contains);
}

type Reporter = (event: string, props: Props) => void;

const STYLE_ID = "somar-survey-style";
const CSS = `
.somar-survey{position:fixed;bottom:24px;right:24px;width:340px;max-width:calc(100vw - 32px);
background:#fff;color:#111;border-radius:14px;box-shadow:0 10px 40px rgba(0,0,0,.18);
padding:18px;z-index:2147483000;font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
@media (prefers-color-scheme:dark){.somar-survey{background:#1c1c1e;color:#f2f2f7}}
.somar-survey h3{margin:0 0 12px;font-size:15px;font-weight:600}
.somar-survey button{font:inherit;cursor:pointer}
.somar-survey .somar-scale{display:flex;gap:4px;flex-wrap:wrap;margin-bottom:8px}
.somar-survey .somar-scale button{flex:1;min-width:26px;padding:7px 0;border:1px solid rgba(128,128,128,.35);
background:transparent;color:inherit;border-radius:7px}
.somar-survey .somar-scale button:hover{background:rgba(128,128,128,.15)}
.somar-survey .somar-labels{display:flex;justify-content:space-between;font-size:11px;opacity:.6}
.somar-survey textarea{width:100%;box-sizing:border-box;min-height:70px;padding:8px;border-radius:8px;
border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit;font:inherit;resize:vertical}
.somar-survey .somar-choice{display:block;width:100%;text-align:left;padding:9px 11px;margin-bottom:6px;
border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit;border-radius:8px}
.somar-survey .somar-actions{display:flex;justify-content:space-between;align-items:center;margin-top:12px}
.somar-survey .somar-submit{padding:8px 16px;border:0;border-radius:8px;background:#2563eb;color:#fff;font-weight:600}
.somar-survey .somar-close{background:none;border:0;color:inherit;opacity:.5;font-size:13px}
`;

/**
 * Render a popover survey. Returns a teardown function, or null when the
 * environment cannot render (SSR, or anything at all going wrong).
 */
export function renderSurvey(survey: Survey, report: Reporter): (() => void) | null {
  if (typeof document === "undefined") return null;
  try {
    if (!document.getElementById(STYLE_ID)) {
      const style = document.createElement("style");
      style.id = STYLE_ID;
      style.textContent = CSS;
      document.head.appendChild(style);
    }

    const root = document.createElement("div");
    root.className = "somar-survey";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-label", survey.name);

    const answers: Record<string, unknown> = {};
    let index = 0;
    let done = false;

    const teardown = () => {
      try { root.remove(); } catch { /* already gone */ }
    };
    const finish = (sent: boolean) => {
      if (done) return;
      done = true;
      report(sent ? "$survey_sent" : "$survey_dismissed",
             sent ? responseProps(survey, answers)
                  : { $survey_id: survey.id, $survey_name: survey.name });
      teardown();
    };

    const step = () => {
      const q = survey.questions[index];
      if (!q) return finish(true);
      root.textContent = "";

      const title = document.createElement("h3");
      title.textContent = q.question;
      root.appendChild(title);

      const advance = (value: unknown) => {
        if (value !== undefined) answers[q.id] = value;
        index += 1;
        step();
      };

      if (q.type === "rating") {
        const scale = q.scale ?? 5;
        const row = document.createElement("div");
        row.className = "somar-scale";
        // A 10-point scale runs 0–10 (that is what NPS means); smaller scales
        // start at 1, because "1 star" is the floor people expect.
        const start = scale === 10 ? 0 : 1;
        for (let v = start; v <= scale; v++) {
          const b = document.createElement("button");
          b.type = "button";
          b.textContent = String(v);
          b.addEventListener("click", () => advance(v));
          row.appendChild(b);
        }
        root.appendChild(row);
        if (q.lower_label || q.upper_label) {
          const labels = document.createElement("div");
          labels.className = "somar-labels";
          const lo = document.createElement("span"); lo.textContent = q.lower_label ?? "";
          const hi = document.createElement("span"); hi.textContent = q.upper_label ?? "";
          labels.append(lo, hi);
          root.appendChild(labels);
        }
      } else if (q.type === "single_choice" || q.type === "multiple_choice") {
        const chosen = new Set<string>();
        for (const choice of q.choices ?? []) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "somar-choice";
          b.textContent = choice;
          b.addEventListener("click", () => {
            if (q.type === "single_choice") return advance(choice);
            chosen.has(choice) ? chosen.delete(choice) : chosen.add(choice);
            b.style.background = chosen.has(choice) ? "rgba(37,99,235,.15)" : "transparent";
          });
          root.appendChild(b);
        }
        if (q.type === "multiple_choice") {
          const next = document.createElement("button");
          next.type = "button";
          next.className = "somar-submit";
          next.textContent = "Next";
          next.addEventListener("click", () => advance([...chosen]));
          root.appendChild(next);
        }
      } else if (q.type === "link") {
        const a = document.createElement("button");
        a.type = "button";
        a.className = "somar-submit";
        a.textContent = "Open";
        a.addEventListener("click", () => {
          if (q.link) { try { window.open(q.link, "_blank", "noopener"); } catch { /* blocked */ } }
          advance("clicked");
        });
        root.appendChild(a);
      } else {
        const box = document.createElement("textarea");
        box.setAttribute("aria-label", q.question);
        root.appendChild(box);
        const send = document.createElement("button");
        send.type = "button";
        send.className = "somar-submit";
        send.textContent = index === survey.questions.length - 1 ? "Send" : "Next";
        send.addEventListener("click", () => advance(box.value.trim()));
        root.appendChild(send);
      }

      const actions = document.createElement("div");
      actions.className = "somar-actions";
      const close = document.createElement("button");
      close.type = "button";
      close.className = "somar-close";
      close.textContent = "No thanks";
      close.addEventListener("click", () => finish(false));
      actions.appendChild(close);
      root.appendChild(actions);
    };

    step();
    document.body.appendChild(root);
    // Shown means SHOWN — reported once it is in the document, never when it
    // was merely fetched, or every response rate we quote is wrong.
    report("$survey_shown", { $survey_id: survey.id, $survey_name: survey.name });
    return teardown;
  } catch (err) {
    debugLog("survey render failed — showing nothing", err);
    return null;
  }
}
