# renderer

Viewer-side reconstruction: sandboxed-iframe snapshot render + nid-addressed
diff apply behind an injected `ViewerTransport` seam. Extraction of the FSB
reference viewer's stream plumbing (`reference/dashboard/dashboard.js`,
shipped as FSB milestone v0.9.9.1 — identity guard and resync at lines
185-278, snapshot/scale at 2723-2869, resize wiring at 3194-3207,
mutation/scroll/overlay/dialog handlers at 3209-3443), with the FSB
dashboard chrome dropped and every intentional departure recorded in the
divergence ledger below (Phase 2; the parity bar is behavioral equivalence
of the stream path, not the dashboard UI around it).

Module split (the seams jsdom forces — see Environment):

```
snapshot.js   buildSnapshotHtml(payload) -> string   pure srcdoc builder
diff.js       applyMutations(doc, ops, counters, hooks)     Document-parameterized applier
parser-safe.js  restoreParserSafePlaceholders(root, options)  parser-safe placeholder restore
overlays.js   createOverlays / mapRectToHost / OVERLAY_CSS
index.js      createViewer factory + barrel re-exports of all of the above
```

## Factory

```js
import { createViewer } from '@full-self-browsing/phantom-stream/renderer';

const viewer = createViewer({ container, transport, logger });
// -> { detach, destroy, clearHighlight, getViewportMapping, highlightNode, on,
//      registerOverlay, requestSubtree, resolveNode, handleSnapshot }
```

Calling the factory auto-attaches a live mirror: the viewer root (stamped
`data-phantomstream-ui="viewer"`), one injected `<style>` element carrying
`OVERLAY_CSS`, the sandboxed mirror iframe (hidden until the first snapshot
loads), and the host-document overlay layer. The first `STREAM.SNAPSHOT`
that arrives renders; everything after streams.

| Option | Required | Default | Purpose |
|--------|----------|---------|---------|
| `container` | yes | — | Host element the viewer root is appended into. The viewer always fills its container (layout is the host's job — ledger entry R1). The factory throws `Error('viewer-container-required')` otherwise. |
| `transport` | yes | — | `ViewerTransport` (below). The factory throws `Error('viewer-transport-required')` when `send` or `onMessage` is not a function. |
| `logger` | no | console-backed (`info`/`warn`/`error`) | Receives every contained error and health warning (`'[Renderer]'` prefix): diff-apply misses, transport send failures, unknown overlay kinds, nid-rect resolution failures. |

Factory-time validation is the **only** place this module throws
(`viewer-container-required`, `viewer-transport-required`,
`viewer-sandbox-invalid`); after creation every error routes to the injected
logger.

## Transport contract

```js
/**
 * @typedef {Object} ViewerTransport
 * @property {(type: string, payload: Object) => void} send
 *   Viewer -> capture host (CONTROL.* messages). Fire-and-forget; errors
 *   are contained to the logger.
 * @property {(handler: (type: string, payload: Object) => void) => (() => void)} onMessage
 *   Subscribe to capture-host -> viewer (STREAM.*) messages. Returns an
 *   unsubscribe function; detach() invokes it.
 */
```

This mirrors the capture `Transport`'s fire-and-forget `send` and adds the
receive side. Phase 4's WebSocket transport implements the same interface by
encoding/decoding envelopes — the viewer never changes. For a zero-
infrastructure same-page wiring, a loopback transport implements both ends
(this is the pattern `tests/renderer-loopback.test.js` and the
`examples/loopback-mirror.html` demo use):

```js
function createLoopbackTransport() {
  const toViewer = new Set(); // STREAM.* handlers (viewer subscribes)
  const toHost = new Set();   // CONTROL.* handlers (host glue subscribes)
  const fanOut = (handlers, type, payload) =>
    queueMicrotask(() => handlers.forEach((h) => h(type, payload)));
  return {
    captureTransport: { send: (t, p) => fanOut(toViewer, t, p) },
    viewerTransport: {
      send: (t, p) => fanOut(toHost, t, p),
      onMessage: (h) => { toViewer.add(h); return () => toViewer.delete(h); },
    },
    onControl: (h) => { toHost.add(h); return () => toHost.delete(h); },
  };
}

const transport = createLoopbackTransport();
const viewer = createViewer({ container, transport: transport.viewerTransport });
const capture = createCapture({ transport: transport.captureTransport, skipElement });
transport.onControl((type) => { if (type === CONTROL.START) capture.start(); });
capture.start();
```

Wiring order matters: the loopback has no buffering, so the viewer must
exist (subscribed and skip-marked) **before** the first snapshot is sent.
The viewer's re-snapshot request is `CONTROL.START` (ledger entry R2) — the
host glue maps it to `capture.start()`, which restarts cleanly while
streaming.

## Handle contract

- `detach()` — unsubscribe from the transport, remove the resize listeners,
  disconnect the ResizeObserver, and remove the viewer root from the
  container. Idempotent.
- `destroy()` — `detach()` plus state/overlay reset (counters, identity,
  resync latch, overlay registry dispatch of the null reset). Idempotent;
  safe after `detach()`.
- `registerOverlay(kind, renderFn)` — register a custom overlay kind (the
  host-facing extension seam, below).
- `getViewportMapping()` — return cloned `scale`, `viewport`, and
  `container` geometry so host-owned input overlays can map host points to
  capture-page coordinates. It never exposes mirrored content.
- `on(eventName, handler)` — subscribe to host-facing events. Supports
  `state`, `health`, and `loaded`, and returns an unsubscribe function.
  `state` and `health` immediately call the handler with the current value
  of that event; `loaded` never replays loads that happened before the
  subscription. Unknown event names, or a handler that is not a function,
  throw `Error('viewer-event-unsupported')` at subscription time.
  The viewer emits events only; visible badges, banners, logs, and status
  UI belong to the host application.
- `handleSnapshot(payload)` — the host-driven snapshot entry point. It
  accepts a bare `SnapshotPayload` or a `{ type, payload }` envelope and
  behaves exactly like the `STREAM.SNAPSHOT` dispatch target: the new
  identity is adopted synchronously, and the mirror document loads later
  (subscribe to `loaded` to learn when it is ready). Viewers created with
  the `mount` alias need no transport and render through this call.
- `resolveNode(nid)` — resolve a PhantomStream nid through the viewer's
  internal identity index. Returns a fresh geometry/identity object
  (`nid`, `exists`, `rect`, `streamSessionId`, `snapshotId`) or `null` for
  missing, stale, or inactive ids. It does not expose mirrored HTML, text,
  attributes, payloads, URLs, titles, or DOM nodes.
- `highlightNode(nid, options?)` — draw a local host-side highlight for a
  resolved nid using the existing overlay layer. Optional labels are written
  with `textContent`. Returns `false` for unresolved ids.
- `clearHighlight()` — remove the local semantic highlight. Idempotent.
- `requestSubtree(nid, options?)` — ask capture for one missing or truncated
  subtree. Returns a generated request id when the nid is current and no
  request for that nid is already in flight, otherwise `null`. The reserved
  `BODY_NID` always returns `null`: the body is a structural anchor, not a
  recoverable subtree (hosts call capture `stop()` then `start()` for a full
  refresh). Requests carry
  the active `streamSessionId`/`snapshotId`; stale, miss, and mismatched
  `STREAM.SUBTREE_RESPONSE` frames are ignored softly and clear only their
  matching latch.

## Node identity index and semantic addressing

The renderer rebuilds a private `Map<nid, Node>` index from each accepted
snapshot's `nodeIds` sidecar after post-parse sanitization. Add ops extend
the index from their own `nodeIds` sidecars, and remove ops delete the removed
subtree before it leaves the mirror. A paired `WeakMap<Node, nid>` is kept
only for internal cleanup; neither map is exposed to hosts.

When a snapshot carries `bodyNid` (the reserved `BODY_NID`, stamped by
captures since quick task 261127-u5c), the mirror `<body>` is indexed under
it after sidecar pairing, unless that nid is already paired, so body-level
add ops (`parentNid: BODY_NID`) and body attr ops resolve like any other
nid. Sidecar pairing stays authoritative for a non-conforming payload that
reuses a paired nid. Payloads without `bodyNid` index exactly as before; a
body-level op against them soft-fails as a stale miss and recovers through
the normal resync path.

Diff application receives identity hooks from `createViewer`. `diff.js` does
not own an identity selector fallback, and normal nid-addressed ops do not use
per-op `querySelector` lookup. Overlay anchor resolution, `resolveNode`, and
`highlightNode` all route through the same index, so stale ids fail softly in
one place with content-free diagnostics.

The same index now spans Phase 8 scopes. Snapshot, add-op, and subtree payloads
can carry `shadowRoots[]` and `frames[]` sidecars; the renderer indexes those
descendants only after the mirror document, shadow fragment, or frame document
has been parsed and sanitized.

## Phase 8 reconstruction and recovery

### Shadow roots

`STREAM.SNAPSHOT`, add ops, and `DIFF_OP.SHADOW_ROOT` mutations can include
open shadow root sidecars keyed by `hostNid`. The renderer resolves the host
through the private identity index, calls `attachShadow({ mode: 'open' })`,
parses the sidecar HTML in a template, runs `sanitizeFragment`, appends the
fragment, and indexes the shadow `nodeIds`. Slotted light-DOM children are not
duplicated into the shadow payload; the browser's real slot distribution owns
projection.

Closed shadow roots are not reconstructed because capture cannot read them.
There is no selector fallback for shadow addressing.

### Iframes

Same-origin frame sidecars are rendered as inert nested `srcdoc` documents with
the same CSP discipline and a sandbox that does not include `allow-scripts`.
The renderer indexes frame-local `nodeIds` after the frame document loads.
Cross-origin iframe content is not mirrored; cross-origin entries render as
content-free labeled placeholders using safe src/origin metadata only.

### Value diffs

`DIFF_OP.VALUE` applies form-control property state without replacing the
node. The applier resolves `nid` through the identity index and updates
`value`, `checked`, and `selectedValues` as present. Missing nids follow the
same stale-miss accounting as other diff ops. Capture masks value payloads
before transport, so the renderer never receives raw password values when
masking applies.

### Subtree responses

`requestSubtree` sends `CONTROL.SUBTREE_REQUEST` for a specific current nid and
latches by nid until a matching response arrives. `STREAM.SUBTREE_RESPONSE`
with `status: 'ok'` replaces only the matching
`data-phantomstream-truncated="true"` marker after parsing and
`sanitizeFragment`; response `nodeIds`, `shadowRoots[]`, and `frames[]` are
then indexed through the same hooks used by snapshots and add ops.

Stale, gone, skipped, blocked, untracked, or mismatched responses do not mutate
the mirror. The latch is bounded so one missing region cannot create request
storms.

### Parser-safe placeholders

Capture renames elements whose nesting HTML text cannot express (a button
inside a button, a link inside a link, a div inside a paragraph, a row without
a tbody) to `<ps-node data-ps-tag="original-tag">`, so the parse keeps the tree
and the positional `nodeIds` pairing. `restoreParserSafePlaceholders(root,
options)` in `parser-safe.js` turns them back into their tags right after EVERY
parse, before `sanitizeFragment` and identity pairing: the snapshot `load`
handler, `installOneShadowRoot`, the frame document index, subtree responses,
the shadow-root replacement in `diff.js`, and every ADD op. Restored elements
therefore always pass through the post-parse scrub and the asset gate.

Only button, a, form, nobr, p, h1-h6, li, dd, dt, option, optgroup, select,
textarea, xmp, plaintext, img, input, br, hr, wbr, area, col, source, track,
table, tbody, thead, tfoot, tr, td, th, caption and colgroup are restored.
script, iframe, object, embed, style, link, meta, base, html, head, body,
frameset and any other tag stay inert generic `<ps-node>` elements. In the two
live documents (the snapshot mirror and same-origin frame mirrors) a restored
img, input, source or track gets its `src`, `srcset` and `data-ps-currentsrc`
only through the viewer's asset gate, because the string-layer gate never scans
`<ps-node>` and a live `<img>` fetches as soon as its `src` is set. Template
parses are inert and are gated before `importNode`, as before.

An ADD op whose parent is an SVG element (other than `foreignObject`, `desc`
or `title`) parses inside an `<svg>` wrapper, and one under a MathML element
(other than `mi`, `mo`, `mn`, `ms`, `mtext` or `annotation-xml`) inside a
`<math>` wrapper, so `<clipPath>` or `<linearGradient>` keep the SVG namespace.
When the wrapper yields no element (an HTML breakout tag such as `<div>`), the
op parses again without it. The wrapper also fixes add ops in recordings made
before this change.

## Phase 9 CSSOM reconstruction

When capture runs with `styleMode: 'cssom'`, snapshots and scoped sidecars may
carry `styleSources[]` plus `styleStrategy` instead of generated computed
inline styles. The renderer installs those sources as sanitized `<style>` or
safe `<link rel="stylesheet">` nodes:

- document-scope sources install into the mirror document head;
- `{ kind: 'shadow', hostNid }` sources install inside the reconstructed open
  shadow root for that host;
- `{ kind: 'frame', frameNid }` sources install inside the same-origin mirror
  frame document for that iframe.

Each installed node is stamped with `data-ps-style-source-id`, so later
`DIFF_OP.STYLE_SOURCE` ops can replace or remove the exact source without
selector fallback. The op contract is
`action: 'upsert' | 'replace' | 'remove'`; upsert/replace carry a sanitized
`source`, while remove only needs the `sourceId` and `scope`.

Installed nodes also carry `data-ps-style-order` (the source's `order`).
Capture sends only the sources that changed, so the renderer keeps cascade
order itself: a replace swaps the node in place, and a new source is inserted
before the first source in the same root with a greater order (or appended
when there is none).

CSS text always routes through `scrubCssText` before insertion, matching the
snapshot CSP and sandbox contract. If the scope cannot be resolved, or the
viewer receives a style-source op before the matching document/shadow/frame is
indexed, it increments stale-miss accounting and requests resync with
`stale-style-scope`.

## Event contract (VIEW-02)

```js
const offState = viewer.on('state', (event) => {
  // event.state is exactly one of:
  // 'connecting' | 'live' | 'stale' | 'disconnected'
  // event.reason is a lowercase diagnostic string; event.ts is Date.now().
});

const offHealth = viewer.on('health', (health) => {
  // counters, timestamps, and transport diagnostics only
});

offState();
offHealth();
```

Lifecycle starts at `connecting`, moves to `live` on the first accepted
snapshot/frame, moves to `stale` when resync is requested or transport
status reports `closed`/`reconnecting`/`error`, and moves to
`disconnected` after a closed transport remains stale past the short
disconnect window. `STREAM.STATE` payloads with those same state names map
into the same public event surface.

Health snapshots are privacy-bounded telemetry. They include:

- `state`, `ts`
- `lastFrameAt`, `lastSnapshotAt`, `lastMutationAt`
- `receivedByType`, `sentByType`
- `staleMisses`, `applyFailures`, `resyncPending`
- `sanitizer` counters: `strippedHandlers`, `blockedUrls`,
  `droppedSubtrees`, `cssScrubs`
- `transport` diagnostics when available: `state`, `reason`, `readyState`,
  `bufferedAmount`, `drops`, `errors`, `lastCloseAt`, `lastSendAt`,
  `lastReceiveAt`, `closeCode`, `closeReason`, and transport type counters

Health snapshots never include mirrored `html`, text node contents, raw
payload objects, page `url`, page `title`, or DOM nodes.

### `loaded`

```js
const offLoaded = viewer.on('loaded', (event) => {
  // event is exactly { streamSessionId, snapshotId }: the identity of the
  // snapshot whose mirror document just finished loading.
});
```

`loaded` fires after each snapshot's mirror document finishes loading, once
per loaded document, after the viewer has started streaming that document
(the mirror is already un-hidden when handlers run). The bare `about:blank`
load before any snapshot never fires it. The payload is the viewer's active
identity at load time, `{ streamSessionId, snapshotId }`, and each handler
receives its own copy. It does **not** replay: a handler subscribed after a
load never hears about that load. Handler errors are contained to the
logger, and `destroy()` drops every subscription.

It exists for hosts that sequence work against the new document. A snapshot
adopts its identity synchronously, but its document loads later, and
mutations that arrive before the load are dropped (see Known remaining
behaviors). A host that drives snapshots itself waits for `loaded` before
sending that snapshot's mutations; the playback player does exactly this
on every seek.

## Overlay channel contract (VIEW-04)

`STREAM.OVERLAY` payloads dispatch through one kind-keyed registry: **every
own payload key except the reserved identity keys
(`streamSessionId`/`snapshotId`) is an overlay kind.** The built-ins (`glow`,
`progress`) are pre-registered through the exact same registry custom kinds
use — there is no special-cased dispatch path.

```js
viewer.registerOverlay('badge', (payload, anchorRect, layer) => {
  // payload: the RAW wire value for this kind (null = hide/clear)
  // anchorRect: {top, left, width, height} in host px, or null
  // layer: the overlay layer element (write your DOM here)
});
```

- **Anchor-rect priority:** payload value carries a `nid` → the mirrored
  element's bounding rect, mapped to host coordinates (a stale nid yields
  `null`, no coordinate fallback) → otherwise numeric `x/y/w/h` →
  `mapRectToHost` with the current scale state → otherwise `null`
  (fixed-position overlays like the progress pill).
- **Null contract:** every renderFn (built-in or custom) receives `null` to
  hide/clear; each new snapshot dispatches `(null, null, layer)` through
  every registered kind (the reset contract).
- **Escaping:** the renderFn receives the **raw** payload value —
  capture-side data is attacker-influenced, so custom renderFns own their
  escaping (write text via `textContent` like the built-ins, never
  `innerHTML`).
- **Unknown kinds** are logged (`[Renderer] unknown overlay kind ignored`)
  and skipped — never thrown (forward-compatible).
- **Throwing renderFns** are contained: routed to the logger, the kind loop
  continues.

On the capture side, every own enumerable key returned by the
`overlayProvider` is forwarded on the wire as an overlay kind (capture
README entry E1), so custom DOM-anchored overlays flow end-to-end:
provider → wire → `registerOverlay` renderFn. The dialog card
(`STREAM.DIALOG`) renders alert/confirm/prompt mirroring with the message
through `textContent`, never `innerHTML`.

## Recursion guard for same-page hosts

When the capture and the viewer share one page (the loopback demo, any
embedded-SDK host that mirrors its own tab), the viewer lives inside the
capture's body-scoped observer. Without exclusion, two feedback paths fire:
the snapshot embeds the mirror (`cloneNode` copies the iframe's `srcdoc`),
and every srcdoc write echoes back as a megabyte `attr` mutation —
amplification until the truncation budget chokes.

The viewer root therefore stamps `data-phantomstream-ui="viewer"`, and the
host passes the capture this predicate:

```js
skipElement: function (el) {
  return !!(el.getAttribute && el.getAttribute('data-phantomstream-ui'));
}
```

**Predicates MUST be attribute- or id-based, never object identity and never
`document.contains`:** during serialization the predicate runs against
detached **clone** elements, during diffing against **live** elements — an
`el === viewerRoot` check matches only the live side and the clone leaks
into snapshots. Both guard paths (snapshot cleanliness, zero mutation echo)
are pinned end-to-end by `tests/renderer-loopback.test.js`.

## Divergence ledger

Phase 1 discipline: every intentional departure from the reference viewer is
explicit, never accidental. Entries R1-R13; "drop" means FSB dashboard
chrome removed, "divergence" means changed behavior, "reconstruction" means
parity values rebuilt from documentation because the source asset is not
vendored.

- **R1 — Layout modes dropped.** `inline`/`maximized`/`pip`/`fullscreen` are
  FSB dashboard UI, not framework concerns (CONTEXT decision D-03). The
  viewer always fills its container; layout belongs to the host. The
  `layout.js` module sketched in earlier drafts is not extracted.
- **R2 — The resync message is `CONTROL.START`.** A message named
  `dash:request-snapshot` does not exist anywhere in the protocol or the
  reference; the reference's resync path sends `dash:dom-stream-start`
  (= `CONTROL.START`), latched until the next snapshot. No new protocol
  constant was minted.
- **R3 — `dash:request-status` dropped from the resync path.** The reference
  paired its re-snapshot request with an FSB status refresh; the framework
  viewer sends `CONTROL.START` alone.
- **R4 — tabId identity checks dropped.** Tab identity is an FSB extension
  concern; staleness goes through the protocol's `isCurrentStream`
  (streamSessionId/snapshotId) instead.
- **R5 — Transport-event ring buffers dropped.**
  `recordDashboardTransportEvent`/`-Error` diagnostics are FSB dashboard
  state; renderer diagnostics route to the injected logger with the
  `'[Renderer]'` prefix (plus the miss/failure counters that feed resync).
- **R6 — FSB 9-state preview machine → minimal `waiting`/`streaming` gate.**
  The reference's `previewState` sub-views (loading, disconnected, error,
  ...) are dashboard UI. The viewer gates mutation/scroll/overlay/dialog
  application on `streaming` exactly like the reference did; Phase 4 adds
  the host-facing `connecting`/`live`/`stale`/`disconnected` and health
  event surface without adding viewer-owned chrome.
- **R7 — Font Awesome → inline SVG icons.** A zero-dependency framework
  cannot ship an icon font; the dialog icons (warning-triangle,
  question-circle, keyboard) are equivalent inline SVGs.
- **R8 — iframe title renamed.** `"PhantomStream live mirror"` replaces the
  FSB dashboard's preview title.
- **R9 — Accessibility additions (additive).** `role="status"` +
  `aria-live="polite"` on the dialog card; `aria-hidden="true"` on the
  decorative glow/progress elements; glow reposition transitions wrapped in
  `@media (prefers-reduced-motion: no-preference)`.
- **R10 — Glow and progress visuals are documented reconstructions.** The
  glow's 2px `#f59e0b` border / 4px radius / `0 0 12px rgba(245,158,11,0.6)`
  shadow and the progress pill's position/scrim are rebuilt from the
  02-UI-SPEC parity contract — the reference stylesheet lines are not
  vendored in this repo. The dialog card CSS, scale formula, scroll
  smoothing, and overlay coordinate math are exact parity.
- **R11 — Dialog identity-nesting quirk ported as parity.** Capture nests
  stream identity **inside** `payload.dialog`, so the viewer's top-level
  `isCurrentStream` check finds no identity and always accepts dialogs —
  exactly like the reference's `shouldAcceptPreviewMessage` no-identity
  early return. Deliberate parity choice, commented in code; revisit when
  Phase 4 introduces multi-stream transports.
- **R12 — Creation-time persistent load listener replaces per-snapshot
  `iframe.onload` (forced divergence).** jsdom 29 (verified empirically)
  only queues the iframe's initial about:blank load event when a load
  listener already exists at insertion time, and never re-fires load on
  srcdoc writes — the reference's per-snapshot `iframe.onload =` assignment
  therefore never executes under test. One `addEventListener('load', ...)`
  attached before insertion, guarded on the pending snapshot payload,
  behaves identically in real browsers (fires on every srcdoc load with the
  reference's onload body: scale, initial scrollTo, mark streaming,
  un-hide). Relatedly, the viewer stays `streaming` across re-snapshots
  (reference parity): mutations carrying the new identity apply without
  waiting for a new load event.
- **R13 — The mirror `<body>` is indexed under the snapshot `bodyNid`.** The
  reference viewer's mirror body never carried a nid, so body-level ops had
  nothing to resolve against (and the reference capture never sent them).
  The viewer now indexes the mirror body under the snapshot's reserved
  `bodyNid` after sidecar pairing, never shadowing a paired nid, so direct
  body children (toasts, modals, portals) and body attribute changes apply;
  `requestSubtree(BODY_NID)` returns `null`. Snapshots without `bodyNid`
  index exactly as before. Because body-level additions now stream, a
  same-page host that mounts UI directly under `<body>` must exclude it with
  the recursion guard predicate above (quick task 261127-u5c; capture README
  E5; differential ledger D28).

## Phase 3 security behavior

The Phase 3 security pipeline is always on and documented in
`docs/SECURITY.md`:

- **Inline CSS is scrubbed and backed by CSP.** `payload.inlineStyles` route
  through `scrubCssText` before srcdoc assembly, and the srcdoc head carries
  the adopted Content-Security-Policy meta. `payload.html` intentionally
  remains raw at the string layer because string-scrub-then-reparse is the
  mutation-XSS anti-pattern; the capture chokepoint, post-parse
  `sanitizeFragment` scrub, CSP, and sandbox form the defense chain.
- **`on*` attributes and dangerous URLs are scrubbed at both chokepoints.**
  Capture strips or neutralizes before transport, and render applies
  `sanitizeFragment` / `sanitizeAttrValue` before reconstructed content
  reaches the mirror document.
- **Template-context add-op parsing is live.** The add op parses `m.html`
  through `<template>`, then runs `sanitizeFragment` before `importNode`.
  Context-dependent elements (`<tr>`, `<td>`, `<tbody>`, `<col>`, and
  friends) no longer disappear through a div-context parser.
- **Embed contract is explicit.** The mirror iframe sandbox is exactly
  `allow-same-origin`; hosts must never add `allow-scripts` or render wire
  payloads outside `createViewer`.

## Known remaining behaviors

- **Pre-onload mutation drop (parity, self-healing).** Mutations arriving
  between the srcdoc write and the load event are dropped (the reference
  gates on streaming state). The miss accounting + `CONTROL.START` resync
  self-heals any resulting drift; do not write tests that assume zero loss
  before the first load. Hosts that drive snapshots themselves (through
  `handleSnapshot` or a private transport) wait for the `loaded` event
  before sending that snapshot's mutations, so nothing is lost.

## Environment

- **Sandbox contract:** the mirror iframe's sandbox is **exactly**
  `allow-same-origin` — no `allow-scripts`, ever. The factory writes the
  attribute, reads it back, and asserts the token list at creation
  (`viewer-sandbox-invalid` otherwise), so a hostile or broken environment
  fails loudly instead of weakening the sandbox silently. `allow-same-origin`
  keeps `contentDocument` parent-accessible for diff applies and overlay
  rect reads while the mirror cannot execute script. The full embed security
  contract (CSP guidance, sanitization guarantees, and host must-nevers) is
  documented in `docs/SECURITY.md`.
- **jsdom srcdoc limitation:** jsdom 29 never parses the `srcdoc` attribute
  into `contentDocument` (the attribute round-trips; the document stays
  empty). Tests must never assert mirror content through `contentDocument`
  after only setting srcdoc. The e2e pattern is the manual write-glue —
  `cd.open(); cd.write(iframe.srcdoc); cd.close();` — after which diff
  applies hit the written document because the viewer reads
  `contentDocument` fresh per message (see
  `tests/renderer-loopback.test.js`). `cd.close()` already makes jsdom fire
  one asynchronous load on the iframe. Dispatching another load by hand
  makes the viewer re-pair its identity index against a mirror that may
  already be mutated, so new tests rely on the close-fired load alone. Real browsers parse srcdoc natively;
  visual parity and real-browser srcdoc rendering are verified manually via
  the loopback demo.
- Running the test suite requires Node >= 20.19 (jsdom 29 engines floor);
  the library itself (`src/`) remains Node 18+-compatible.
