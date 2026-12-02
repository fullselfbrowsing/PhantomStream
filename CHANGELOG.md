# Changelog

All notable changes to `@full-self-browsing/phantom-stream` are documented here. The project follows semantic versioning.

## 0.3.0 — 2026-12-02

Record and playback. A capture stream can now be saved as a timestamped recording and played back later like a video, through the same sanitized, sandboxed viewer as a live stream. This release also fixes body-level elements that the capture silently dropped, and playback fidelity problems found by replaying a real recording: stylesheets resent on every frame, stylesheets lost to the relay budget, and page structure that HTML text cannot express. No breaking API changes.

### Added

- **Record a capture stream and play it back.** The new `recorder` subpath is a capture transport: `createRecorder()` stamps every message capture sends into a portable JSON recording, adds host timeline marks and agent overlays, and can emit keyframe aligned chunks for streaming upload instead of holding the whole session in memory. The new `player` subpath replays a recording through `createViewer`, so playback runs the same sanitizers, CSP, sandbox, and asset gate as a live stream. `createPlayer()` rebuilds any moment from the nearest snapshot, plays at 0.25x to 16x, can skip idle gaps, and emits time, marker, state, and ended events. The playback mirror is inert by default, so clicks and keys never reach mirrored links or forms. Both modules are also exported from the package root.
- **Viewer `loaded` event.** `viewer.on('loaded', handler)` reports `{ streamSessionId, snapshotId }` each time a snapshot's mirror document finishes loading, after the viewer starts streaming it. Hosts that drive snapshots themselves wait for it before sending that snapshot's mutations, which the viewer would otherwise drop. It does not replay loads that happened before the subscription.

### Fixed

- **Stream elements added directly to `<body>` and changes to `<body>` attributes.** Toasts, modals, and portals that a page appends straight under `<body>` after the snapshot, and attribute changes on `<body>` itself such as a `modal-open` class, were dropped silently with no diff, no stale miss, and no resync, because `<body>` never received a node id. Capture now addresses the main document body with a reserved identity, `BODY_NID`, carried on every snapshot as `bodyNid`, and the viewer indexes its mirror `<body>` under it, so these additions, their removal, and body attribute changes reach the mirror. The body `style` attribute stays on the snapshot shell style and is never streamed. Bare text directly under `<body>` and same origin frames are unchanged. Viewers older than this fix treat the new body level operations as stale misses and recover through the existing resync path. Hosts that put their own UI directly under `<body>` should exclude it with `skipElement`, as the viewer already requires.
- **Send only the stylesheets that changed.** In CSSOM style mode, capture resent every stylesheet on every frame in which the page changed, which made up most of a real recording (86% of a 62 MiB session). Capture now remembers which stylesheets the viewer holds and sends one only when it changes, and it still catches rules that the page's own scripts insert where the capture hooks cannot see them. Stylesheets that a snapshot had to drop to fit its budget are sent right after it, so the mirror is styled again straight after a seek. A stylesheet added after the snapshot no longer forces a fresh snapshot, and the viewer keeps stylesheet order when it replaces or adds one.
- **Snapshots of large pages keep their stylesheets when recording locally.** Every snapshot was held to the relay's 1 MiB message budget even when nothing went through a relay, so a recording of a large page lost hundreds of kilobytes of CSS per snapshot. `createCapture` now takes `messageLimitBytes` and `snapshotBudgetBytes`, which raise the message limit and the snapshot budget for local recorders. Only positive numbers are accepted, the snapshot budget never exceeds the message limit, and the Playwright adapter forwards both through `captureOptions`. The defaults are unchanged, so streams through a relay behave exactly as before.
- **Keep page structure that HTML text cannot express.** Pages built by scripts can nest elements in ways the HTML parser rewrites when the mirror parses the markup again, such as a button inside a button, a link inside a link, a div inside a paragraph, or a table row without a tbody. The mirror then moved content, for example a sidebar column out of the main column, and applied later changes to the wrong elements. Capture now sends such elements as neutral placeholders, and the viewer restores the original tags right after parsing, before its sanitizer runs, so the mirror keeps the page's structure. Add operations under SVG and MathML elements keep their namespace, which also fixes recordings made before this release. Viewers older than this release show the placeholders as generic elements, with the structure intact.

### Quality

Full suite green at 788 of 788 (76 new tests, including real Chromium record and replay tests), differential oracle at 52 of 52 with the new D28 ledger entries, generated types clean.

## 0.2.1 — 2026-06-22

Security hardening of the media gate introduced in 0.2.0. This is also the first npm release to carry the 0.2.0 Asset and Media Streaming work, so installing 0.2.1 brings both the media features and these fixes. No API changes, fully backward compatible.

### Fixed

- **Gate `<source srcset>` at the string layer.** A responsive `<picture><source srcset>` candidate at a blocked origin could be prefetched during srcdoc parse. The pre parse gate now checks every srcset candidate the same way the `<img>` path does, stripping the offending srcset or falling back to the placeholder when no allowed source remains. (Codex P1)
- **Scan `<audio>` in the pre parse media gate.** An `<audio src>` was never string gated, so a real browser could start the media request during parse before the post parse pass removed it. The scanner now includes `<audio>`, and the container orphan guard is generalized so a neutralized `<audio>` consumes its own close tag and children. (Codex P1)
- **Preserve poster mode for media `src` mutations.** A poster mode `video.src` or `source.src` mutation was gated as an image and slipped through to the live mirror. The diff gate now picks the gate kind from the live element tag, so poster mode withholds the playable source on a mutation too. (Codex P2)

### Quality

Full suite green at 712 of 712 (eight new tests), differential oracle at 48 of 48, generated types clean. The package publishes from CI over OIDC trusted publishing with no token.

## 0.2.0 — 2026-06-21

The Asset and Media Streaming milestone. The viewer now mirrors media by reference: it renders images, video, and audio by loading the original source URL over its own network, while the relay keeps carrying only text and small state messages. Media bytes never traverse the relay, so the low bandwidth core value is preserved. Tagged and released on GitHub, and first published to npm as part of 0.2.1.

### Added

- **Static assets by reference.** Images, srcset, picture, source, SVG image, CSS background image, and video poster resolve to absolute source URLs and render in the viewer from the origin. The displayed variant is pinned, non shareable references degrade to a dimensioned placeholder, and a fail closed viewer fetch model is established: an https only origin policy that blocks private and internal ranges, a `mediaMode` switch, and a precise Content Security Policy.
- **Progressive video and audio with playback sync.** Video and audio play in the viewer from the source URL, driven cross realm from the parent so no player code runs in the sandbox. Playback state streams over a throttled `STREAM.MEDIA` side channel and applies with a pure, drift corrected reconciler: small drift holds within tolerance, large drift triggers a hard seek, and live streams rejoin the edge. A muted autoplay default honors autoplay policy, with an observable affordance when playback is blocked. Validated live in real Chrome, including lockstep sync and hard seek reconvergence to within 0.02 seconds after a 25 second source jump.
- **Adaptive streaming with discovery and fallback.** HLS and DASH manifests play through an optional, lazy player in a renderer owned parent realm that binds a MediaSource object URL cross realm to the inert in iframe element. Playwright and extension adapters surface manifest URLs by network observation as opt in hints. Media that cannot be referenced degrades to a poster with an observable reason, so the mirror never breaks. hls.js is an optional peer dependency loaded through a dynamic import, so the published module stays free of hard runtime dependencies.
- **Media security completion.** An asset and media URL masking vocabulary, a document level `referrerpolicy="no-referrer"` with no credentials by default, a threat model of the parent realm object URL blast radius, media security tests, and updated security and architecture docs.

### Quality

All 20 milestone requirements satisfied, cross phase integration sound, full suite at 704 of 704, differential oracle at 48 of 48. No new hard dependencies, the sandbox stays exactly `allow-same-origin`, and the envelope and relay are unchanged.

## 0.1.0 — 2026-06-16

Initial release of the standalone framework, extracted from FSB (Full Self-Browsing) milestone v0.9.9.1 and decoupled from `chrome.runtime` and the FSB namespace.

### Added

- **Protocol module.** Wire types, the self identifying LZ string envelope, shared constants, and per session and per snapshot identity.
- **Capture core.** One style inlined snapshot, then paint cadence MutationObserver diffs, with WeakMap node identity and `nodeIds` sidecars, curated computed style inlining, budgeted snapshots, and dual watchdogs.
- **Renderer.** Viewer reconstruction in an iframe sandboxed to exactly `allow-same-origin`, diff apply by node id, overlays, and scale to fit, behind a CSP meta tag and a post parse scrub.
- **Relay.** A transport agnostic routing core with a 1 MiB per message cap and backpressure drop, plus a pluggable WebSocket backend.
- **Transport and adapters.** A browser compatible WebSocket transport for both ends and a Playwright and CDP injection adapter with authorized reverse remote control.
- **Security pipeline.** Capture side sanitization, the sandboxed render contract, and privacy masking (`blockSelector`, `maskTextSelector`, `maskInputs`, custom mask functions, passwords always masked).
- **Fidelity completion.** Shadow DOM, same origin iframes, subtree recovery, and an opt in CSSOM capture mode.
- **Demos and tests.** Two tab, Playwright, and embedded loopback demos, plus the `node:test` suite and a differential oracle against the FSB reference.
