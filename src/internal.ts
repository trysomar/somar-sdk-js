// Shared internals: storage, ids, session management, and the event queue.

export type Props = Record<string, unknown>;

// ── Debug ────────────────────────────────────────────────────────────────────
// The SDK swallows every error by design — analytics must never break the host
// app. Swallowing SILENTLY, though, makes integration problems invisible. The
// debug flag is the seam: off (default) nothing is logged; on, every swallowed
// failure is reported. It is the ONLY channel through which the SDK surfaces
// its own errors. Lives here because everything imports internal and nothing
// internal imports back — no cycle.
let debugEnabled = false;
export function setDebug(on: boolean): void { debugEnabled = on; }
export function debugLog(...parts: unknown[]): void {
  if (!debugEnabled) return;
  try { console.warn("[somar]", ...parts); } catch { /* no console */ }
}

/** One event exactly as it goes on the wire — the shape a `before_send` hook
 *  receives and may modify. See docs/event-contract.md §1. */
export interface SomarEvent {
  event_id: string;
  name: string;
  distinct_id: string;
  session_id: string | null;
  ts: string;
  props: Props;
  context: Props;
}

/** @deprecated Use `SomarEvent`. Kept so existing type imports still resolve. */
export type QueuedEvent = SomarEvent;

export interface Config {
  apiKey: string;
  host: string;
  flushAt: number;
  flushIntervalMs: number;
  autoPageviews: boolean;
}

const STORAGE_PREFIX = "somar_";
const SESSION_IDLE_MS = 30 * 60_000;
const MAX_QUEUE = 500;
const BASE_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;
const GZIP_MIN_BYTES = 1_024;

type SendResult =
  | { kind: "ok" }
  | { kind: "drop" }
  | { kind: "retry"; afterMs?: number };

/** Compress when the browser can and the payload is worth it. Falls back to
 *  plain JSON everywhere else — the endpoint accepts both. */
async function maybeGzip(payload: string):
  Promise<{ data: BodyInit; headers: Record<string, string> }> {
  const plain = { data: payload, headers: { "Content-Type": "application/json" } };
  if (typeof CompressionStream === "undefined" || payload.length < GZIP_MIN_BYTES) return plain;
  try {
    const stream = new Blob([payload]).stream().pipeThrough(new CompressionStream("gzip"));
    const data = await new Response(stream).blob();
    return {
      data,
      headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" },
    };
  } catch (e) {
    debugLog("gzip unavailable, sending uncompressed", e);
    return plain;
  }
}

export function storageGet(key: string): string | null {
  try { return localStorage.getItem(STORAGE_PREFIX + key); }
  catch (e) { debugLog("storage read failed", e); return null; }
}

export function storageSet(key: string, value: string): void {
  try { localStorage.setItem(STORAGE_PREFIX + key, value); }
  catch (e) { debugLog("storage write failed (private mode or quota)", e); }
}

export function storageRemove(key: string): void {
  try { localStorage.removeItem(STORAGE_PREFIX + key); } catch { /* private mode */ }
}

export function uuid(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

// ── Identity ─────────────────────────────────────────────────────────────────
// An anonymous distinct_id survives until identify() names the person; the
// $identify event carries both so the server can stitch them.

export function distinctID(): string {
  let id = storageGet("distinct_id");
  if (!id) {
    id = uuid();
    storageSet("distinct_id", id);
  }
  return id;
}

// ── Session ──────────────────────────────────────────────────────────────────
// 30 minutes of inactivity rotates the session, matching the server rollup.

export function sessionID(): string {
  const now = Date.now();
  const raw = storageGet("session");
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { id: string; at: number };
      if (now - parsed.at < SESSION_IDLE_MS) {
        storageSet("session", JSON.stringify({ id: parsed.id, at: now }));
        return parsed.id;
      }
    } catch { /* fall through to a fresh session */ }
  }
  const id = uuid();
  storageSet("session", JSON.stringify({ id, at: now }));
  return id;
}

// ── Queue ────────────────────────────────────────────────────────────────────
// In-memory queue mirrored to localStorage so a closed tab loses nothing;
// flush on size, on a timer, and on page-hide via sendBeacon.

export class EventQueue {
  private queue: QueuedEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private flushing = false;

  constructor(private config: Config) {
    const saved = storageGet("queue");
    if (saved) {
      try { this.queue = (JSON.parse(saved) as QueuedEvent[]).slice(0, MAX_QUEUE); }
      catch { this.queue = []; }
      storageRemove("queue");
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") this.flushBeacon();
      });
    }
  }

  add(event: QueuedEvent): void {
    this.queue.push(event);
    if (this.queue.length > MAX_QUEUE) this.queue = this.queue.slice(-MAX_QUEUE);
    this.persist();
    if (this.queue.length >= this.config.flushAt) {
      void this.flush();
    } else if (!this.timer) {
      this.timer = setTimeout(() => void this.flush(), this.config.flushIntervalMs);
    }
  }

  private persist(): void {
    storageSet("queue", JSON.stringify(this.queue));
  }

  private takeBatch(): QueuedEvent[] {
    const batch = this.queue.slice(0, 100);
    this.queue = this.queue.slice(batch.length);
    this.persist();
    return batch;
  }

  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.flushing || this.queue.length === 0) return;
    this.flushing = true;
    try {
      while (this.queue.length > 0) {
        const batch = this.takeBatch();
        const result = await this.send(batch);
        if (result.kind === "ok") {
          this.attempt = 0;
          continue;
        }
        if (result.kind === "drop") {
          // The server rejected this batch for a reason retrying can never
          // fix (4xx). takeBatch already removed it; dropping is the honest
          // outcome — hoarding it would block every later event forever.
          this.attempt = 0;
          this.persist();
          continue;
        }
        // Retryable: put the batch back, front of the queue, and wait.
        this.queue = batch.concat(this.queue).slice(0, MAX_QUEUE);
        this.persist();
        this.timer = setTimeout(() => void this.flush(), this.nextDelay(result.afterMs));
        return;
      }
    } finally {
      this.flushing = false;
    }
  }

  /** Exponential backoff with jitter, or exactly what Retry-After asked for.
   *  Jitter matters: without it every client that went offline together comes
   *  back in the same millisecond. */
  private nextDelay(afterMs?: number): number {
    if (afterMs !== undefined) { this.attempt = 0; return Math.min(afterMs, MAX_BACKOFF_MS); }
    this.attempt += 1;
    const ceiling = Math.min(BASE_BACKOFF_MS * 2 ** (this.attempt - 1), MAX_BACKOFF_MS);
    return Math.round(ceiling / 2 + Math.random() * (ceiling / 2));
  }

  private async send(batch: QueuedEvent[]): Promise<SendResult> {
    try {
      const payload = JSON.stringify({ api_key: this.config.apiKey, events: batch });
      const body = await maybeGzip(payload);
      const res = await fetch(this.config.host, {
        method: "POST",
        headers: body.headers,
        body: body.data,
      });
      if (res.ok) return { kind: "ok" };
      if (res.status === 401) {
        this.queue = []; this.persist();          // bad key: stop hoarding
        return { kind: "ok" };
      }
      if (res.status === 429) {
        const header = res.headers.get("retry-after");
        const seconds = header ? Number(header) : NaN;
        return { kind: "retry", afterMs: Number.isFinite(seconds) ? seconds * 1000 : undefined };
      }
      // Every other 4xx is permanent: malformed body, oversized batch, bad
      // encoding. Retrying re-sends the identical bytes to the identical
      // verdict, forever, while newer events queue behind it.
      if (res.status >= 400 && res.status < 500) return { kind: "drop" };
      return { kind: "retry" };                    // 5xx: ours to fix, keep them
    } catch (e) {
      debugLog("send failed, will retry", e);
      return { kind: "retry" };                    // offline
    }
  }

  /// Last-gasp delivery when the page hides; sendBeacon survives unload.
  flushBeacon(): void {
    if (this.queue.length === 0 || typeof navigator === "undefined" || !navigator.sendBeacon) return;
    const batch = this.takeBatch();
    const payload = JSON.stringify({ api_key: this.config.apiKey, events: batch });
    // text/plain, NOT application/json. application/json is not a CORS-safelisted
    // content type, so it triggers a preflight — and a preflight cannot reliably
    // complete while the page is unloading. The beacon is then dropped and the
    // events are gone, intermittently, in a way that looks like "sometimes it
    // doesn't work". The server reads the body with JSON.parse(raw.text) and
    // never inspects Content-Type, so a simple type costs us nothing.
    if (!navigator.sendBeacon(this.config.host, new Blob([payload], { type: "text/plain" }))) {
      this.queue = batch.concat(this.queue);
      this.persist();
    }
  }
}
