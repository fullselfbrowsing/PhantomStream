# player

Seekable, speed-controlled, inert playback of a PhantomStream recording (see
`src/recorder/`). The player creates a viewer (`createViewer`) in the host
container over a private transport and feeds it recorded messages, so a
recording renders exactly as the live stream did, through the same
sanitizers, srcdoc CSP, sandbox, and asset gate. The player writes no HTML
itself, and the sandbox stays exactly `allow-same-origin`.

The module touches no DOM, timers, or frames at import, so it imports in
bare Node.

## Factory

```js
import { createPlayer } from '@full-self-browsing/phantom-stream/player';

const player = createPlayer({ container, recording: JSON.parse(text) });
await player.seek(0); // nothing renders until seek() or play()
player.play({ speed: 2 });
// -> { seek, play, pause, setSpeed, currentTime, duration, playing, markers, on, destroy }
```

| Option | Required | Default | Purpose |
|--------|----------|---------|---------|
| `container` | yes | — | Host element the playback viewer is appended into. It must be connected to a document: the mirror only loads in a connected iframe. The factory throws `Error('player-container-required')` when it has no `appendChild`. |
| `recording` | yes | — | A recording (`{ format, version, startedAt, endedAt, meta, events }`) or a bare array of `{ t, type, payload }` events. Validated with `validateRecording` at creation; failures throw `Error('player-recording-invalid:' + reason)`, for example `player-recording-invalid:recording-no-snapshot`. |
| `logger` | no | console-backed (`info`/`warn`/`error`) | Shared with the viewer. Host event handler errors log as `'[Player] event handler failed'`. |
| `document` | no | — | Construction-document fallback, passed to `createViewer`. |
| `skipIdleMs` | no | `0` | During play, an idle gap never plays for more than this many recording ms. `0` plays every gap in full. Negative or non-finite values throw `Error('player-skip-idle-invalid')`. |
| `inert` | no | `true` | Make the mirror inert (below). Pass `false` only for trusted recordings. |
| `mediaMode` | no | `'reference'` | `'reference'`, `'poster'`, or `'off'`, passed to `createViewer` (which throws `Error('viewer-mediamode-invalid')` otherwise). |
| `assetOriginPolicy` | no | — | Asset origin hook, passed to `createViewer` unchanged. |
| `allowAssetOrigins` | no | — | Asset host allowlist, passed to `createViewer` unchanged. |

Creation is synchronous and deterministic: it validates, builds the viewer,
applies the inert default, and renders nothing.

## Handle contract

- `seek(ms)` — show exactly the recorded state at `ms` (clamped to
  `[0, duration]`, non-finite means `0`). Returns a promise that resolves
  once that state is applied, or once a newer seek supersedes this one.
  Resolves immediately after `destroy()`.
- `play({ speed }?)` — start the frame clock. A `speed` outside
  `[0.25, 16]` (or not a number) throws `Error('player-speed-invalid')`
  synchronously. From the end of the recording, play restarts at `0`.
  Returns a promise that resolves once the first frame is scheduled.
- `pause()` — stop the clock at the current frame time.
- `setSpeed(x)` — change the speed with the same validation as `play`.
  It applies from the next frame.
- `currentTime`, `duration`, `playing` — read-only getters. Times are ms
  from the first event; `duration` is the later of the last event and the
  recording's `endedAt`, minus the first event's `t`.
- `markers()` — fresh copies of every host mark as
  `{ ...data, kind, t }` with `t` in ms from the first event.
- `on(eventName, handler)` — subscribe (below). Returns an unsubscribe
  function. Unknown names, or a handler that is not a function, throw
  `Error('player-event-unsupported')`.
- `destroy()` — stop playback, resolve any waiting seek, destroy the viewer
  (its root leaves the container), and drop every subscription. Idempotent;
  later `seek()` and `play()` calls resolve without effect, and `markers()`
  keeps working.

## Events

| Event | Payload | When | Replayed on subscribe |
|-------|---------|------|-----------------------|
| `time` | `{ currentTime, duration }` | Once per frame during play and once per completed seek. | no |
| `marker` | `{ ...data, kind, t }` | During `play()` only, as the clock passes each host mark. Seeks do not "pass" marks. | no |
| `ended` | `{ currentTime, duration }` | Once, when play reaches the duration. | no |
| `state` | `{ state: 'paused' \| 'playing' \| 'ended', currentTime }` | On each playback state change. A seek from `'ended'` returns to `'paused'`. | yes, immediately |
| `loaded` | `{ streamSessionId, snapshotId }` | Each time the viewer finishes loading a snapshot document (forwarded from the viewer's `loaded` event), before the seek that fed it applies later events. | no |

Each handler receives its own payload copy, and a throwing handler never
stops the others.

## Seek semantics

1. Pick the keyframe: the nearest snapshot at or before the target, or the
   first snapshot when none is that early.
2. Feed it to the viewer and wait for its `loaded` event. The viewer drops
   mutations that arrive before a snapshot's document loads, so nothing is
   applied until then.
3. Apply every later event with a time at or before the target, in order.

When seeks overlap, the last one wins: an older seek stops at its next wait,
and its promise resolves without applying anything more. At most one
snapshot load is in flight; a seek that arrives during a load waits for it to
settle, then plans against its own target.

A forward seek inside the keyframe window that is already loaded (same
keyframe, target not behind the current time) applies only the new events
and does not re-feed the snapshot. Backward seeks and keyframe changes
rebuild from the keyframe. Seek cost therefore grows with the distance from
the last snapshot; see the recorder README for keyframe guidance.

## Play semantics

- The clock reads only `requestAnimationFrame` timestamps (with a 16 ms
  timer fallback when the window has none) and advances by frame time
  times speed (`PLAYER_MIN_SPEED` 0.25 to `PLAYER_MAX_SPEED` 16).
- When the clock reaches a snapshot, it holds at that snapshot's time until
  the document loads, then the next frame rebases instead of jumping ahead,
  so no event is applied to the old document.
- With `skipIdleMs > 0`, when the next event (or the end) is more than
  `skipIdleMs` ahead, the clock jumps so it is exactly `skipIdleMs` ahead.
  No event is ever skipped.
- At the duration, play stops, `state` becomes `'ended'`, and `ended`
  fires once. Calling `play()` again restarts at `0`.

## Overlay continuity

An anchored overlay (the agent highlight) is positioned when its overlay
message arrives. The player caches the latest overlay for the loaded
snapshot identity and re-dispatches it after each load and after each
mutation batch, so the highlight follows its element and hides once that
element is removed.

## Media

Recorded `STREAM.MEDIA` messages carry the capture clock in `sentAt`. The
player rewrites `sentAt` onto the playback clock, on a copy (the recording is
never mutated), so the viewer's reconciler expects exactly the recorded media
position at the current playback time. `playbackRate` is not scaled, because
browsers throw outside their supported range: at speeds other than 1x the
mirrored element plays at its recorded rate and resyncs at each recorded
media update. Media loads by reference at playback time (see Security).

## Resync policy

When the viewer detects drift (stale misses), it asks its transport for a
fresh snapshot with `CONTROL.START`. The player answers by re-seeking the
current time with a forced re-feed, at most once per keyframe window; the
record of resynced windows is cleared on every host `seek()`. A recording
that keeps drifting therefore costs one extra re-feed, never a loop.

## Ignored controls and events

The player ignores every viewer control except `CONTROL.START`: subtree
requests and remote-control frames have no capture to answer them. It
never sends `STREAM.READY`, recorded `STREAM.SUBTREE_RESPONSE` messages
(they answer request ids this viewer never issued), host marks, or
snapshots without string `html` to the viewer. Everything else is
dispatched as recorded.

## Inert mirror

A sandboxed srcdoc frame runs no script, but it can still follow a link
click (navigation needs no script) and take keyboard focus. By default the
player therefore sets the `inert` attribute, `pointer-events: none`, and
`tabindex="-1"` on the mirror iframe, through DOM attribute and style APIs
only. Clicks and keys never reach mirrored links or forms, and the mirror
never navigates away from the recording. `inert: false` leaves the mirror
interactive; use it only for recordings you trust.

## Environment

- The container must be connected to a document; the mirror only loads in a
  connected iframe, so `seek()` never resolves in a detached container.
- Nothing renders until `seek()` or `play()`.
- jsdom never parses srcdoc. Tests write the srcdoc into
  `contentDocument` with the close-only glue
  (`cd.open(); cd.write(iframe.getAttribute('srcdoc')); cd.close();`) after
  every snapshot the player feeds; `close()` fires the one load the player
  waits for. Never dispatch an extra load by hand (see
  `tests/player.test.js`).
- Background tabs throttle `requestAnimationFrame`, so play advances only
  while the page is visible.

## Security

Recordings are attacker-influenced input exactly like a live stream, and
they hold page content at rest. See `docs/SECURITY.md` (Recordings and
playback).
