# Somar SDK for the web

Send your product's events, sessions, errors, and feature-flag reads to your Somar workspace — where they become live analytics pages, AI insights, and automations.

## Install

### Script tag

```html
<script src="https://cdn.trysomar.com/sdk/somar.js"></script>
<script>
  somar.somar.init({ apiKey: "somar_pk_…" });
</script>
```

### npm

```bash
npm install @somar/sdk
```

```ts
import somar from "@somar/sdk";

somar.init({ apiKey: "somar_pk_…" });
```

Find your project key in Somar → Settings → Product SDK. The key is a public, ingestion-scoped credential — safe to ship in client code.

## Use

```ts
somar.capture("signup_completed", { plan: "pro" });   // something happened
somar.identify("user-42", { name: "Ada" });           // who this is
somar.group("company", "acme-inc");                   // their organisation
somar.page();                                          // sent automatically on navigation

if (somar.isEnabled("new-onboarding")) {              // feature flags
  // …
}

somar.captureRevenue(49, { currency: "AUD", plan: "builder" });
somar.register({ app_area: "dashboard" });            // persistent properties
somar.optOut();                                        // honour a privacy request
somar.captureError(err);                               // errors (window errors are automatic)
somar.reset();                                         // on logout
```

Events batch (20 events / 10 s) and survive page closes via `sendBeacon` and a localStorage queue. Sessions rotate after 30 minutes of inactivity. The SDK automatically captures privacy-scrubbed page context, attribution, device/browser context, errors, and Core Web Vitals. Enable privacy-safe click/form autocapture explicitly with `autocapture: true`; it records structural element metadata and `data-somar-*` attributes, never field values or element text.

## Build

```bash
npm install
npm run build     # dist/index.js (ESM), dist/index.cjs, dist/index.global.js (script tag)
```

Open `example/index.html` from a local server to test end-to-end.
