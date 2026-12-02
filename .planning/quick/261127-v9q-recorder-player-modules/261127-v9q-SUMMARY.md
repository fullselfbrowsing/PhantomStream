---
phase: quick-261127-v9q-recorder-player-modules
plan: 01
status: complete
subsystem: renderer, recorder, player, docs
tags: [record-playback, recorder, player, viewer-loaded-event, keyframe-chunks, inert-mirror, playwright]

# Dependency graph
requires:
  - phase: quick-261127-u5c (BODY_NID)
    provides: body-level appends stream as BODY_NID add ops, which the Chromium replay test records and replays (the toast)
  - phase: 12-15 (viewer asset gate, media reconciler)
    provides: createViewer sanitizers, CSP, sandbox, fail-closed asset gate, and the STREAM.MEDIA reconciler the player reuses unchanged
provides:
  - "viewer.on('loaded', fn): { streamSessionId, snapshotId } once per loaded snapshot document, after the streaming flip, never replayed; handle stays 10 keys"
  - "src/recorder (./recorder): createRecorder, createRecording, validateRecording, RECORDING_FORMAT, RECORDING_VERSION, HOST_MARK_TYPE"
  - "src/player (./player): createPlayer, PLAYER_MIN_SPEED, PLAYER_MAX_SPEED"
  - "Root barrel re-exports recorder and player (66 names, collision free)"
  - "Real Chromium record-then-replay test against ground-truth host marks"
  - "Docs: recorder and player READMEs, renderer README loaded event, root README, QUICKSTARTS, ARCHITECTURE section 7, SECURITY section 8, CHANGELOG Unreleased"
affects: [renderer, recorder, player, package-exports, docs]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Recorder as a capture transport: t = max(now(), previous t); state updates before onChunk runs"
    - "Player as createViewer behind a private ViewerTransport; seek = keyframe feed, await loaded, forward apply; one load in flight; last seek wins via a token"
    - "Close-only srcdoc glue in jsdom tests (no hand-dispatched load)"
    - "Cache-busting import query (?bare-node) to prove import-time purity in-process"

key-files:
  created:
    - src/recorder/index.js
    - src/recorder/README.md
    - src/player/index.js
    - src/player/README.md
    - tests/recorder.test.js
    - tests/player.test.js
    - tests/playwright-player.test.js
  modified:
    - src/renderer/index.js
    - src/renderer/README.md
    - tests/renderer-viewer.test.js
    - package.json
    - tests/package-publish.test.js
    - src/index.js
    - README.md
    - docs/QUICKSTARTS.md
    - docs/ARCHITECTURE.md
    - docs/SECURITY.md
    - CHANGELOG.md

key-decisions:
  - "Recorder transport.send records only events that pass validateRecording's per-event shape rule, so recorder output always validates when it holds a renderable snapshot"
  - "Player keyframes are snapshots with string html only; other SNAPSHOT events are skipped so a legal but unrenderable snapshot can never hang a seek"
  - "Chromium reloads on a same-value srcdoc write (probed), so same-keyframe backward seeks and forced resyncs re-feed safely; the Playwright test now pins that path"

patterns-established:
  - "Host-driven snapshot sequencing waits for viewer.on('loaded') before sending that snapshot's mutations"

requirements-completed: [QUICK-261127-v9q]

# Metrics
duration: 34min
completed: 2026-11-28
---

# Quick Task 261127-v9q: Recorder and Player Modules Summary

**A viewer `loaded` event, a timestamping capture transport that writes portable `phantomstream-recording/1` recordings (with keyframe chunks), and a seekable 0.25x to 16x player that replays them inert through `createViewer`, proven against ground truth in real Chromium.**

## Performance

- **Duration:** 34 min
- **Started:** 2026-11-28T07:00:57Z
- **Completed:** 2026-11-28T07:34:58Z
- **Tasks:** 3 (5 commits)
- **Files:** 7 created, 11 modified (18 files, +3769 / -10)

## Commits

| # | Hash | Subject |
|---|------|---------|
| 1 | 0608f9a | feat(renderer): emit a loaded event after each snapshot document loads |
| 2 | 5ce07b0 | feat(recorder): record capture streams as timestamped recordings with keyframe chunks |
| 3 | 3bece42 | feat(player): play recordings back with seek, speed, and an inert mirror |
| 4 | c23fa54 | test(player): replay a recorded Chromium session end to end |
| 5 | 8110aa7 | docs: document record and playback |

`git log --format=%B c8349a6..HEAD | grep -ci 'co-authored-by'` prints 0; no AI attribution line in any commit.

## Test counts

| Point | `npm test` | Expected |
|---|---|---|
| Baseline c8349a6 | 723 pass, 0 fail | 723 |
| After commit 1 (viewer) | 725 pass, 0 fail | 725 |
| After commit 2 (recorder) | 738 pass, 0 fail | 738 |
| After commit 3 (player) | 755 pass, 0 fail | 755 |
| After commits 4 and 5 (final) | **756 pass, 0 fail** | 756 |

- RED confirmed before each implementation: L1/L2 threw `viewer-event-unsupported`; all 13 recorder and all 17 player tests failed on the missing module.
- Player suite: 17/17 on three consecutive runs.
- Playwright test: passed on 3 consecutive standalone runs (4.1 s each), again during the docs verify, and inside both final `npm test` runs.
- Mutation checks (temporary edits, restored byte for byte): removing the post-batch overlay re-dispatch fails the overlay test; removing the media rebase fails the media test; removing the resync bound hangs the player file; removing the inert default fails the Chromium test.

## Package checks (after the final task)

- `npm run types`: exit 0; emits `dist/types/recorder/index.d.ts` and `dist/types/player/index.d.ts`.
- `npm run lint:package` (publint): "All good!"
- `npm run attw`: exit 0; `./recorder` and `./player` resolve as ESM for node16 and bundler, the same profile as every other subpath.
- `npm run package:smoke`: exit 0. It **ran fully** (packed tarball installed with `ws`, every export including `./recorder` and `./player` imported in bare Node); no registry limit hit.
- `git diff --stat c8349a6 -- reference/` prints nothing; `version` stays 0.2.1; `dependencies` stays exactly `{ "ws": "8.21.0" }`.
- Renderer purity and chokepoint purity unchanged: innerHTML sinks at diff.js 2, index.js 2, overlays.js 4; SECURITY.md was edited by addition only (no removed lines).

## Chromium recording (from the Playwright run)

30 events, 30,449 JSON bytes, 2,550 to 2,555 ms; 2 snapshots with different identities, no READY, and a BODY_NID add op for the toast. Playback matched ground truth at all 6 truth marks, after a cross-keyframe backward seek, after a same-keyframe backward seek, and at the end of 4x play; glow visibility `[false, true, true, false, false, false]`; zero logged errors, zero stale-mutation warnings, zero page errors; an inert player ignored a link click while an `inert: false` player navigated to `/clicked.html`.

## Public API as shipped

**Viewer:** `viewer.on('loaded', fn)` returns an unsubscribe function; `fn` gets `{ streamSessionId, snapshotId }` once per loaded snapshot document, after the streaming flip (iframe already un-hidden), never for about:blank, never replayed; handler errors log `'[Renderer] event handler failed', 'loaded', err`. The handle keeps exactly 10 keys.

**Recorder** (`./recorder`):

- `createRecorder({ now = Date.now, onChunk, chunkMaxEvents = 200, chunkMaxMs = 1000, recordReady = false }?)` returns `{ transport: { send(type, payload), flush() }, mark(kind, data?) -> boolean, overlay(payload) -> boolean, identity() -> { streamSessionId, snapshotId } | null, flush() -> void, toRecording(meta?) -> Recording | null }`.
- Factory errors: `recorder-now-invalid`, `recorder-onchunk-invalid`, `recorder-chunk-max-events-invalid`, `recorder-chunk-max-ms-invalid`.
- Event: `{ t, type, payload }`. Chunk: `{ seq, t0, t1, keyframe, events }`. Host mark: `{ t, type: 'host:mark', payload: { ...data, kind } }`.
- `createRecording({ events, meta, startedAt, endedAt }?)` returns `{ format: 'phantomstream-recording/1', version: 1, startedAt, endedAt, meta, events }`.
- `validateRecording(rec)` returns `{ ok: true }` or `{ ok: false, error }` with `recording-not-object | recording-format-unsupported | recording-version-unsupported | recording-bounds-invalid | recording-meta-invalid | recording-events-missing | recording-event-invalid | recording-time-decreasing | recording-no-snapshot`.
- Constants: `RECORDING_FORMAT`, `RECORDING_VERSION = 1`, `HOST_MARK_TYPE = 'host:mark'`.

**Player** (`./player`):

- `createPlayer({ container, recording, logger?, document?, skipIdleMs = 0, inert = true, mediaMode?, assetOriginPolicy?, allowAssetOrigins? })` returns `{ seek(ms) -> Promise<void>, play({ speed }?) -> Promise<void>, pause(), setSpeed(x), currentTime, duration, playing, markers() -> PlayerMarker[], on(event, fn) -> unsubscribe, destroy() }`. `currentTime`, `duration`, and `playing` are read-only getters. `recording` may be a Recording or a bare events array.
- Events:
  - `time`: `{ currentTime, duration }`, once per frame during play and once per completed seek.
  - `marker`: `{ ...data, kind, t }`, during play only.
  - `ended`: `{ currentTime, duration }`, once at the duration.
  - `state`: `{ state: 'paused' | 'playing' | 'ended', currentTime }`, replayed immediately on subscribe.
  - `loaded`: `{ streamSessionId, snapshotId }`, forwarded from the viewer and not replayed.
- Errors: `player-container-required`, `player-recording-invalid:<reason>`, `player-skip-idle-invalid`, `player-speed-invalid` (thrown synchronously by `setSpeed` and `play`), `player-event-unsupported`; `viewer-mediamode-invalid` passes through.
- Constants: `PLAYER_MIN_SPEED = 0.25`, `PLAYER_MAX_SPEED = 16`.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 2 - Correctness] Recorder records only well-formed events**
- **Found during:** Task 1 (recorder)
- **Issue:** The plan's `transport.send` recorded anything. A host-written transport could then produce a recording that `validateRecording` rejects, for example a null payload or a `host:mark` without `kind`.
- **Fix:** `send` and `mark` share validation's per-event rule (a non-empty string type, an object payload, and a kind on marks) and skip anything that fails it. Identity is adopted only from snapshots with string `html`, which matches the viewer. A throwing `now()` is treated as non-finite.
- **Files:** src/recorder/index.js. **Commit:** 5ce07b0

**2. [Rule 1 - Bug] A throwing onChunk could lose the cut-triggering event**
- **Found during:** Task 1
- **Issue:** The plan's order was: emit the current chunk, then push the event. A throwing `onChunk` would then skip the push, which contradicts the "without corrupting state" decision.
- **Fix:** All state changes happen first: take the chunk, push the event, and take the full chunk if needed. Only then do the callbacks run. Chunk contents and order are unchanged.
- **Files:** src/recorder/index.js. **Commit:** 5ce07b0

**3. [Rule 1 - Bug] An unrenderable snapshot could hang a seek**
- **Found during:** Task 2 (player)
- **Issue:** `validateRecording` counts only snapshots with string `html`, so a valid recording can also hold other SNAPSHOT events. Feeding one would wait forever for a `loaded` that never comes, because the viewer rejects it before adopting identity.
- **Fix:** Keyframes are snapshots with string `html`. Other SNAPSHOT events are never dispatched, and they do not stop the forward-apply loop.
- **Files:** src/player/index.js. **Commit:** 3bece42

**4. [Rule 2 - Robustness] Player clock and handler re-entrancy guards**
- **Found during:** Task 2
- **Fix:**
  - Frame deltas are clamped at 0 and non-finite rAF timestamps are ignored.
  - A marker or time handler that seeks or destroys mid-frame ends that frame (seek token check).
  - Each event handler gets its own payload copy.
  - The overlay cache stores only overlays whose identity matches the loaded keyframe (via `isCurrentStream`), so a stale overlay never displaces the valid one.
  - `play({ speed })` applies a valid speed even when already playing.
- **Files:** src/player/index.js. **Commit:** 3bece42

### Test-data and coverage adjustments (no behavior change)

- **P1 "decreasing t" input.** A two-event bare array whose t goes down also makes the derived bounds invalid (`startedAt > endedAt`), and bounds are checked before event order, as the plan's R10 order requires. The test uses a sequence that dips in the middle, so only the order fault is present.
- **P15 unsubscribe check.** The test seeks forward and then backward, so a real re-feed (and `loaded`) happens while handlers are unsubscribed.
- **Playwright extras.**
  - Added a same-keyframe backward seek. It is the identical-srcdoc re-feed, which a probe showed Chromium reloads.
  - Added a check that capture logged no errors.
  - The in-page scripts are serialized functions that use dynamic `import()`, so Node parses them and there is no template-literal escaping. They still import `/src/capture/index.js`, `/src/recorder/index.js`, and `/src/player/index.js` through the route.
- **Extra pins.** Added assertions beyond the behavior list:
  - each viewer `loaded` handler gets its own copy
  - the recorder transport has exactly 2 keys
  - `validateRecording` contains a hostile getter
  - P6 and P13 show zero logger errors and zero stale-mutation warnings
  - failed player factories attach nothing

### Process adjustments

- The executor's `worktree-agent-*` branch allow-list was not applied. The orchestrator directed commits on `record-playback`. The protected-branch deny-list and cwd-drift checks ran before every commit.
- STATE.md, ROADMAP.md, and REQUIREMENTS.md were not touched, and gsd-sdk state handlers were not run, per the orchestrator's constraints. The orchestrator writes tracking. This SUMMARY is left uncommitted.

## Discretion decisions

All plan discretion decisions shipped as written. The player renders nothing until `seek()` or `play()`, `state` reports playback state, there is one load in flight, the clock reads only rAF, the skipIdleMs rule is as specified, `playbackRate` is not scaled, the root barrel re-exports both modules, and there is no keyframe-forcing API. The only refinements are the deviations above.

## Known Stubs

None.

## Threat Flags

None beyond the plan's threat register. T-v9q-01 to T-v9q-07 are mitigated as planned, and T-v9q-08 and T-v9q-09 are accepted and documented.

## Follow-ups (not done, owner's call)

- Re-dispatching the cached overlay after `STREAM.SCROLL` would keep a highlight on its element when the recorded page scrolls. The locked design re-applies only after loads and mutation batches.
- `docs/SECURITY.md` section 8 is not yet pinned by the marker guard in tests/security-chokepoint-purity.test.js. That test file was outside this plan's file list.

## Self-Check: PASSED

- Created files present: src/recorder/index.js, src/recorder/README.md, src/player/index.js, src/player/README.md, tests/recorder.test.js, tests/player.test.js, tests/playwright-player.test.js.
- Commits present on record-playback: 0608f9a, 5ce07b0, 3bece42, c23fa54, 8110aa7.
