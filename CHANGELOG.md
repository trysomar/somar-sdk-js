# Changelog

## 0.4.0

**Breaking: autocapture is now opt-in.**

`autocapture` defaults to **false**. Clicks and form submissions are no longer
recorded unless you ask for them:

```js
somar.init({ apiKey: "somar_pk_…", autocapture: true });
```

Everything else the SDK records is behaviour you named by calling `capture()`,
or a lifecycle event you can switch off. Autocapture records interactions you
did not name, so it is now a deliberate choice. If you installed 0.3.x and want
the previous behaviour, add `autocapture: true` — nothing else changes.

### Added

- **`before_send`** — last look at every event before it is queued. Return the
  event to send it, mutate it first, or return `null` to drop it. If the hook
  throws, the event is **dropped**: a redaction hook that failed must not fall
  through to sending unredacted data.
- **`mask`** — property keys to redact anywhere in `props`/`context`,
  case-insensitive and recursive. Runs *before* `before_send`, so masking is a
  floor a hook cannot accidentally undo.
- **`debug`** — the SDK swallows every error by design; this is the one channel
  that reports them. Off by default.
- `setPersonProperties(props, once)` — person profiles (`$set` / `$set_once`).
- Exported types: `SomarEvent`, `Props`, and the enforced `CONTRACT`.

### Changed

- `identify()` with a **different** user than this device last identified as now
  rotates the anonymous id first (as `reset()` would), so two people sharing a
  browser are never merged into one person.
- `reset()` clears super properties and the remembered user, and **keeps** the
  opt-out preference — a privacy choice belongs to the device, not the account.
- Retry policy: 4xx is dropped (never retried), 429 waits for `Retry-After`,
  5xx and offline retry with exponential backoff **and jitter**.
- Batches over 1 KB are gzipped where the runtime supports it.
- `$lib_version` is injected from `package.json` at build time.
- Reserved-namespace enforcement: `$`-prefixed event names and property keys
  supplied by callers are refused with a one-time warning, so a customer can
  never forge or override a platform property.

## 0.3.0

Initial public release.
