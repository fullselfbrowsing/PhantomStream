# PhantomStream Quickstarts

Use these paths when you want a live mirror quickly. They reuse the shipped
examples and package APIs instead of introducing a build step.

## Install

Prerequisites:

- Node.js 20 or newer for local demos and package validation.
- A browser with WebSocket support for viewer/source pages.
- Playwright installed only when using the Playwright/CDP path.

```bash
npm install @full-self-browsing/phantom-stream
```

Expected success signal: your project can import
`@full-self-browsing/phantom-stream/capture`,
`@full-self-browsing/phantom-stream/renderer`, and the other public subpaths.

Fast check:

```bash
node --input-type=module -e "await import('@full-self-browsing/phantom-stream/capture')"
```

## Embedded Loopback

Use this when the source page and mirror live in the same first-party app.
There is no relay and no network transport.

Prerequisites:

- A page that can run first-party JavaScript modules.
- A container element for the mirror.

Minimal wiring:

```js
import { CONTROL } from '@full-self-browsing/phantom-stream/protocol';
import { createCapture } from '@full-self-browsing/phantom-stream/capture';
import { createViewer } from '@full-self-browsing/phantom-stream/renderer';

function createLoopbackTransport() {
  const toViewer = new Set();
  const toCapture = new Set();
  const fanOut = (handlers, type, payload) => {
    queueMicrotask(() => handlers.forEach((handler) => handler(type, payload)));
  };
  return {
    captureTransport: { send: (type, payload) => fanOut(toViewer, type, payload) },
    viewerTransport: {
      send: (type, payload) => fanOut(toCapture, type, payload),
      onMessage: (handler) => {
        toViewer.add(handler);
        return () => toViewer.delete(handler);
      }
    },
    onControl: (handler) => {
      toCapture.add(handler);
      return () => toCapture.delete(handler);
    }
  };
}

const transport = createLoopbackTransport();
const viewer = createViewer({
  container: document.getElementById('mirror'),
  transport: transport.viewerTransport
});
const capture = createCapture({
  transport: transport.captureTransport,
  skipElement: (el) => !!el.closest('[data-phantomstream-host]')
});

transport.onControl((type) => {
  if (type === CONTROL.START) capture.start();
});
capture.start();
```

Expected success signal: the mirror iframe appears in the container and tracks
text or element changes in the same page.

Fast check: mark your host UI with `data-phantomstream-host` and verify it does
not recursively appear inside the mirror.

## WebSocket Two-Tab Demo

Use this when you want one browser tab mirrored into another through the
bundled relay.

Prerequisites:

- The package installed locally or available through `npx`.
- Two tabs in the same browser.

Command:

```bash
npx @full-self-browsing/phantom-stream demo --no-open
# or, after local install:
phantom-stream demo --no-open
```

Expected success signal: the command prints a source URL and a viewer URL. Open
both; DOM edits in the source tab appear in the viewer tab.

Fast check: the URLs must include the same `room` value and opposite
`role=source` / `role=viewer` values.

## Playwright/CDP

Use this when a script drives a real browser and you want a live viewer, with
optional consent-gated remote control.

Prerequisites:

- Playwright available in the host project.
- A relay URL with `role=source` for the driven page and `role=viewer` for the
  viewer.

Demo command:

```bash
phantom-stream playwright-demo --no-open
```

Minimal adapter wiring:

```js
import { chromium } from 'playwright';
import { createPlaywrightAdapter } from '@full-self-browsing/phantom-stream/adapters/playwright';
import { createWebSocketTransport } from '@full-self-browsing/phantom-stream/transport/websocket';

const browser = await chromium.launch();
const page = await browser.newPage();
const transport = createWebSocketTransport({
  url: 'ws://127.0.0.1:8787/ws?room=demo&role=source',
  role: 'source'
});

const adapter = createPlaywrightAdapter({
  page,
  transport,
  authorizeControl: async () => false
});

await adapter.install();
await page.goto('https://example.com');
```

Expected success signal: the viewer receives a fresh snapshot after
navigation, and adapter state events remain locked unless your
`authorizeControl` hook approves a control action.

Fast check: run the demo first. If it works but your integration does not,
verify the page adapter is using the source relay URL and the viewer uses the
viewer relay URL.

## Extension MV3

Use this when capture runs from a Chromium MV3 extension service worker plus
content-script bridge.

Prerequisites:

- Chromium extension APIs: `runtime.onMessage`, `storage.session`, and
  `alarms`.
- A content script that forwards page bridge messages to the service worker.

Demo command:

```bash
phantom-stream extension-demo --no-open
```

Service-worker sketch:

```js
import { CONTROL } from '@full-self-browsing/phantom-stream/protocol';
import { createExtensionAdapter } from '@full-self-browsing/phantom-stream/adapters/extension';
import { createWebSocketTransport } from '@full-self-browsing/phantom-stream/transport/websocket';

const transport = createWebSocketTransport({
  url: 'ws://127.0.0.1:8787/ws?room=demo&role=source',
  role: 'source'
});
const adapter = createExtensionAdapter({ chrome, transport });

await adapter.install();
await adapter.sendControl(CONTROL.START, {
  wsUrl: 'ws://127.0.0.1:8787/ws?room=demo&role=source',
  roomKey: 'demo',
  tabId
});
```

Expected success signal: after the extension starts capture, service-worker
eviction recovery requests a fresh snapshot instead of depending on module
globals.

Fast check: confirm `chrome.storage.session` contains only stream intent
metadata, not mirrored page content.

## Bookmarklet

Use this when you want a no-extension loader for pages that permit bookmarklet
script injection. It does not bypass page CSP.

Prerequisites:

- A reachable HTTP(S) loader script URL.
- A relay source WebSocket URL.

Demo command:

```bash
phantom-stream bookmarklet-demo --no-open
```

Generate a bookmarklet string:

```js
import { createBookmarkletSource } from '@full-self-browsing/phantom-stream/adapters/bookmarklet';

const source = createBookmarkletSource({
  scriptUrl: 'http://127.0.0.1:8787/bookmarklet/loader.js',
  wsUrl: 'ws://127.0.0.1:8787/ws?room=demo&role=source',
  roomKey: 'demo'
});
```

Expected success signal: activating the bookmarklet injects the loader and the
connected viewer receives a snapshot.

Fast check: listen for `phantomstream:bookmarklet-error` on the page. A
`script-load-failed` reason usually means page policy blocked the loader.

## CSSOM Mode

Use CSSOM mode when stylesheet drift matters more than computed-inline
backward compatibility.

```js
import { createCapture } from '@full-self-browsing/phantom-stream/capture';

const capture = createCapture({
  transport,
  styleMode: 'cssom',
  fetchStylesheet: ({ href }) => stylesheetCache.get(href) || null
});
```

Expected success signal: snapshots carry `styleSources[]` and `styleStrategy`,
and live stylesheet edits stream as `style-source` ops.

Fast check: if a stylesheet is blocked, inspect fallback reasons such as
`cssRules-blocked`, `href-relinked`, `adapter-fetch`, or `computed-fallback`.
PhantomStream never performs hidden network fetches.

## Record and Play Back

Use this when you want to review a session after the fact: scrub to any
moment, replay it at speed, and jump between agent actions, without touching
the original site again.

Prerequisites:

- A capture you already start and stop (any adapter or the embedded path).
- Somewhere to keep the recording JSON (a file, a database row, or object
  storage).
- A container element attached to the document for playback.

Record on the capture side:

```js
import { createCapture } from '@full-self-browsing/phantom-stream/capture';
import { createRecorder } from '@full-self-browsing/phantom-stream/recorder';

const recorder = createRecorder();
const capture = createCapture({ transport: recorder.transport, maskInputs: true });

capture.start();
recorder.mark('action', { label: 'Click "Checkout"' });
// ...
capture.stop(); // stamps the recording's end time
await save(JSON.stringify(recorder.toRecording({ title: 'checkout run' })));
```

Play back on the viewer side:

```js
import { createPlayer } from '@full-self-browsing/phantom-stream/player';

const player = createPlayer({
  container: document.getElementById('replay'),
  recording: JSON.parse(await load()),
  skipIdleMs: 1000
});

await player.seek(0);
player.on('marker', (m) => addChip(m.t, m.label)); // render labels with textContent
player.play({ speed: 4 });
```

For streaming upload, pass `onChunk` to `createRecorder` and store each
keyframe chunk; `src/recorder/README.md` shows how to rebuild a recording
from chunks and how to record while also streaming live.

Expected success signal: the mirror shows the first snapshot after
`seek(0)`, `play()` advances `currentTime` through the recording, and a
`marker` event fires for each `recorder.mark()`.

Fast check:

```js
import { validateRecording } from '@full-self-browsing/phantom-stream/recorder';

console.log(validateRecording(recording)); // { ok: true }
const last = player.markers().at(-1);
if (last) await player.seek(last.t); // the mirror shows that moment
```

## Security Checklist

Read [SECURITY.md](SECURITY.md) before embedding a viewer in a product.

- Do not add `allow-scripts` to the mirror iframe sandbox.
- Do not render wire payloads outside `createViewer`.
- Keep capture-side masking for private text and form values.
- Treat custom overlay and dialog text as text, not HTML.
- Keep relay logs and diagnostics content-free.

Expected success signal: mirrored content renders inside the PhantomStream
viewer iframe, sanitizer counters stay visible, and private content is masked
before transport.

Fast check: search your integration for `allow-scripts`; there should be no
match on a PhantomStream mirror iframe.

## Troubleshooting

| Symptom | Fastest check |
|---|---|
| No viewer update | Confirm source and viewer use the same room with opposite roles. |
| WebSocket connects but no snapshot | Confirm capture called `start()` or the adapter installed before navigation. |
| Remote control does nothing | Confirm the Playwright/CDP `authorizeControl` hook approves the action. |
| Styles drift after class changes | Try `styleMode: 'cssom'` and inspect `styleStrategy.fallbacks`. |
| Bookmarklet fails silently | Listen for `phantomstream:bookmarklet-error` and check page CSP. |
| Private text appears in the mirror | Add `blockSelector`, `maskTextSelector`, or `maskInputs`; masking must happen capture-side. |
| Playback seek never resolves | Confirm the player container is attached to the document; the mirror only loads in a connected iframe. |
