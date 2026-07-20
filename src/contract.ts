// The enforced event contract (docs/event-contract.md · docs/event-contract.json
// at the monorepo root). Values are vendored because the SDK ships standalone;
// parity with the canonical JSON is asserted by capture-verification.mjs, so a
// drift here fails `npm test`.

import { Props } from "./internal";

export const CONTRACT = {
  max_batch: 100,
  max_body_bytes: 524288,
  max_event_bytes: 65536,
  max_event_name_len: 200,
  max_distinct_id_len: 200,
  min_distinct_id_len: 2,
  max_session_id_len: 200,
  max_string_value_len: 8192,
  max_property_depth: 6,
  future_ts_tolerance_hours: 24,
  quarantine_retention_days: 30,
  blocked_distinct_ids: [
    "0", "[object object]", "anonymous", "distinct_id", "distinctid",
    "email", "false", "guest", "id", "nan", "none", "not_authenticated",
    "null", "true", "undefined",
  ],
};

// Misuse warns once per offender, then stays silent — never throws, never spams.
const warned = new Set<string>();
export function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  try { console.warn(`[somar] ${message}`); } catch { /* no console */ }
}

/** Recursively redact any property whose KEY matches one of `keys`
 *  (case-insensitive). Runs before `before_send`, so a hook sees masked data
 *  too — masking is a floor, not something a hook can accidentally undo. */
export function maskProps(value: unknown, keys: string[], depth = 0): unknown {
  if (keys.length === 0 || depth >= CONTRACT.max_property_depth) return value;
  if (Array.isArray(value)) return value.map((v) => maskProps(v, keys, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Props = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = keys.some((m) => m.toLowerCase() === k.toLowerCase())
        ? "[masked]" : maskProps(v, keys, depth + 1);
    }
    return out;
  }
  return value;
}

/** Contract §3: strip control chars, collapse whitespace, trim, cap at 200.
 *  Case- and separator-preserving — sdk.events.<name> metrics key on the
 *  exact name, so folding case would re-key customers' metrics. */
export function normaliseEventName(name: string): string {
  // eslint-disable-next-line no-control-regex
  return String(name).replace(/[\x00-\x1f\x7f]/g, "").replace(/\s+/g, " ").trim()
    .slice(0, CONTRACT.max_event_name_len);
}

function sanitiseValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") return value.slice(0, CONTRACT.max_string_value_len);
  if (value !== null && typeof value === "object") {
    // Contract §5: an object or array at max depth is cut, not sent.
    if (depth >= CONTRACT.max_property_depth) return "[somar:truncated]";
    if (Array.isArray(value)) return value.map((v) => sanitiseValue(v, depth + 1));
    const out: Props = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitiseValue(v, depth + 1);
    return out;
  }
  return value;
}

/** Contract §4/§5: customer-supplied properties. `$` keys are Somar's reserved
 *  namespace — stripped (with a one-time warning) so a caller can never forge
 *  or override a platform property; strings and nesting are bounded. Internal
 *  SDK code adds its own `$` properties AFTER this runs. */
export function sanitiseProps(props: Props): Props {
  const out: Props = {};
  // A non-object here is a caller mistake, most often `captureRevenue(49,
  // "USD", {...})` — the old three-argument shape. Object.entries("USD")
  // yields [["0","U"],["1","S"],["2","D"]], so without this guard the event
  // ships indexed garbage as properties and the real props are lost SILENTLY.
  // Say so once and drop it, rather than inventing data.
  if (props !== null && props !== undefined
      && (typeof props !== "object" || Array.isArray(props))) {
    warnOnce("props:not-an-object",
      `properties must be an object — received ${Array.isArray(props) ? "an array" : typeof props}, which was ignored. If you meant a currency, pass it as a property: captureRevenue(49, { currency: "USD" }).`);
    return out;
  }
  for (const [key, value] of Object.entries(props ?? {})) {
    if (key.startsWith("$")) {
      warnOnce(`prop:${key}`, `"${key}" is a reserved Somar property and was dropped — the $ namespace is platform-only (see event-contract.md §4).`);
      continue;
    }
    out[key] = sanitiseValue(value, 1);
  }
  return out;
}
