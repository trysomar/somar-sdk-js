// Session replay — the recorder. (22 July 2026, owner decision: a knowing
// REVERSAL of the original "no session replay, permanently" guardrail.)
//
// ── WHAT IT RECORDS ─────────────────────────────────────────────────────────
// Masked DOM snapshots plus the interactions between them: clicks, scrolls,
// navigation, viewport size. A snapshot is taken on start and then at most
// every SNAPSHOT_MIN_MS, and only when the DOM actually mutated — a static
// page costs almost nothing; a busy one is bounded.
//
// ── MASKING IS AT RECORD TIME, AND THAT IS THE DESIGN ───────────────────────
// Every input, textarea and select value is replaced with '•' before the
// snapshot is serialised; [somar-mask] subtrees have their text stripped;
// <script> tags are removed outright. The masked value NEVER leaves the page,
// so no downstream layer — capture, Kafka, ClickHouse, the player — can leak
// what it never held. This is the property that made replay acceptable at
// all; weaken it and the reversal's terms are broken.
//
// ── EVENT TRIGGERS AND THE PRE-BUFFER ───────────────────────────────────────
// `session_replay_trigger_events: ["$error"]` records into memory and uploads
// NOTHING until one of those events is captured; when it is, the seconds BEFORE
// it go out first. A recording that starts at the error is useless. Both bounds
// on that buffer, and the sampling order, are argued at PREBUFFER_MS below.
//
// ── OPT-IN, TWICE ───────────────────────────────────────────────────────────
// The CUSTOMER opts in with `session_replay: true` — recording their users'
// screens is a choice they make explicitly, exactly like autocapture. And the
// recorder refuses to run without CompressionStream (a raw DOM stream is too
// heavy to ship uncompressed), which is every evergreen browser since 2023;
// elsewhere it logs once through the debug seam and stays off.

import {
  Config,
  debugLog,
  distinctID,
  sessionID,
  uuid,
} from "./internal";
import { normaliseEventName } from "./contract";

const SNAPSHOT_MIN_MS = 2_000;
const FLUSH_EVERY_MS = 10_000;
const FLUSH_AT_BYTES = 256 * 1024;
// A runaway page (canvas animations mutating the DOM every frame) must cost a
// bounded amount: past this many bytes in one session, recording stops and
// says so in the last chunk. 5MB compressed ≈ a long, busy session.
const SESSION_CAP_BYTES = 5 * 1024 * 1024;
// IDLE STOP. Without this a tab left open records forever: the first real
// recording ran 151 minutes, of which about two were a person and the rest
// was an abandoned tab. Nobody watches that, and every minute of it costs
// storage, Kafka and ClickHouse. Recording resumes on the next interaction,
// so an idle stop loses nothing a viewer wanted.
const IDLE_STOP_MS = 5 * 60_000;

// ── SAMPLING, AND THE SALT IS THE PART THAT CANNOT BE FIXED LATER ────────────
//
// Before this, `session_replay: true` recorded EVERY session. At 400 KB a
// recording against an event's 150 bytes, recordings are the one stream that
// genuinely costs money (weight 2,500 in the signals pool, against 1 for an
// event), so "record everything" is a bill nobody agreed to and a wall the
// customer hits with their whole pool intact.
//
// ⚠️ THE SALT MUST BE INDEPENDENT OF FLAG BUCKETING, AND THIS IS THE ONE
// DECISION THAT CANNOT BE CORRECTED AFTERWARDS. Reuse `bucket(distinctID)` — or
// anything the flag hash also computes — and the people you record are the same
// people the experiment put in its first arm: inside a 10% rollout every
// admitted user has bucket 0–9, so a replay sample keyed the same way records
// only those users. You would watch a hundred sessions of an A/B test and never
// once see the variant, and nothing would report it, because "all my recordings
// look like the control" is not an error condition — it is a thing a person has
// to notice.
//
// It cannot be fixed later because the recordings you already took are the ones
// you have. A corrected salt changes who gets recorded from that day forward; it
// does not give you the arm you never filmed.
//
// So the namespace is `somar-replay:` and it is prefixed, not appended: a suffix
// shares its high-entropy start with the flag hash for short ids, and FNV-1a
// mixes forward.
const REPLAY_SALT = "somar-replay:";

// ⚠️ PER SESSION, NOT PER PERSON, and that is a real trade rather than an
// oversight. Per-person sampling is stable — the same 10% of users forever — so
// you never see anybody else, and a customer debugging one specific user can
// never be lucky. Per-session rotates, which is what makes a 10% sample actually
// representative over a week. A session IS the unit a recording is.
function replayBucket(sid: string): number {
  let hash = 2166136261;                       // FNV-1a, byte-identical to
  const text = REPLAY_SALT + sid;              // sdk-ingest/flags.ts's `bucket`
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 100;
}

// ── THE PRE-BUFFER — THE SECONDS BEFORE THE INTERESTING THING ───────────────
//
// A recording that STARTS at the error is useless: you see the aftermath and
// none of the cause. So when the recorder is armed with triggers it keeps
// recording into memory and sends NOTHING, and the moment a trigger fires the
// held lines go out FIRST. The upload then reads: here is the minute before,
// here is the error, here is what happened next.
//
// ⚠️ BOUNDED IN BOTH TIME AND SIZE, AND THE TWO BOUNDS ANSWER DIFFERENT
// FAILURES. An unbounded buffer in a customer's page is a memory leak in THEIR
// app, which is the worst thing an analytics SDK can be — it is not our tab
// that gets killed, it is their product, and the person whose browser died will
// blame the product and not us.
//   · TIME alone does not bound MEMORY. Snapshots are rate-limited to one per
//     SNAPSHOT_MIN_MS, but their SIZE is the customer's DOM: a 2 MB document
//     ×15 frames is 30 MB held in a 30-second window that looks perfectly
//     modest expressed in seconds.
//   · SIZE alone does not bound AGE. On a quiet page nothing evicts, so the
//     "pre-roll" can be an hour-old snapshot of a screen the person has long
//     since navigated away from — and replaying recent interactions against a
//     stale frame does not read as a gap, it reads as a wrong recording.
//
// 30 SECONDS, because that is the span in which the actions that CAUSED the
// error happened — the click, the form fill, the navigation. Snapshots are
// capped at one per 2 s, so 30 s is at most ~15 frames. Longer buys narrative
// nobody watches at a memory cost that grows linearly.
//
// 512 KB, which is exactly 2 × FLUSH_AT_BYTES: the pre-roll can never hold
// more than two chunks' worth of what an unarmed recorder would already have
// sent. Against a real page's own JS heap (tens of MB) that is noise, and it is
// one upload when it lands, not a burst.
const PREBUFFER_MS = 30_000;
const PREBUFFER_MAX_BYTES = 512 * 1024;

/** One held line and the bytes it costs. The size is measured ONCE, on the way
 *  in — re-`JSON.stringify`ing the whole buffer on every push would make the
 *  memory guard itself the expensive thing on the page. */
export interface PrebufferEntry {
  line: ReplayLine;
  bytes: number;
}

/**
 * Evict from the front until the buffer is inside both bounds. Pure, and
 * exported as a test seam: the bounds are a memory guarantee inside a
 * customer's page, so they are asserted directly rather than inferred from
 * an upload.
 *
 * ⚠️ THE NEWEST SNAPSHOT IS RETAINED — **HOISTED, NOT USED AS A STOP.**
 * Interactions with no frame before them cannot be rendered at all: a player
 * gets clicks and scrolls against a blank page, so a buffer that evicted its
 * only snapshot would hold bytes with no recording in them. But the FIRST
 * version of this stopped evicting AT the frame, which defeats the time bound
 * entirely in the case it was written for: a page that stops mutating takes no
 * further snapshots, so its one frame sits at the FRONT of the buffer and
 * blocks every eviction behind it — an hour of clicks accumulating inside a
 * "30-second" window. Skipping over it instead keeps the frame AND evicts the
 * stale interactions, and the retained lines stay in ascending `ms` order
 * because the hoisted frame is by definition the earliest one kept.
 *
 * The SIZE bound counts the hoisted frame against the budget, so retaining it
 * is not a hole in the guarantee. Two entries always survive — the newest frame
 * and the newest line — and if those two alone exceed 512 KB the customer's DOM
 * is over budget on its own and no eviction policy reaches it: this bounds
 * HISTORY, and one frame is not history.
 */
export function trimPrebuffer(entries: PrebufferEntry[], nowMs: number): PrebufferEntry[] {
  let newestSnapshot = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].line.t === "snapshot") { newestSnapshot = i; break; }
  }

  // Bound 1 — TIME.
  let start = 0;
  const cutoff = nowMs - PREBUFFER_MS;
  while (start < entries.length && ((entries[start].line.ms as number) ?? 0) < cutoff) {
    start++;
  }

  // Bound 2 — SIZE, over what bound 1 left plus the frame if it was hoisted.
  let bytes = newestSnapshot >= 0 && newestSnapshot < start ? entries[newestSnapshot].bytes : 0;
  for (let i = start; i < entries.length; i++) bytes += entries[i].bytes;
  while (bytes > PREBUFFER_MAX_BYTES && start < entries.length - 1) {
    // Passing the frame's position hoists it: it is retained, so its bytes
    // stay counted and this step frees nothing. It still advances.
    if (start !== newestSnapshot) bytes -= entries[start].bytes;
    start++;
  }

  if (start === 0) return entries;
  const kept = entries.slice(start);
  return newestSnapshot >= 0 && newestSnapshot < start
    ? [entries[newestSnapshot], ...kept]
    : kept;
}

// ── A RECORDING TOO SHORT TO WATCH IS WORSE THAN NO RECORDING ───────────────
// A bounce is three seconds of a page loading. Uploading it costs a recording's
// worth of pool weight and produces something nobody can learn anything from,
// and it BURIES the sessions that matter: a replay list where nine of ten rows
// are two-second bounces is a list people stop opening.
//
// Enforced at STOP, not at start — you cannot know how long a session will be
// when it begins. So the first chunks are held rather than sent, and discarded
// entirely if the session never reaches the floor.
const MIN_DURATION_MS = 5_000;

type ReplayLine = Record<string, unknown>;

interface RecorderState {
  lines: ReplayLine[];
  approxBytes: number;
  seq: number;
  sentBytes: number;
  startedAt: string;
  startedMs: number;
  lastSnapshotMs: number;
  lastActivityMs: number;
  dirty: boolean;
  idle: boolean;
  hasSnapshotInChunk: boolean;
  stopped: boolean;
  /** Recording into the pre-buffer and uploading NOTHING, until one of
   *  `triggers` fires. False for every caller who configured no triggers, which
   *  is what keeps `session_replay: true` byte-identical to what it was. */
  armed: boolean;
  buffer: PrebufferEntry[];
  triggers: Set<string>;
}

let state: RecorderState | null = null;

/** Serialise the page with every value a person typed replaced before the
 *  string exists. Works on a clone — the live DOM is never touched. */
export function maskedSnapshot(root: Document = document): string {
  const clone = root.documentElement.cloneNode(true) as HTMLElement;

  // Scripts do not replay; carrying them would re-run the customer's app
  // inside the player. Styles stay — a replay without CSS is unreadable.
  clone.querySelectorAll("script, noscript").forEach((el) => el.remove());

  // The live DOM holds typed values as PROPERTIES, not attributes — so read
  // the live elements and stamp masked ATTRIBUTES onto the clone, pairwise.
  // (querySelectorAll returns both lists in document order.)
  const liveInputs = root.documentElement.querySelectorAll("input, textarea, select");
  const cloneInputs = clone.querySelectorAll("input, textarea, select");
  cloneInputs.forEach((el, i) => {
    const live = liveInputs[i] as HTMLInputElement | undefined;
    const len = Math.min(live?.value?.length ?? 0, 16);
    if (el instanceof HTMLInputElement) {
      if (el.type === "checkbox" || el.type === "radio") {
        if ((live as HTMLInputElement)?.checked) el.setAttribute("checked", "");
        else el.removeAttribute("checked");
      } else {
        el.setAttribute("value", "•".repeat(len));
      }
    } else if (el instanceof HTMLTextAreaElement) {
      el.textContent = "•".repeat(len);
    } else if (el instanceof HTMLSelectElement) {
      // A chosen option is content, not input — but mask it the same way:
      // which plan you picked can be as personal as what you typed.
      el.querySelectorAll("option").forEach((o) => o.removeAttribute("selected"));
    }
  });

  // The customer's own escape hatch for anything the defaults miss.
  clone.querySelectorAll("[somar-mask], [data-somar-mask]").forEach((el) => {
    el.textContent = "▪▪▪";
  });

  return "<!doctype html>" + clone.outerHTML;
}

/// Any real interaction. Marks the session live again and, if it had gone
/// idle, takes a fresh snapshot — the DOM may have changed completely while
/// we were not recording, so resuming mid-stream would replay a lie.
function markActive(): void {
  if (!state || state.stopped) return;
  state.lastActivityMs = performance.now();
  if (state.idle) {
    state.idle = false;
    debugLog("session replay resumed");
    takeSnapshot("resume");
  }
}

function push(line: ReplayLine): void {
  if (!state || state.stopped || state.idle) return;
  const bytes = JSON.stringify(line).length;

  // ⚠️ ARMED LINES GO TO THE BUFFER **ALREADY MASKED**, because they are masked
  // by whoever built them (`maskedSnapshot` runs inside `takeSnapshot`, before
  // the string exists) and there is no second pass on the way out. Masking on
  // FLUSH would mean the raw value sat in the page's heap for up to 30 seconds,
  // where a crash dump, a heap snapshot or a debugger would hand it straight to
  // whoever was looking — which is precisely the exposure record-time masking
  // exists to make impossible. There is no code path from here that can mask.
  if (state.armed) {
    state.buffer.push({ line, bytes });
    state.buffer = trimPrebuffer(state.buffer, offsetMs());
    return;
  }

  state.lines.push(line);
  state.approxBytes += bytes;
  // Set HERE and not in takeSnapshot: the flag means "this chunk contains a
  // frame", and a snapshot that was buffered (armed) or dropped (idle) never
  // reached a chunk. Setting it at the call site announced a snapshot the
  // envelope did not carry.
  if (line.t === "snapshot") state.hasSnapshotInChunk = true;
  if (state.approxBytes >= FLUSH_AT_BYTES) void flushChunk("size");
}

function offsetMs(): number {
  return state ? Math.max(0, Math.round(performance.now() - state.startedMs)) : 0;
}

function takeSnapshot(reason: string): void {
  if (!state || state.stopped) return;
  state.lastSnapshotMs = performance.now();
  state.dirty = false;
  push({
    t: "snapshot",
    ms: offsetMs(),
    reason,
    url: location.href,
    w: window.innerWidth,
    h: window.innerHeight,
    html: maskedSnapshot(),
  });
}

async function gzipBase64(text: string): Promise<string | null> {
  try {
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
    const buffer = await new Response(stream).arrayBuffer();
    let binary = "";
    const bytes = new Uint8Array(buffer);
    // Chunked — String.fromCharCode(...bytes) overflows the arg limit on the
    // exact payloads replay produces.
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  } catch (e) {
    debugLog("replay gzip failed", e);
    return null;
  }
}

let sending = false;

async function flushChunk(reason: string, config?: Config): Promise<void> {
  const cfg = config ?? activeConfig;
  if (!state || !cfg || sending || state.lines.length === 0) return;

  // ⚠️ EXPLICIT, THOUGH `lines` IS ALWAYS EMPTY WHILE ARMED. Every armed line
  // goes to the buffer inside `push`, so this is unreachable today — and it is
  // exactly the guard that stops the feature failing OPEN the day something
  // appends to `state.lines` without going through push(). "Uploads nothing
  // until a trigger fires" is the whole promise; an accidental upload is a
  // recording of a session the customer was never going to be billed for.
  if (state.armed) return;

  // ── THE MINIMUM DURATION, ENFORCED HERE AND NOT AT START ──────────────────
  // You cannot know how long a session will be when it begins, so the floor has
  // to be checked at SEND time. A bounce — three seconds of a page loading —
  // costs a full recording's pool weight (2,500x an event) and produces
  // something nobody can learn from, while burying the sessions that matter: a
  // replay list where nine rows in ten are two-second bounces is a list people
  // stop opening.
  //
  // ⚠️ `seq === 0` GATES IT, NOT THE DURATION ALONE. Once a chunk has gone the
  // session is established and every later chunk must follow it, floor or no
  // floor — dropping chunk 3 of a long session because of a duration check would
  // punch a hole in the middle of a recording that is already being watched. So
  // this only ever refuses the FIRST chunk.
  //
  // The `unload` reason is deliberately NOT exempted. That is exactly the path a
  // bounce takes — arrive, leave, pagehide — and exempting it would let through
  // the only sessions this floor exists to stop.
  //
  // ⚠️ AND `trigger` IS NOT EXEMPTED EITHER, MEASURED FROM SESSION START. A
  // trigger 200 ms in is the MOST common bounce there is: a page that throws on
  // load and a person who leaves. If they are gone by 400 ms the recording is
  // 400 ms long and there is nothing in it to watch, pre-roll or not — the floor
  // exists for exactly that session and a trigger does not make it watchable.
  //
  // It costs nothing, because this HOLDS rather than DISCARDS: the released
  // pre-roll stays in `state.lines` and goes out on the next interval flush or
  // on pagehide, so a trigger at 200 ms in a session that lasts six seconds
  // ships everything including the pre-roll. The floor delays a first chunk; it
  // never truncates one.
  //
  // Measured from `startedMs` and NOT from the trigger, because the pre-buffer
  // means the chunk's content genuinely begins at session start — session age is
  // therefore the honest measure of how much there is to watch. Measuring from
  // the trigger would make a session hold a five-second pre-roll for another
  // five seconds to clear a floor it had already cleared.
  if (state.seq === 0 && performance.now() - state.startedMs < MIN_DURATION_MS) {
    debugLog(`replay: ${reason} chunk held — session is under ${MIN_DURATION_MS}ms`);
    return;
  }

  sending = true;
  const lines = state.lines;
  const hadSnapshot = state.hasSnapshotInChunk;
  state.lines = [];
  state.approxBytes = 0;
  state.hasSnapshotInChunk = false;
  const seq = state.seq++;

  try {
    const body = await gzipBase64(lines.map((l) => JSON.stringify(l)).join("\n"));
    if (body === null) return; // logged; the session simply has a gap

    state.sentBytes += body.length;
    if (state.sentBytes > SESSION_CAP_BYTES) {
      // Say so IN the recording — a session that silently stops reads as a
      // user who left, which is a wrong fact, not a saving.
      state.stopped = true;
      debugLog(`replay stopped: session exceeded ${SESSION_CAP_BYTES} bytes`);
    }

    const envelope = {
      api_key: cfg.apiKey,
      session_id: sessionID(),
      distinct_id: distinctID(),
      chunk_id: uuid(),
      seq,
      started_at: state.startedAt,
      offset_ms: lines.length ? (lines[0].ms as number) ?? 0 : 0,
      events_count: lines.length,
      has_snapshot: hadSnapshot,
      url: location.href,
      capped: state.stopped,
      body,
    };
    const res = await fetch(`${cfg.host}/replay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(envelope),
      keepalive: reason === "unload",
    });
    if (!res.ok) debugLog(`replay chunk refused (${res.status})`);
  } catch (e) {
    // Replay is best-effort BY DESIGN: a lost chunk is a gap in a recording,
    // never a retry queue competing with the events pipeline for the network.
    debugLog("replay chunk failed", e);
  } finally {
    sending = false;
  }
}

let activeConfig: Config | null = null;

/**
 * An event was captured. If it is one of this session's triggers, the held
 * pre-roll goes out and the recording becomes a normal, uploading one.
 *
 * Called for EVERY event, including the `$` platform ones — `$error` is the
 * case the pre-buffer exists for, and it is not reachable through `capture()`
 * because the `$` namespace is reserved. A no-op unless triggers were
 * configured, so the unarmed path costs one boolean.
 */
export function noteReplayEvent(name: string): void {
  if (!state || state.stopped || !state.armed) return;
  if (!state.triggers.has(name)) return;

  state.armed = false;
  const entries = state.buffer;
  state.buffer = [];

  // ⚠️ LEADING LINES WITH NO FRAME BEFORE THEM ARE DROPPED, NOT SHIPPED. The
  // size bound can evict the buffer's only snapshot; interactions older than
  // the oldest surviving frame cannot be rendered against anything, so sending
  // them costs pool weight for a prefix that plays as a blank screen.
  let from = entries.findIndex((e) => e.line.t === "snapshot");
  if (from < 0) from = entries.length;
  const dropped = from;
  for (let i = from; i < entries.length; i++) push(entries[i].line);

  debugLog(`session replay triggered by "${name}" — ` +
    `${entries.length - dropped} buffered line(s) released` +
    (dropped ? `, ${dropped} unrenderable line(s) dropped` : ""));

  // The reason the recording exists, in the recording. Without it a viewer sees
  // a session that starts thirty seconds before nothing in particular.
  push({ t: "trigger", ms: offsetMs(), event: name });

  // Only when the buffer carried no frame at all — otherwise this is a second
  // copy of a snapshot already in the same chunk.
  if (!state.hasSnapshotInChunk) takeSnapshot("trigger");

  void flushChunk("trigger");
}

/** Wire the recorder up. Called from init() only when the customer passed
 *  `session_replay: true`.
 *
 *  `samplePct` is 1–100 and defaults to 100, which is what every existing
 *  caller gets — the option is additive, so nobody's recording silently stops
 *  when they upgrade. Choosing a number is how they turn the cost down.
 *
 *  `triggerEvents` is `undefined` for every existing caller, and PRESENCE is
 *  what arms — see the empty-array note below. */
export function startReplay(
  config: Config,
  samplePct = 100,
  triggerEvents?: readonly string[],
): void {
  if (typeof CompressionStream === "undefined") {
    debugLog("session replay off: CompressionStream unsupported in this browser");
    return;
  }
  if (state) return;

  // ── THE SAMPLE DECISION, ONCE PER SESSION ─────────────────────────────────
  // Clamped rather than validated: a customer who typed 0 meant "off" and one
  // who typed 500 meant "everything", and refusing to record over a typo is a
  // worse outcome than honouring the obvious intent. 0 IS off — the only value
  // that means "record nothing" — so it is not clamped up to 1.
  //
  // ⚠️ AND IT IS FIRST: SAMPLING GATES THE TRIGGER, A TRIGGER NEVER OVERRIDES
  // SAMPLING. The order is the whole cost story, so it is decided here and not
  // left to whichever check happens to run first.
  //
  // A recording is weighted 2,500 in the signals pool, so the sample rate is
  // not a preference — it is the DIAL THAT BOUNDS THE BILL. Let a trigger
  // override it and `sample_pct: 5` + `["$error"]` means "5% of sessions, PLUS
  // every session that errors": on a page with a 20% error rate that is ~24% of
  // sessions, five times what the customer configured. And error rates SPIKE,
  // so the overrun is largest on exactly the day nobody is watching the bill. A
  // ceiling an event in the customer's own app can lift is not a ceiling.
  //
  // The cost of this order is real and much smaller: at `pct: 5` you see 5% of
  // the erroring sessions rather than all of them. Sampling is independent of
  // behaviour, so those 5% are representative — and the configuration that
  // means "record every session that errors" is spelled `sample_pct: 100` plus
  // a trigger, which is the CHEAPEST honest setup there is: a session that
  // never fires the trigger uploads nothing at all. The pre-buffer is what
  // makes that affordable, so the dial and the trigger are complements rather
  // than two ways to say the same thing.
  //
  // It also means an out-of-sample session never buffers, so a page outside the
  // sample pays no memory for a feature it will never use.
  const pct = Math.max(0, Math.min(100, Math.round(samplePct)));
  if (pct <= 0) {
    debugLog("session replay off: sample rate is 0");
    return;
  }
  if (pct < 100 && replayBucket(sessionID()) >= pct) {
    // Not an error and not a warning. Being outside the sample is the NORMAL
    // case at 10%, and logging it as anything louder trains people to ignore
    // the log.
    debugLog(`session replay: this session is outside the ${pct}% sample`);
    return;
  }
  activeConfig = config;

  // ⚠️ PRESENCE ARMS, NOT A NON-EMPTY LIST. `undefined` is every existing
  // caller and behaves exactly as it did before this existed. An EXPLICIT empty
  // array is a well-formed statement — "nothing starts a recording" — and the
  // safe reading of a statement about cost is the cheap one: falling back to
  // "record and upload everything" would bill a customer for the whole session
  // off a list they emptied on purpose. It is said out loud below, because a
  // recorder that will never upload is worth one line in the log.
  const armed = triggerEvents !== undefined;
  // Normalised the same way `capture()` normalises the name it enqueues, or a
  // trigger named the way the customer writes their call ("Checkout Failed")
  // would be compared against the normalised name and never match.
  const triggers = new Set(
    (triggerEvents ?? [])
      .filter((n): n is string => typeof n === "string")
      .map((n) => normaliseEventName(n))
      .filter((n) => n !== ""),
  );

  state = {
    lines: [],
    approxBytes: 0,
    seq: 0,
    sentBytes: 0,
    startedAt: new Date().toISOString(),
    startedMs: performance.now(),
    lastSnapshotMs: 0,
    lastActivityMs: performance.now(),
    dirty: false,
    idle: false,
    hasSnapshotInChunk: false,
    stopped: false,
    armed,
    buffer: [],
    triggers,
  };

  takeSnapshot("start");

  const observer = new MutationObserver(() => {
    // A mutation is NOT activity: an animation, a polling widget or a clock
    // mutates forever with nobody there. Only real input counts.
    if (!state || state.stopped || state.idle) return;
    state.dirty = true;
    if (performance.now() - state.lastSnapshotMs >= SNAPSHOT_MIN_MS) {
      takeSnapshot("mutation");
    }
  });
  observer.observe(document.documentElement, {
    childList: true, subtree: true, attributes: true, characterData: true,
  });

  // A mutation burst that then goes quiet still deserves its final frame.
  setInterval(() => {
    if (state?.dirty && performance.now() - state.lastSnapshotMs >= SNAPSHOT_MIN_MS) {
      takeSnapshot("settle");
    }
  }, SNAPSHOT_MIN_MS);

  document.addEventListener("click", (e) => {
    markActive();
    push({ t: "click", ms: offsetMs(), x: e.clientX, y: e.clientY });
  }, { capture: true, passive: true });

  // Typing is activity, and only that — no key VALUES are recorded here or
  // anywhere; the masked snapshot is the only place text ever appears.
  document.addEventListener("keydown", markActive, { capture: true, passive: true });

  let scrollScheduled = false;
  window.addEventListener("scroll", () => {
    if (scrollScheduled) return;
    scrollScheduled = true;
    setTimeout(() => {
      scrollScheduled = false;
      markActive();
      push({ t: "scroll", ms: offsetMs(), x: window.scrollX, y: window.scrollY });
    }, 100);
  }, { capture: true, passive: true });

  window.addEventListener("resize", () => {
    push({ t: "resize", ms: offsetMs(), w: window.innerWidth, h: window.innerHeight });
  });

  // SPA navigation mutates the DOM (the observer sees it), but the URL change
  // itself is a fact the timeline wants labelled.
  window.addEventListener("popstate", () => {
    push({ t: "nav", ms: offsetMs(), url: location.href });
  });

  // The idle check: flush what we have, then stop recording until something
  // happens. Deliberately does NOT end the session — the SDK's own 30-minute
  // session window decides that; this only stops the camera.
  setInterval(() => {
    if (!state || state.stopped || state.idle) return;
    if (performance.now() - state.lastActivityMs >= IDLE_STOP_MS) {
      void flushChunk("idle");
      state.idle = true;
      debugLog("session replay paused — no interaction for 5 minutes");
    }
  }, 30_000);

  setInterval(() => void flushChunk("interval"), FLUSH_EVERY_MS);
  window.addEventListener("pagehide", () => void flushChunk("unload"));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void flushChunk("unload");
  });

  if (!armed) {
    debugLog("session replay recording (masked, opt-in)");
  } else if (triggers.size > 0) {
    debugLog(`session replay ARMED (masked, opt-in) — holding the last ` +
      `${PREBUFFER_MS}ms in memory and uploading nothing until one of: ` +
      `${[...triggers].join(", ")}`);
  } else {
    debugLog("session replay ARMED with no trigger events — nothing will ever " +
      "be uploaded for this session. Name the events that should start a " +
      "recording, e.g. session_replay_trigger_events: [\"$error\"].");
  }
}

/** Test seam: the pre-buffer as it sits in memory, one JSON string per held
 *  line. Present so the masked-before-buffered property can be asserted against
 *  the BUFFER rather than inferred from an upload — the exposure that property
 *  guards against is a heap dump, and a heap dump reads this, not the wire.
 *  Not public API. */
export function replayBufferLines(): string[] {
  return (state?.buffer ?? []).map((e) => JSON.stringify(e.line));
}
