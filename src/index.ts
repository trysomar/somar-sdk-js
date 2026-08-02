// Somar SDK for the web.
//
//   import somar from "@somar-labs/sdk";
//   somar.init({ apiKey: "somar_pk_…" });
//   somar.capture("signup_completed", { plan: "pro" });
//
// Events flow to your Somar workspace, where they become live analytics pages,
// AI insights, and automations. The API key is a public, ingestion-scoped
// project key — it cannot read your workspace.

import {
  Config,
  EventQueue,
  Props,
  SomarEvent,
  debugLog,
  distinctID,
  setDebug,
  sessionID,
  storageGet,
  storageRemove,
  storageSet,
  uuid,
} from "./internal";
import { CONTRACT, maskProps, normaliseEventName, sanitiseProps, warnOnce } from "./contract";
import { Survey, renderSurvey, matchesURL, responseProps } from "./surveys";
import { noteReplayEvent, startReplay } from "./replay";

export { CONTRACT } from "./contract";
export type { SomarEvent, Props } from "./internal";
// The replay test seam — underscore-prefixed like the debug seam, present so
// replay-verification.mjs can drive the SHIPPING masking code against a real
// DOM. Not public API; masking correctness is exactly the thing that must be
// tested on the built artefact rather than the source.
export { maskedSnapshot as __maskedSnapshot } from "./replay";
// Two more replay seams, same reasoning: `__trimPrebuffer` is the pre-buffer's
// TIME and SIZE bounds — a memory guarantee in a customer's page, so it is
// asserted directly rather than inferred from an upload — and `__replayBuffer`
// reads the buffer as it sits in memory, which is where the masked-before-
// buffered property has to be checked. Not public API.
export { trimPrebuffer as __trimPrebuffer, replayBufferLines as __replayBuffer } from "./replay";
export type { PrebufferEntry as __PrebufferEntry } from "./replay";
export type { Survey, SurveyQuestion } from "./surveys";

// capture.trysomar.com is the Go capture service (somar-capture): ingest
// lands there and /flags + /surveys pass through to the edge function. ONE
// host, changed BEFORE launch on purpose — once a customer ships an app with
// a host baked in, that URL must live forever (docs/ingest-cutover.md).
const DEFAULT_HOST = "https://capture.trysomar.com";

// Injected by the build (tsup --define) from package.json — never maintained
// by hand; a hardcoded copy here once drifted from the released version.
declare const __SOMAR_VERSION__: string | undefined;
const LIB_VERSION = typeof __SOMAR_VERSION__ === "string" ? __SOMAR_VERSION__ : "0.0.0-dev";

interface InitOptions {
  apiKey: string;
  host?: string;
  flushAt?: number;
  flushIntervalMs?: number;
  /** Capture $pageview on init and on History API navigation. Default true. */
  autoPageviews?: boolean;
  /** Capture window errors and unhandled rejections as $error. Default true. */
  autoErrors?: boolean;
  /** Capture privacy-safe clicks and form submissions.
   *  **Default false — autocapture is opt-in.** Everything else here records
   *  behaviour you asked for by calling capture(); autocapture records
   *  interactions you did not name, so it is a choice you make explicitly. */
  autocapture?: boolean;
  /** Record masked DOM snapshots and interactions for session replay.
   *  **Default false — replay is opt-in**, for the same reason autocapture
   *  is: it records what you did not name. Every input value is masked in
   *  the page before a byte is sent; `[somar-mask]` hides anything else.
   *  Requires CompressionStream (evergreen browsers); silently off elsewhere,
   *  logged through `debug`. */
  session_replay?: boolean;
  /** What percentage of sessions to record, 1–100. Default 100.
   *
   *  ⚠️ SAMPLED ON ITS OWN SALT, and that is the part that cannot be corrected
   *  afterwards. Share a salt with flag bucketing and the sessions you record are
   *  the same people the experiment put in its first arm — you would watch a
   *  hundred recordings of an A/B test and never see the variant. See
   *  `REPLAY_SALT` in `replay.ts`.
   *
   *  Recordings are the one stream that genuinely costs money — weight 2,500 in
   *  the signals pool against 1 for an event — so this is the dial that decides
   *  the bill. */
  session_replay_sample_pct?: number;
  /** Events that START a recording. Until one of them is captured the recorder
   *  runs but uploads NOTHING; when one fires, the last 30 seconds go out
   *  first — so an error recording contains what led to the error, instead of
   *  starting at it.
   *
   *  `["$error"]` is the case this exists for. Any name you `capture()` works
   *  too, normalised the way `capture()` normalises it.
   *
   *  ⚠️ **PRESENCE IS WHAT ARMS.** Omit the option and replay behaves exactly as
   *  it always has (record and upload from the first chunk). Pass an EMPTY
   *  array and nothing will ever be uploaded — that is a statement, not a
   *  mistake, and the safe reading of a statement about cost is the cheap one.
   *
   *  ⚠️ **SAMPLING STILL APPLIES, AND GATES THIS.** An out-of-sample session
   *  never records, so a trigger cannot lift the ceiling
   *  `session_replay_sample_pct` set. "Record every session that errors" is
   *  `session_replay_sample_pct: 100` plus a trigger — the cheapest honest
   *  configuration there is, because a session that never fires it uploads
   *  nothing at all. */
  session_replay_trigger_events?: string[];
  /** Log everything the SDK swallows. Off by default; the only channel
   *  through which the SDK reports its own failures. */
  debug?: boolean;
  /** Property keys to redact anywhere in props/context, case-insensitive.
   *  Applied before `before_send`, so masking cannot be undone by a hook. */
  mask?: string[];
  /** Last look at every event before it is queued. Return the event (mutated
   *  or not) to send it, or `null` to drop it. Runs after masking.
   *  If the hook throws, the event is DROPPED — a redaction hook that failed
   *  must not fall through to sending the unredacted event. */
  before_send?: (event: SomarEvent) => SomarEvent | null | undefined;
  /** Send Core Web Vitals when the browser supports them. Default true. */
  webVitals?: boolean;
  /** Capture fetch() timing/status as $api_request events. Default true. */
  networkCapture?: boolean;
  /** Honour the browser Do Not Track preference. Default true. */
  respectDoNotTrack?: boolean;
  /** Fetch and render in-product surveys. Default true; a survey only ever
   *  appears if you created one and it targets this person. */
  surveys?: boolean;
}

/** One call to a model. `model`, `inputTokens` and `outputTokens` are what the
 *  cost is computed from, so they are required; everything else is optional and
 *  is omitted from the event when you omit it. */
export interface AIGeneration {
  /** The provider's model id, e.g. `"gpt-4.1-mini"`. This is the key every
   *  number on the AI page is broken down by, and the key prices are looked up
   *  under — send the id the provider named, not a display name. */
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** What this generation cost you, in USD. **Omit it and Somar prices the
   *  generation itself** from the model and the token counts. Pass it only when
   *  you know it — a figure off the provider's response or invoice. `0` is a
   *  real answer (a cached or free-tier call) and is sent as `0`. */
  costUsd?: number;
  /** Wall-clock time of the call, in milliseconds. */
  latencyMs?: number;
  /** e.g. `"openai"`, `"anthropic"`. Optional: the model id already implies it,
   *  and a wrong provider is worse than none. */
  provider?: string;
  /** Your own id for the chain/agent run this generation belongs to, so a
   *  multi-call turn reads as one trace instead of five unrelated events. */
  traceId?: string;
  /** Whether the call failed. Omitted is read as `false` by the server, so pass
   *  it when you know either way. */
  isError?: boolean;
  /** Your own properties — the feature, the prompt version, the tenant.
   *  Sanitised like any `capture()` props: `$` keys are stripped. */
  props?: Props;
}

interface FlagValue {
  enabled: boolean;
  /** The assigned experiment arm, when this flag is multivariate. The SERVER
   *  decides it — evaluation IS assignment — so every client agrees and the
   *  arm is stable for a person forever. */
  variant?: string;
  payload: unknown;
}

let config: Config | null = null;
let queue: EventQueue | null = null;
let masked: string[] = [];
let surveys: Survey[] = [];
let beforeSend: ((event: SomarEvent) => SomarEvent | null | undefined) | null = null;
let flags: Record<string, FlagValue> = {};
let flagsLoaded = false;
const flagsLoadedCallbacks: Array<(flags: Record<string, FlagValue>) => void> = [];
const flagExposuresSent = new Set<string>();
const breadcrumbs: Array<{ name: string; at: string }> = [];
const superProperties: Props = readJSON("super_properties");
let optedOut = storageGet("opted_out") === "1";

function readJSON(key: string): Props {
  try { return JSON.parse(storageGet(key) ?? "{}") as Props; } catch { return {}; }
}

/** A count or duration a server-side sum can trust: a finite, non-negative
 *  number, or `undefined` for anything else — never a coerced 0. `NaN` is the
 *  one that matters: `JSON.stringify(NaN)` is `null`, which `sdk_numeric()`
 *  reads as **0**, so a NaN token count would arrive as a real zero rather than
 *  as missing data. `undefined` lets the caller decide (drop, or omit the key). */
function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function isDoNotTrack(): boolean {
  // Guard BOTH globals — SSR/Node imports have neither, and init must never
  // throw on a server render.
  if (typeof navigator !== "undefined" && navigator.doNotTrack === "1") return true;
  return typeof window !== "undefined" &&
    (window as Window & { doNotTrack?: string }).doNotTrack === "1";
}

function scrubURL(value: string | undefined): string | undefined {
  if (!value) return value;
  try {
    const url = new URL(value, typeof window === "undefined" ? undefined : window.location.origin);
    // Query values routinely contain emails, tokens and identifiers. Keep only
    // known attribution ids; all other values are intentionally dropped.
    const kept = new URLSearchParams();
    for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "gclid", "fbclid", "ttclid", "msclkid"]) {
      const v = url.searchParams.get(key);
      if (v) kept.set(key, v.slice(0, 200));
    }
    const query = kept.toString();
    return `${url.origin}${url.pathname}${query ? `?${query}` : ""}`;
  } catch { return value.split("?")[0]; }
}

function userAgentContext(): Props {
  if (typeof navigator === "undefined") return {};
  const ua = navigator.userAgent;
  const browser = /(edg|opr|chrome|safari|firefox)\/([\d.]+)/i.exec(ua);
  const os = /(windows nt|android|iphone os|cpu (?:iphone )?os|mac os x)\s*([\d_.]*)/i.exec(ua);
  const mobile = /mobile|android|iphone|ipod/i.test(ua);
  const tablet = /ipad|tablet/i.test(ua);
  const connection = navigator as Navigator & { connection?: { effectiveType?: string } };
  return {
    $browser: browser?.[1]?.toLowerCase(), $browser_version: browser?.[2],
    $os: os?.[1]?.replace(/\s+/g, " "), $os_version: os?.[2]?.replace(/_/g, "."),
    $device_type: tablet ? "tablet" : mobile ? "mobile" : "desktop",
    $locale: navigator.language, $language: navigator.language,
    $timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    $network: connection.connection?.effectiveType,
    $dark_mode: typeof matchMedia !== "undefined" && matchMedia("(prefers-color-scheme: dark)").matches,
  };
}

function attribution(): Props {
  if (typeof window === "undefined") return {};
  const params = new URLSearchParams(window.location.search);
  const current: Props = { $landing_page: scrubURL(window.location.href), $referring_domain: (() => {
    try { return document.referrer ? new URL(document.referrer).hostname : undefined; } catch { return undefined; }
  })() };
  for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "gclid", "fbclid", "ttclid", "msclkid"]) {
    const v = params.get(key); if (v) current[`$${key}`] = v.slice(0, 200);
  }
  const first = readJSON("first_touch");
  if (Object.keys(first).length === 0 && Object.keys(current).some((key) => key.startsWith("$utm_") || key === "$gclid")) {
    storageSet("first_touch", JSON.stringify(current));
  }
  storageSet("last_touch", JSON.stringify(current));
  return { ...current, ...Object.fromEntries(Object.entries(readJSON("first_touch")).map(([k, v]) => [`$first_touch_${k.slice(1)}`, v])), ...Object.fromEntries(Object.entries(current).map(([k, v]) => [`$last_touch_${k.slice(1)}`, v])) };
}

function context(): Props {
  if (typeof window === "undefined") return { $lib: "somar-js", $lib_version: LIB_VERSION };
  return {
    $lib: "somar-js",
    $lib_version: LIB_VERSION,
    $current_url: scrubURL(window.location?.href),
    $path: window.location?.pathname,
    $referrer: scrubURL(document.referrer || undefined),
    $screen_width: window.screen?.width,
    $screen_height: window.screen?.height,
    $viewport_width: window.innerWidth,
    $viewport_height: window.innerHeight,
    $orientation: window.innerWidth >= window.innerHeight ? "landscape" : "portrait",
    ...userAgentContext(), ...attribution(),
  };
}

// Internal register: SDK-owned super properties ($groups, $consent…) bypass
// the public sanitiser, which exists to keep CUSTOMER keys out of the
// $ namespace, not the SDK's own.
function registerInternal(props: Props): void {
  Object.assign(superProperties, props);
  storageSet("super_properties", JSON.stringify(superProperties));
}

function enqueue(name: string, props: Props = {}): void {
  if (!config || !queue || optedOut) return;
  breadcrumbs.push({ name, at: new Date().toISOString() });
  if (breadcrumbs.length > 20) breadcrumbs.shift();

  let event: SomarEvent = {
    event_id: uuid(),
    name,
    distinct_id: distinctID(),
    session_id: sessionID(),
    ts: new Date().toISOString(),
    props: { ...superProperties, ...props },
    context: context(),
  };

  // Masking first, so a before_send hook cannot accidentally re-expose a
  // field the customer asked to be redacted.
  if (masked.length > 0) {
    event.props = maskProps(event.props, masked) as Props;
    event.context = maskProps(event.context, masked) as Props;
  }

  if (beforeSend) {
    try {
      const result = beforeSend(event);
      if (!result) { debugLog(`before_send dropped "${name}"`); return; }
      event = result;
    } catch (err) {
      // Fail CLOSED: a hook exists to redact or veto. If it broke we do not
      // know whether this event was safe to send, so we don't send it.
      debugLog(`before_send threw for "${name}" — event dropped`, err);
      return;
    }
  }

  queue.add(event);

  // ── AN EVENT MAY START A RECORDING ─────────────────────────────────────────
  // AFTER queue.add, deliberately: an event `before_send` vetoed, or masking
  // dropped, did not happen as far as Somar is concerned, and must not be the
  // reason a recording of it exists. Every early return above is therefore also
  // a return from here, which is the ordering that makes opt-out honest too — an
  // opted-out person cannot be filmed by their own `$error`.
  //
  // Reads the ENQUEUED name (already normalised by capture()), so the trigger a
  // customer configured is compared against the string that actually travelled.
  noteReplayEvent(name);
}

// ── THE PERSON, AS THIS BROWSER LAST DESCRIBED THEM ─────────────────────────
//
// `setPersonProperties` enqueues a `$set` event and that is all it did: the
// properties travelled to the WAREHOUSE and never to the flag call. So a cohort
// could be stored and could never be evaluated, which is exactly why cohorts were
// forbidden — "targeting that lies about who it targeted".
//
// Mirrored locally (and in storage, so it survives a reload) purely so `/flags`
// can carry it. This is NOT a second source of truth about the person: the server
// still learns them from the `$set` event, and nothing reads this except the flag
// call.
let personProps: Props = {};

function loadPersonProps(): void {
  const cached = storageGet("person_props");
  if (!cached) return;
  try {
    const parsed = JSON.parse(cached) as Props;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) personProps = parsed;
  } catch { /* a corrupt bag is no bag — nobody is targeted, which is the safe way */ }
}

function rememberPersonProps(props: Props, once: Props): void {
  // `once` fills only what is missing, matching `$set_once`'s meaning — so the
  // local mirror agrees with what the server will compute rather than being a
  // second, simpler rule.
  for (const [k, v] of Object.entries(once)) {
    if (!(k in personProps)) personProps[k] = v;
  }
  Object.assign(personProps, props);
  try { storageSet("person_props", JSON.stringify(personProps)); } catch { /* quota */ }
}

async function loadFlags(): Promise<void> {
  if (!config) return;
  const cached = storageGet("flags");
  if (cached) {
    try { flags = JSON.parse(cached) as Record<string, FlagValue>; } catch { /* refetch below */ }
  }
  try {
    const url = `${config.host}/flags?api_key=${encodeURIComponent(config.apiKey)}` +
      `&distinct_id=${encodeURIComponent(distinctID())}`;
    // ── THE PROPERTIES TRAVEL, WHICH IS WHAT MAKES A COHORT HONEST ───────────
    //
    // POST when there is anything to say, GET when there is not. A property bag
    // can outgrow a URL, and capture reads the body in preference to the query
    // string for exactly that reason.
    //
    // ⚠️ STILL A GET WHEN THE BAG IS EMPTY, deliberately: a GET is cacheable and
    // pre-flight-free, and the overwhelming majority of installs have no cohort.
    // Making every flag call a POST to support a feature most customers do not
    // use would put a CORS pre-flight on the render path for all of them.
    const hasProps = Object.keys(personProps).length > 0;
    const res = hasProps
      ? await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(personProps),
        })
      : await fetch(url);
    if (res.ok) {
      const body = await res.json() as { flags?: Record<string, FlagValue> };
      flags = body.flags ?? {};
      storageSet("flags", JSON.stringify(flags));
    }
  } catch { /* the cache (or empty flags) stands */ }
  flagsLoaded = true;
  for (const cb of flagsLoadedCallbacks.splice(0)) cb(flags);
}

/** Ask the server what this person should see, then show the first popover
 *  that matches this URL. Never more than one at a time — two surveys stacked
 *  on someone's screen is the fastest way to get the SDK removed. */
async function loadSurveys(): Promise<void> {
  if (!config || optedOut || typeof document === "undefined") return;
  try {
    const url = `${config.host}/surveys?api_key=${encodeURIComponent(config.apiKey)}` +
      `&distinct_id=${encodeURIComponent(distinctID())}`;
    const res = await fetch(url);
    if (!res.ok) return;
    const body = await res.json() as { surveys?: Survey[] };
    surveys = body.surveys ?? [];
    const here = typeof window !== "undefined" ? window.location.href : "";
    const next = surveys.find((s) => s.type === "popover" && matchesURL(s, here));
    if (next) renderSurvey(next, (event, props) => enqueue(event, props));
  } catch (err) {
    // A surveys outage must be invisible to the host page.
    debugLog("surveys unavailable", err);
  }
}

function hookHistory(): void {
  if (typeof history === "undefined") return;
  const fire = () => somar.page();
  const wrap = (fn: typeof history.pushState) =>
    function (this: History, ...args: Parameters<typeof history.pushState>) {
      const result = fn.apply(this, args);
      fire();
      return result;
    };
  history.pushState = wrap(history.pushState.bind(history));
  history.replaceState = wrap(history.replaceState.bind(history));
  window.addEventListener("popstate", fire);
}

function hookErrors(): void {
  if (typeof window === "undefined") return;
  window.addEventListener("error", (e) => {
    somar.captureError(e.error ?? e.message ?? "Unknown error");
  });
  window.addEventListener("unhandledrejection", (e) => {
    somar.captureError(e.reason ?? "Unhandled rejection");
  });
}

function hookAutocapture(): void {
  if (typeof document === "undefined") return;
  const elementProps = (target: EventTarget | null): Props | null => {
    const element = target instanceof Element ? target.closest("a,button,input,select,textarea,[data-somar]") : null;
    if (!element) return null;
    const href = element instanceof HTMLAnchorElement ? scrubURL(element.href) : undefined;
    const attrs = Array.from(element.attributes)
      .filter((a) => a.name.startsWith("data-somar-"))
      .reduce<Props>((out, a) => ({ ...out, [a.name.slice(11)]: a.value.slice(0, 200) }), {});
    return { $element_tag: element.tagName.toLowerCase(), $element_id: element.id || undefined,
      $element_name: element.getAttribute("name") || undefined, $href: href, ...attrs };
  };
  document.addEventListener("click", (event) => {
    const props = elementProps(event.target); if (props) enqueue("$autocapture_click", props);
  }, { capture: true });
  document.addEventListener("submit", (event) => {
    // A submit event's target is the FORM, which matches none of the selectors
    // elementProps() looks for — so resolving it that way silently dropped
    // every form submission, sign-ups included. Read the form directly.
    const form = event.target instanceof Element
      ? (event.target.closest("form") ?? event.target) : null;
    if (!form) return;
    const attrs = Array.from(form.attributes)
      .filter((a) => a.name.startsWith("data-somar-"))
      .reduce<Props>((out, a) => ({ ...out, [a.name.slice(11)]: a.value.slice(0, 200) }), {});
    enqueue("$autocapture_submit", {
      $element_tag: form.tagName.toLowerCase(),
      $element_id: form.id || undefined,
      $element_name: form.getAttribute("name") || undefined,
      // The form's ACTION, scrubbed — never the values people typed. Read by
      // property rather than `instanceof HTMLFormElement`, which isn't a
      // global in every embedding (SSR shims, test environments).
      $action: scrubURL((form as { action?: string }).action),
      ...attrs,
    });
  }, { capture: true });
}

// ── Network performance ──────────────────────────────────────────────────────
// Every fetch() becomes an $api_request with endpoint (scrubbed), method,
// status and duration — the behaviour behind API-latency and network-error
// metrics. The SDK's own ingest/flags traffic is never instrumented.

function hookNetwork(): void {
  if (typeof window === "undefined" || typeof window.fetch !== "function") return;
  const original = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (config && url.startsWith(config.host)) return original(input, init);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const started = performance.now();
    try {
      const res = await original(input, init);
      enqueue("$api_request", {
        $endpoint: scrubURL(url), $method: method, $status: res.status,
        $duration_ms: Math.round(performance.now() - started), $is_error: res.status >= 400,
      });
      return res;
    } catch (err) {
      enqueue("$api_request", {
        $endpoint: scrubURL(url), $method: method, $status: 0,
        $duration_ms: Math.round(performance.now() - started), $is_error: true,
      });
      throw err;
    }
  };
}

// ── Page engagement (§7: scroll_depth_max, time_on_page, is_exit) ────────────
// One record per viewed page, sent when the person leaves it — either by
// navigating (History API) or by the page hiding. Depth is a percentage of
// the document actually scrolled past.

let pageEnteredAt = typeof performance !== "undefined" ? performance.now() : 0;
let maxScrollDepth = 0;
let currentPagePath: string | undefined;

function hookScrollDepth(): void {
  if (typeof window === "undefined") return;
  const measure = () => {
    const doc = document.documentElement;
    const total = Math.max(doc.scrollHeight, 1);
    const seen = Math.min(window.scrollY + window.innerHeight, total);
    maxScrollDepth = Math.max(maxScrollDepth, Math.round((seen / total) * 100));
  };
  window.addEventListener("scroll", measure, { passive: true });
  measure();
}

function firePageleave(isExit: boolean): void {
  if (currentPagePath === undefined) return;
  enqueue("$pageleave", {
    $path: currentPagePath,
    $scroll_depth_max: maxScrollDepth,
    $time_on_page_ms: Math.round((typeof performance !== "undefined" ? performance.now() : 0) - pageEnteredAt),
    $is_exit: isExit,
  });
  currentPagePath = undefined;
}

function hookWebVitals(): void {
  if (typeof PerformanceObserver === "undefined") return;
  const emit = (name: string, value: number) => enqueue("$web_vitals", { $metric: name, $value: value });
  try { new PerformanceObserver((list) => list.getEntries().forEach((e) => emit("LCP", e.startTime))).observe({ type: "largest-contentful-paint", buffered: true } as PerformanceObserverInit); } catch { /* unsupported */ }
  try { new PerformanceObserver((list) => list.getEntries().forEach((e) => emit("INP", e.duration))).observe({ type: "event", buffered: true, durationThreshold: 40 } as PerformanceObserverInit); } catch { /* unsupported */ }
  try { new PerformanceObserver((list) => list.getEntries().forEach((e) => emit("CLS", (e as PerformanceEntry & { value?: number }).value ?? 0))).observe({ type: "layout-shift", buffered: true } as PerformanceObserverInit); } catch { /* unsupported */ }
  // FCP: sdk.performance.fcp is defined in every workspace and filtered for by
  // the rollup, so without this the metric exists and can never fill — a tile
  // that is permanently empty by construction.
  try { new PerformanceObserver((list) => list.getEntries().forEach((e) => { if (e.name === "first-contentful-paint") emit("FCP", e.startTime); })).observe({ type: "paint", buffered: true } as PerformanceObserverInit); } catch { /* unsupported */ }
  for (const entry of performance.getEntriesByType("navigation") as PerformanceNavigationTiming[]) emit("TTFB", entry.responseStart - entry.requestStart);
}

export const somar = {
  init(options: InitOptions): void {
    if (config) return;                       // second init is a no-op
    setDebug(options.debug === true);
    masked = Array.isArray(options.mask) ? options.mask.filter((k) => typeof k === "string") : [];
    beforeSend = typeof options.before_send === "function" ? options.before_send : null;
    optedOut = options.respectDoNotTrack !== false && isDoNotTrack();
    config = {
      apiKey: options.apiKey,
      host: (options.host ?? DEFAULT_HOST).replace(/\/$/, ""),
      flushAt: options.flushAt ?? 20,
      flushIntervalMs: options.flushIntervalMs ?? 10_000,
      autoPageviews: options.autoPageviews ?? true,
    };
    queue = new EventQueue(config);
    if (optedOut) return;
    // Hydrate before the first flag call, or a returning visitor's cohort is
    // evaluated against an empty bag on the very load where the flag matters
    // most — the first paint after they come back.
    loadPersonProps();
    void loadFlags();
    if (options.autoErrors ?? true) hookErrors();
    if (config.autoPageviews && typeof window !== "undefined") {
      hookHistory();
      this.page();
    }
    enqueue("$session_start", { ...attribution() });
    // Browser-only hooks — a server/SSR import gets capture()/identify()
    // without any of the DOM machinery, and must never throw.
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", () => {
        firePageleave(true);
        enqueue("$session_end", { $duration_ms: performance.now() });
      });
      // Opt-in, not opt-out: autocapture records interactions the customer
      // never named, so it starts off and is switched on deliberately.
      if (options.autocapture === true) hookAutocapture();
      // Replay is a parallel pipeline: its chunks go to /replay, never the
      // events queue, so a fat recording can never delay a metric.
      if (options.session_replay === true) {
        // ⚠️ A NON-ARRAY IS A BUG AND IS SAID OUT LOUD, THEN TREATED AS ABSENT.
        // `session_replay_trigger_events: "$error"` (the array forgotten) is the
        // plausible typo, and the two wrong answers are both bad: arming off a
        // malformed value silently disables every upload, while ignoring it
        // silently records everything. So it warns through the one channel that
        // speaks with `debug` OFF — the developer integrating sees it — and then
        // falls back to the DOCUMENTED default of the option they got wrong,
        // rather than to a behaviour nobody asked for.
        const configured = options.session_replay_trigger_events;
        if (configured !== undefined && !Array.isArray(configured)) {
          warnOnce("replay:triggers",
            `session_replay_trigger_events must be an array of event names — received ${typeof configured}, which was ignored. Recording is uploading from the start, as if no triggers were set. Pass e.g. session_replay_trigger_events: ["$error"].`);
        }
        startReplay(
          config,
          options.session_replay_sample_pct ?? 100,
          Array.isArray(configured) ? configured : undefined,
        );
      }
      if (options.webVitals !== false) hookWebVitals();
      if (options.networkCapture !== false) hookNetwork();
      hookScrollDepth();
      if (options.surveys !== false) void loadSurveys();
    }
  },

  /** Name the current person. Anonymous history stitches to this id server-side.
   *  Identifying a DIFFERENT user on this device first rotates the identity
   *  (as reset() would) — the vendor-invariant that stops two people on one
   *  browser being merged into one person. Same user again is a no-op. */
  identify(userID: string, props: Props = {}): void {
    const previous = storageGet("identified_as");
    if (previous && previous !== userID) this.reset();
    storageSet("identified_as", userID);
    enqueue("$identify", { $user_id: userID, $set: sanitiseProps(props) });
  },

  /** Person profile properties: `props` overwrite ($set), `once` only fill
   *  keys the person does not already have ($set_once). */
  setPersonProperties(props: Props, once: Props = {}): void {
    const set = sanitiseProps(props);
    const setOnce = sanitiseProps(once);
    enqueue("$set", { $set: set, $set_once: setOnce });
    // ⚠️ THE SANITISED VERSIONS, so the bag sent to `/flags` is the same bag the
    // server will hold. Remembering the RAW arguments would let a `$`-prefixed
    // key reach the flag call after `sanitiseProps` had stripped it from the
    // event — and capture strips them again on arrival, so the two would simply
    // disagree about who this person is.
    rememberPersonProps(set, setOnce);
  },

  /** Record something the person did. */
  capture(name: string, props: Props = {}): void {
    // Contract §3/§4: the $ namespace is platform-only, and a name must
    // survive normalisation. Both misuses drop the event with a one-time
    // warning — they can never silently become a platform event.
    if (String(name).startsWith("$")) {
      warnOnce(`event:${name}`, `"${name}" was not sent — $-prefixed event names are reserved for Somar (see event-contract.md §3).`);
      return;
    }
    const normalised = normaliseEventName(name);
    if (normalised === "") {
      warnOnce("event:empty", "capture() was called with an empty event name — nothing was sent.");
      return;
    }
    enqueue(normalised, sanitiseProps(props));
  },

  /** Persistent, privacy-safe properties merged into subsequent events. */
  register(props: Props): void {
    registerInternal(sanitiseProps(props));
  },

  unregister(keys: string[]): void {
    for (const key of keys) delete superProperties[key];
    storageSet("super_properties", JSON.stringify(superProperties));
  },

  /** First-class revenue event used to derive MRR, ARR and refund metrics. */
  captureRevenue(amount: number, props: Props = {}): void {
    // $revenue is added AFTER sanitisation so a props key can never spoof it;
    // currency/plan are grandfathered unprefixed keys (event-contract.md §4).
    enqueue("purchase", { currency: "USD", ...sanitiseProps(props), $revenue: amount });
  },

  /**
   * A refund. The rollup already understood `is_refund` / `refund_amount`, but
   * there was no way to send one without reading the SQL — so nobody did, and
   * every refund metric sat empty while looking filled.
   *
   * The amount is stored POSITIVE and flagged, not as negative revenue: a
   * refund is its own fact. Somar can then show gross revenue, refunds, and
   * net separately, instead of a single figure that quietly nets off and hides
   * how much was handed back.
   */
  captureRefund(amount: number, props: Props = {}): void {
    enqueue("purchase", {
      currency: "USD",
      ...sanitiseProps(props),
      is_refund: true,
      refund_amount: Math.abs(amount),
      $revenue: -Math.abs(amount),
    });
  },

  /**
   * One call to a model — what it cost, how fast it was, whether it failed.
   *
   * This exists for the same reason `captureRefund` does. `sdk_ai_overview`,
   * `sdk_ai_cost` and the six `sdk.ai.*` rollup metrics have been live over
   * `$ai_generation` events for months, and there was **no way to send one**:
   * the `$` namespace is platform-only, so `capture("$ai_generation", …)` is
   * refused by name and every `$ai_*` property a caller tried to pass was
   * stripped with `"$ai_model" is a reserved Somar property and was dropped`.
   * A reader with no writer reads "—" for everyone, forever.
   *
   * ⚠️ **`costUsd` IS OPTIONAL, AND OMITTING IT IS THE NORMAL CASE.** Leave it
   * out and `sdk_ai_cost()` prices the generation from the model and the token
   * counts, against prices that are data and can be corrected after the fact;
   * an unknown model yields **null**, and the AI page reports it as
   * `cost_unknown` — "£412 across 8,000 generations — 240 from 2 unpriced
   * models excluded" — rather than a total it cannot back.
   *
   * So an unknown cost is **absent from the payload**, never `0` and never
   * `null`. That is not tidiness. `sdk_ai_overview` branches on the KEY BEING
   * PRESENT (`props ? '$ai_cost_usd'`), and `sdk_numeric()` answers **0** for
   * anything non-numeric — so `$ai_cost_usd: null` is read as an exact $0.00
   * that counts as PRICED, and never reaches `cost_unknown`. One wrong key and
   * every generation is free, the honesty field says nothing is missing, and
   * the customer's AI spend reads zero. A cost of exactly `0` you *passed* is
   * kept, because you asserted it — a cached or free-tier call really is free.
   */
  captureAIGeneration(generation: AIGeneration): void {
    const g = (generation ?? {}) as AIGeneration;
    // Every figure on the AI page is keyed by model — the price lookup, the
    // by_model breakdown, and the unpriced_models list that explains a gap.
    // A generation with no model can never be priced and would enter that list
    // as `""`, turning the one field that says "we could not price these" into
    // a row nobody can act on. Say so once and send nothing, as capture() does
    // for an empty name.
    const model = typeof g.model === "string" ? g.model.trim() : "";
    if (model === "") {
      warnOnce("ai:model", "captureAIGeneration() needs a model id — nothing was sent. Pass the id your provider named, e.g. { model: \"gpt-4.1-mini\" }.");
      return;
    }
    // Same reasoning one step along: the token counts ARE the cost when you do
    // not send one. Garbage here would be priced as 0 tokens = $0.00 for a
    // model we know, which is a confident wrong number rather than a gap.
    const inputTokens = count(g.inputTokens);
    const outputTokens = count(g.outputTokens);
    if (inputTokens === undefined || outputTokens === undefined) {
      warnOnce("ai:tokens", `captureAIGeneration({ model: "${model}" }) needs inputTokens and outputTokens as non-negative numbers — nothing was sent, because a generation costed from missing token counts would read as free.`);
      return;
    }
    // Customer props first, then ours: the $ai_* keys are added AFTER
    // sanitisation so a props key can never spoof one (contract §4).
    const props: Props = {
      ...sanitiseProps(g.props ?? {}),
      $ai_model: model,
      $ai_input_tokens: inputTokens,
      $ai_output_tokens: outputTokens,
    };
    const latencyMs = count(g.latencyMs);
    if (latencyMs !== undefined) props.$ai_latency_ms = latencyMs;
    if (typeof g.provider === "string" && g.provider.trim() !== "") props.$ai_provider = g.provider.trim();
    if (typeof g.traceId === "string" && g.traceId.trim() !== "") props.$ai_trace_id = g.traceId.trim();
    if (typeof g.isError === "boolean") props.$ai_is_error = g.isError;
    // The one property whose ABSENCE is meaningful — see the note above.
    if (typeof g.costUsd === "number" && Number.isFinite(g.costUsd)) props.$ai_cost_usd = g.costUsd;
    enqueue("$ai_generation", props);
  },

  setConsent(consent: Props): void { registerInternal({ $consent: consent, $opt_out: false }); },
  optOut(): void { optedOut = true; storageSet("opted_out", "1"); },
  optIn(): void { optedOut = false; storageRemove("opted_out"); enqueue("$consent", { $opt_out: false }); },

  /** Alias for teams coming from track()-style SDKs. */
  track(name: string, props: Props = {}): void {
    this.capture(name, props);
  },

  /** A page view (sent automatically unless autoPageviews is off). */
  page(props: Props = {}): void {
    // Close out the previous page first so every view gets an engagement
    // record ($pageleave: scroll depth, time on page) when it ends.
    const previous = currentPagePath;
    firePageleave(false);
    enqueue("$pageview", {
      $current_url: typeof window !== "undefined" ? scrubURL(window.location?.href) : undefined,
      $title: typeof document !== "undefined" ? document.title : undefined,
      $prev_page: previous,
      $is_entry: previous === undefined,
      ...sanitiseProps(props),
    });
    currentPagePath = typeof window !== "undefined" ? window.location?.pathname : undefined;
    pageEnteredAt = typeof performance !== "undefined" ? performance.now() : 0;
    maxScrollDepth = 0;
  },

  /** Attach the person to a company/team/organisation. Subsequent events carry
   *  the membership as a $groups super property, powering account analytics. */
  group(type: string, key: string, props: Props = {}): void {
    enqueue("$group", { $group_type: type, $group_key: key, $set: sanitiseProps(props) });
    const existing = (superProperties.$groups ?? {}) as Record<string, string>;
    registerInternal({ $groups: { ...existing, [type]: key } });
  },

  /** Record an error by hand (window errors are captured automatically). */
  captureError(error: unknown): void {
    const err = error instanceof Error ? error : new Error(String(error));
    const topFrame = (err.stack ?? "").split("\n").slice(0, 2).join(" ");
    enqueue("$error", {
      $message: err.message,
      $stack: (err.stack ?? "").slice(0, 8000),
      $fingerprint: `${err.name}:${err.message}:${topFrame}`.slice(0, 500),
      $breadcrumbs: breadcrumbs.slice(-20),
    });
  },

  /** The evaluated flag, or undefined before flags load / for unknown keys. */
  getFlag(key: string): FlagValue | undefined {
    const value = flags[key];
    if (value && !flagExposuresSent.has(key)) {
      flagExposuresSent.add(key);
      // $variant is what makes an experiment measurable. sdk_experiment_results
      // reads it off this exact event; without it an experiment collects
      // exposures and reports "not enough data" forever. Omitted entirely for a
      // boolean flag rather than sent as null, so the analysis can tell "not an
      // experiment" from "arm unknown".
      const props: Props = { $flag_key: key, $flag_enabled: value.enabled };
      if (value.variant !== undefined) props.$variant = value.variant;
      enqueue("$feature_flag_called", props);
    }
    return value;
  },

  /** Report that this person SAW the variant, without reading its value.
   *
   *  ⚠️ CALL THIS WHERE THE SURFACE IS SHOWN, when that is far from where the
   *  flag was read. An app that resolves its arm during hydration and renders
   *  the variant several routes later otherwise has two honest options, and
   *  both are bad: report at resolve time — counting people who never reached
   *  the surface, which dilutes the effect and is the single most common way
   *  an experimentation platform makes a real win look like a null result —
   *  or re-read the flag at render purely for the side effect, which reads as
   *  dead code and gets deleted by the next person tidying up.
   *
   *  Optional: every accessor already reports its own exposure. Idempotent per
   *  key, because it goes through `getFlag` like everything else — calling it
   *  beside a read is a no-op rather than a second exposure inflating the
   *  experiment's denominator.
   *
   *  An unknown key reports NOTHING, the same rule every accessor follows:
   *  an exposure for a release that does not exist can never join to a result.
   */
  exposure(key: string): void {
    this.getFlag(key);
  },

  isEnabled(key: string): boolean {
    return this.getFlag(key)?.enabled ?? false;
  },

  /** The assigned arm of a multivariate flag, e.g. "control" / "test".
   *  Returns true/false for a plain boolean flag, and undefined before flags
   *  load or for an unknown key — so `=== "test"` is always safe to branch on. */
  getFeatureFlag(key: string): string | boolean | undefined {
    const value = this.getFlag(key);
    if (!value) return undefined;
    return value.variant ?? value.enabled;
  },

  /**
   * The flag's PAYLOAD — the "no deploy at all" delivery mode.
   *
   * ⚠️ THIS IS MODE B, AND `1.md` §1.3 CALLS IT THE SLEEPER. Copy, prices,
   * ordering, images, thresholds and feature configuration can all live in the
   * flag's per-variant payload, which means **hundreds of experiments with no
   * release** — on mobile included, where a code variant otherwise waits on App
   * Store review and can only ever reach users whose build already contains it.
   *
   *   const copy = somar.getFlagPayload("hero_copy")?.headline ?? DEFAULT;
   *
   * ⚠️ THE `?? DEFAULT` IS NOT OPTIONAL AND THE SIGNATURE MAKES YOU WRITE IT.
   * This returns `undefined` before flags load, for an unknown key, and for a
   * flag whose arm carries no payload — three different facts that all mean
   * "use what you shipped". Returning `{}` would let `payload.headline` be
   * `undefined` silently and render a blank heading, which is the failure mode
   * a flag SDK must never have: a bad minute at Somar showing your customers an
   * empty page.
   *
   * ⚠️ IT COUNTS AS AN EXPOSURE, exactly like `getFlag`. Reading the payload IS
   * seeing the variant — that is the whole point of Mode B — so an experiment
   * measured on payload alone would otherwise collect no exposures and report
   * "not enough data" forever, which is the bug `$variant` was added to fix
   * wearing different clothes.
   */
  getFlagPayload(key: string): Record<string, unknown> | undefined {
    const value = this.getFlag(key);
    if (!value || !value.enabled) return undefined;
    const p = value.payload;
    // A payload is an OBJECT or it is nothing. A string or an array would make
    // `payload.headline` a runtime error rather than a missing value, and the
    // caller's `??` could not save them.
    if (p === null || typeof p !== "object" || Array.isArray(p)) return undefined;
    return p as Record<string, unknown>;
  },

  /** Runs (immediately if already loaded) once flag evaluation is ready. */
  onFlagsLoaded(callback: (flags: Record<string, FlagValue>) => void): void {
    if (flagsLoaded) callback(flags);
    else flagsLoadedCallbacks.push(callback);
  },

  /** Surveys targeted at this person that you render yourself (type "api").
   *  Popovers are shown automatically and are not returned here. */
  getSurveys(): Survey[] {
    return surveys.filter((s) => s.type === "api");
  },

  /** Report an answer to a survey you rendered yourself. `answers` is keyed by
   *  QUESTION ID — never by position, so reordering questions can never
   *  re-label historical answers. */
  submitSurvey(surveyID: string, answers: Record<string, unknown>): void {
    const survey = surveys.find((s) => s.id === surveyID);
    if (!survey) {
      warnOnce(`survey:${surveyID}`, `submitSurvey("${surveyID}") — no such survey is targeted at this person.`);
      return;
    }
    enqueue("$survey_sent", responseProps(survey, answers));
  },

  /** Record that someone was shown, or dismissed, a survey you rendered. */
  surveyShown(surveyID: string): void {
    enqueue("$survey_shown", { $survey_id: surveyID });
  },
  surveyDismissed(surveyID: string): void {
    enqueue("$survey_dismissed", { $survey_id: surveyID });
  },

  /** Push queued events to the server now. */
  flush(): Promise<void> {
    return queue?.flush() ?? Promise.resolve();
  },

  /** Forget this browser's identity — call on logout. Contract §8: rotates
   *  distinct_id and session, clears super properties and flags; the opt-out
   *  preference and queued events survive (privacy choices belong to the
   *  device, queued events to the person who generated them). */
  reset(): void {
    storageRemove("distinct_id");
    storageRemove("identified_as");
    storageRemove("session");
    storageRemove("flags");
    storageRemove("super_properties");
    for (const key of Object.keys(superProperties)) delete superProperties[key];
    flagExposuresSent.clear();
    flags = {};
  },
};

export default somar;
