// Shared internals: storage, ids, session management, and the event queue.

export type Props = Record<string, unknown>;

export interface QueuedEvent {
  event_id: string;
  name: string;
  distinct_id: string;
  session_id: string | null;
  ts: string;
  props: Props;
  context: Props;
}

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

export function storageGet(key: string): string | null {
  try { return localStorage.getItem(STORAGE_PREFIX + key); } catch { return null; }
}

export function storageSet(key: string, value: string): void {
  try { localStorage.setItem(STORAGE_PREFIX + key, value); } catch { /* private mode */ }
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
  private backoffMs = 0;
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
        const ok = await this.send(batch);
        if (!ok) {
          // Put the batch back and back off — the server told us to slow
          // down or the network is out. Dropped-event accounting from a 200
          // is NOT a failure; those events can never become acceptable.
          this.queue = batch.concat(this.queue).slice(0, MAX_QUEUE);
          this.persist();
          this.backoffMs = Math.min(this.backoffMs === 0 ? 2000 : this.backoffMs * 2, 60_000);
          this.timer = setTimeout(() => void this.flush(), this.backoffMs);
          return;
        }
        this.backoffMs = 0;
      }
    } finally {
      this.flushing = false;
    }
  }

  private async send(batch: QueuedEvent[]): Promise<boolean> {
    try {
      const res = await fetch(this.config.host, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: this.config.apiKey, events: batch }),
      });
      if (res.status === 401) { this.queue = []; this.persist(); return true; } // bad key: stop hoarding
      return res.ok;
    } catch {
      return false;
    }
  }

  /// Last-gasp delivery when the page hides; sendBeacon survives unload.
  flushBeacon(): void {
    if (this.queue.length === 0 || typeof navigator === "undefined" || !navigator.sendBeacon) return;
    const batch = this.takeBatch();
    const payload = JSON.stringify({ api_key: this.config.apiKey, events: batch });
    if (!navigator.sendBeacon(this.config.host, new Blob([payload], { type: "application/json" }))) {
      this.queue = batch.concat(this.queue);
      this.persist();
    }
  }
}
