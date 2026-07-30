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
  state.lines.push(line);
  state.approxBytes += JSON.stringify(line).length;
  if (state.approxBytes >= FLUSH_AT_BYTES) void flushChunk("size");
}

function offsetMs(): number {
  return state ? Math.max(0, Math.round(performance.now() - state.startedMs)) : 0;
}

function takeSnapshot(reason: string): void {
  if (!state || state.stopped) return;
  state.lastSnapshotMs = performance.now();
  state.dirty = false;
  state.hasSnapshotInChunk = true;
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

/** Wire the recorder up. Called from init() only when the customer passed
 *  `session_replay: true`. */
export function startReplay(config: Config): void {
  if (typeof CompressionStream === "undefined") {
    debugLog("session replay off: CompressionStream unsupported in this browser");
    return;
  }
  if (state) return;
  activeConfig = config;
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

  debugLog("session replay recording (masked, opt-in)");
}
