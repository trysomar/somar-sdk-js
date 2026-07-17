// Somar SDK for the web.
//
//   import somar from "@somar/sdk";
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
  distinctID,
  sessionID,
  storageGet,
  storageRemove,
  storageSet,
  uuid,
} from "./internal";

const DEFAULT_HOST = "https://dkdrkjndprldmthdkxxk.supabase.co/functions/v1/sdk-ingest";

interface InitOptions {
  apiKey: string;
  host?: string;
  flushAt?: number;
  flushIntervalMs?: number;
  /** Capture $pageview on init and on History API navigation. Default true. */
  autoPageviews?: boolean;
  /** Capture window errors and unhandled rejections as $error. Default true. */
  autoErrors?: boolean;
}

interface FlagValue { enabled: boolean; payload: unknown }

let config: Config | null = null;
let queue: EventQueue | null = null;
let flags: Record<string, FlagValue> = {};
let flagsLoaded = false;
const flagsLoadedCallbacks: Array<(flags: Record<string, FlagValue>) => void> = [];
const flagExposuresSent = new Set<string>();

function context(): Props {
  if (typeof window === "undefined") return { $lib: "somar-js" };
  return {
    $lib: "somar-js",
    $current_url: window.location?.href,
    $referrer: document.referrer || undefined,
    $screen_width: window.screen?.width,
    $screen_height: window.screen?.height,
    $user_agent: navigator.userAgent,
  };
}

function enqueue(name: string, props: Props = {}): void {
  if (!config || !queue) return;
  queue.add({
    event_id: uuid(),
    name,
    distinct_id: distinctID(),
    session_id: sessionID(),
    ts: new Date().toISOString(),
    props,
    context: context(),
  });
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
    const res = await fetch(url);
    if (res.ok) {
      const body = await res.json() as { flags?: Record<string, FlagValue> };
      flags = body.flags ?? {};
      storageSet("flags", JSON.stringify(flags));
    }
  } catch { /* the cache (or empty flags) stands */ }
  flagsLoaded = true;
  for (const cb of flagsLoadedCallbacks.splice(0)) cb(flags);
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

export const somar = {
  init(options: InitOptions): void {
    if (config) return;                       // second init is a no-op
    config = {
      apiKey: options.apiKey,
      host: (options.host ?? DEFAULT_HOST).replace(/\/$/, ""),
      flushAt: options.flushAt ?? 20,
      flushIntervalMs: options.flushIntervalMs ?? 10_000,
      autoPageviews: options.autoPageviews ?? true,
    };
    queue = new EventQueue(config);
    void loadFlags();
    if (options.autoErrors ?? true) hookErrors();
    if (config.autoPageviews && typeof window !== "undefined") {
      hookHistory();
      this.page();
    }
  },

  /** Name the current person. Anonymous history stitches to this id server-side. */
  identify(userID: string, props: Props = {}): void {
    enqueue("$identify", { $user_id: userID, $set: props });
  },

  /** Record something the person did. */
  capture(name: string, props: Props = {}): void {
    enqueue(name, props);
  },

  /** Alias for teams coming from track()-style SDKs. */
  track(name: string, props: Props = {}): void {
    this.capture(name, props);
  },

  /** A page view (sent automatically unless autoPageviews is off). */
  page(props: Props = {}): void {
    enqueue("$pageview", {
      $current_url: typeof window !== "undefined" ? window.location?.href : undefined,
      $title: typeof document !== "undefined" ? document.title : undefined,
      ...props,
    });
  },

  /** Attach the person to a company/team/organisation. */
  group(type: string, key: string, props: Props = {}): void {
    enqueue("$group", { $group_type: type, $group_key: key, $set: props });
  },

  /** Record an error by hand (window errors are captured automatically). */
  captureError(error: unknown): void {
    const err = error instanceof Error ? error : new Error(String(error));
    const topFrame = (err.stack ?? "").split("\n").slice(0, 2).join(" ");
    enqueue("$error", {
      $message: err.message,
      $stack: (err.stack ?? "").slice(0, 8000),
      $fingerprint: `${err.name}:${err.message}:${topFrame}`.slice(0, 500),
    });
  },

  /** The evaluated flag, or undefined before flags load / for unknown keys. */
  getFlag(key: string): FlagValue | undefined {
    const value = flags[key];
    if (value && !flagExposuresSent.has(key)) {
      flagExposuresSent.add(key);
      enqueue("$feature_flag_called", { $flag_key: key, $flag_enabled: value.enabled });
    }
    return value;
  },

  isEnabled(key: string): boolean {
    return this.getFlag(key)?.enabled ?? false;
  },

  /** Runs (immediately if already loaded) once flag evaluation is ready. */
  onFlagsLoaded(callback: (flags: Record<string, FlagValue>) => void): void {
    if (flagsLoaded) callback(flags);
    else flagsLoadedCallbacks.push(callback);
  },

  /** Push queued events to the server now. */
  flush(): Promise<void> {
    return queue?.flush() ?? Promise.resolve();
  },

  /** Forget this browser's identity — call on logout. */
  reset(): void {
    storageRemove("distinct_id");
    storageRemove("session");
    storageRemove("flags");
    flagExposuresSent.clear();
    flags = {};
  },
};

export default somar;
