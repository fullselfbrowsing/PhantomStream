# recorder

Timestamped capture transport and the portable recording format. The
recorder is a `Transport` that capture sends into directly: every message is
stamped `{ t, type, payload }` with the recorder clock, so a recording holds
exactly the post-masking wire messages capture sent. Play recordings back
with the player (`src/player/`).

The module has no DOM access, no timers, and no side effects at import, so it
imports in bare Node, workers, and pages alike.

## Factory

```js
import { createRecorder } from '@full-self-browsing/phantom-stream/recorder';

const recorder = createRecorder({
  now: () => Date.now(),
  onChunk: undefined,
  chunkMaxEvents: 200,
  chunkMaxMs: 1000,
  recordReady: false,
});
// -> { transport, mark, overlay, identity, flush, toRecording }
```

| Option | Required | Default | Purpose |
|--------|----------|---------|---------|
| `now` | no | `() => Date.now()` | Clock in ms. Every event gets `t = max(now(), previous t)`, so a wall-clock step back never produces a decreasing recording. A non-finite reading reuses the previous `t`. The factory throws `Error('recorder-now-invalid')` for a non-function. |
| `onChunk` | no | none (retained mode) | `(chunk) => void`. Turns on chunk mode (below): events are not retained and finished chunks are handed to this callback. The factory throws `Error('recorder-onchunk-invalid')` for a non-function. |
| `chunkMaxEvents` | no | `200` | Positive integer. Chunk mode emits a chunk once it holds this many events. Otherwise `Error('recorder-chunk-max-events-invalid')`. |
| `chunkMaxMs` | no | `1000` | Positive finite ms. Chunk mode emits the open chunk before an event that would make it span more than this. Otherwise `Error('recorder-chunk-max-ms-invalid')`. |
| `recordReady` | no | `false` | Record `STREAM.READY` too. Capture sends it once at factory creation; it carries no mirror state, so it is dropped by default. |

Factory-time validation is the only place the recorder throws.

## Handle contract

- `transport` — `{ send(type, payload), flush() }`, the capture transport.
  `send` stamps and records one message (keeping the same payload
  reference), drops `STREAM.READY` unless `recordReady`, and tracks the
  identity of every snapshot with string `html`. A message whose type is not
  a non-empty string or whose payload is not an object is not recorded, so
  recorder output always passes the event shape check. `transport.flush` is
  the same function as `recorder.flush`.
- `mark(kind, data?)` — record a host timeline mark
  `{ t, type: 'host:mark', payload: { kind, ...data } }`. `kind` is stamped
  last, so `data.kind` cannot override it, and the payload is a JSON clone
  (functions and `undefined` values drop). Returns `false` and records
  nothing when `kind` is not a non-empty string or `data` cannot be
  serialized (a cycle or a BigInt). Marks are allowed before the first
  snapshot.
- `overlay(payload)` — record a `STREAM.OVERLAY` for the current snapshot,
  following capture's overlay rule (E1): `glow` and `progress` default to
  `null`, and the identity keys are stamped last, so an input can never
  spoof `streamSessionId` or `snapshotId`. Returns `false` and records
  nothing before the first snapshot. The input object is never mutated.
- `identity()` — a fresh copy of `{ streamSessionId, snapshotId }` from the
  latest snapshot, or `null` before the first one.
- `flush()` — record the end time (`max(now(), last t)`) and, in chunk mode,
  emit the open chunk when it holds any event.
- `toRecording(meta?)` — the full recording in retained mode, or `null` in
  chunk mode. `startedAt` is the first event's `t`; `endedAt` is the last
  flush time, or `now()` when the recorder was never flushed, and never less
  than the last event's `t`. `meta` is shallow-copied (a non-object becomes
  `{}`).

## Wiring with capture

```js
import { createCapture } from '@full-self-browsing/phantom-stream/capture';
import { createRecorder } from '@full-self-browsing/phantom-stream/recorder';

const recorder = createRecorder();
const capture = createCapture({ transport: recorder.transport });

capture.start();
// ... the session runs; the host may annotate it:
recorder.mark('action', { label: 'Click "Add to cart"' });
recorder.overlay({ glow: { state: 'active', nid: capture.getNodeId(button) } });
// ...
capture.stop(); // flushes pending mutations, then transport.flush() sets endedAt

const json = JSON.stringify(recorder.toRecording({ title: 'checkout' }));
```

Capture contains transport throws, so a throwing `onChunk` is logged by
capture and never breaks the capture path.

## Recording format

```js
{
  format: 'phantomstream-recording/1', // RECORDING_FORMAT
  version: 1,                          // RECORDING_VERSION
  startedAt: 1795849257000,            // recorder clock ms of the first event
  endedAt: 1795849263000,              // recorder clock ms of the end
  meta: { title: 'checkout' },         // host metadata
  events: [
    { t: 1795849257000, type: 'ext:dom-snapshot', payload: { /* SnapshotPayload */ } },
    { t: 1795849257400, type: 'host:mark', payload: { kind: 'action', label: 'Click' } },
    { t: 1795849257520, type: 'ext:dom-mutations', payload: { /* mutations, identity */ } },
  ],
}
```

- Each event is `{ t, type, payload }`. `type` is a `STREAM.*` protocol
  string exactly as capture sent it, or `HOST_MARK_TYPE` (`'host:mark'`) for
  host marks, whose payload always carries a non-empty string `kind`.
- The time base is the recorder clock in ms (`Date.now()` by default).
  Player time is ms from the first event: `t - events[0].t`.
- `t` never decreases, and playback needs at least one `STREAM.SNAPSHOT`
  whose `payload.html` is a string.
- A recording is JSON-safe: capture payloads and host marks are plain data,
  so `JSON.parse(JSON.stringify(recording))` validates and plays the same.

`createRecording({ events, meta, startedAt, endedAt })` builds this object.
`events` is copied; `meta` is shallow-copied (a non-object becomes `{}`);
`startedAt` and `endedAt` default to the first and last event times (`0` and
`0` with no events), and explicit finite values are kept. It never
validates. `validateRecording(rec)` does (below).

## Chunk mode

Pass `onChunk` to stream a recording out as it is made instead of holding it
in memory:

```js
const recorder = createRecorder({
  onChunk(chunk) {
    upload(chunk); // { seq, t0, t1, keyframe, events }
  },
});
setInterval(() => recorder.flush(), 5000); // optional timed cut
```

- Chunks are keyframe-aligned: every `STREAM.SNAPSHOT` opens a new chunk, so
  a chunk holds at most one snapshot, and only at index 0. `keyframe` is
  `true` when `events[0]` is a snapshot; playback can start from such a
  chunk without any earlier one.
- A chunk is emitted when it reaches `chunkMaxEvents`, before an event that
  would make it span more than `chunkMaxMs`, or on `flush()`. An empty open
  chunk emits nothing.
- There are no timers: a chunk is cut on the next event or on `flush()`.
  Hosts that want timed uploads call `flush()` on their own interval.
- `onChunk` runs synchronously. The recorder places the event and updates
  its own state (resets the open chunk, increments `seq`) before calling it,
  so a throwing `onChunk` propagates to the caller without corrupting the
  recorder or losing the event.
- Events are not retained, so `toRecording()` returns `null`. Rebuild a
  recording from the stored chunks, in `seq` order:

```js
import { createRecording, validateRecording } from '@full-self-browsing/phantom-stream/recorder';

const recording = createRecording({
  events: chunks.flatMap((c) => c.events),
  meta: { title: 'checkout' },
});
validateRecording(recording); // -> { ok: true }
```

## Recording while also streaming live

Capture takes one transport. To record a session that is also mirrored live,
pass a host-written transport that fans out to both:

```js
const live = transport; // the transport you already stream with
const recorder = createRecorder();

const capture = createCapture({
  transport: {
    send(type, payload) {
      recorder.transport.send(type, payload);
      live.send(type, payload);
    },
    flush() {
      recorder.transport.flush();
      if (typeof live.flush === 'function') return live.flush();
    },
  },
});
```

The recorder keeps the payload reference it is given and never mutates it.

## validateRecording reasons

`validateRecording(rec)` returns `{ ok: true }` or
`{ ok: false, error }`. It never throws, checks structure in this order, and
reports the first fault only:

| `error` | Meaning |
|---------|---------|
| `recording-not-object` | Not a non-array object (or reading it threw). |
| `recording-format-unsupported` | `format` is not `'phantomstream-recording/1'`. |
| `recording-version-unsupported` | `version` is not `1`. |
| `recording-bounds-invalid` | `startedAt` or `endedAt` is not finite, or `startedAt` is greater than `endedAt`. |
| `recording-meta-invalid` | `meta` is not a non-array object. |
| `recording-events-missing` | `events` is not an array, or is empty. |
| `recording-event-invalid` | An event lacks a finite `t`, a non-empty string `type`, or an object `payload`, or a `host:mark` payload lacks a non-empty string `kind`. |
| `recording-time-decreasing` | An event's `t` is below the previous event's `t`. |
| `recording-no-snapshot` | No `STREAM.SNAPSHOT` has a string `payload.html`. |

Validation is structural only. It does not make a recording trustworthy:
the player still routes every payload through the viewer's sanitizers.

## Keyframes and seek cost

The player rebuilds any moment from the nearest snapshot at or before it,
then applies every later event up to that moment. Seek cost therefore grows
with the distance from the last snapshot. Capture mints a snapshot on every
`start()`, so calling `capture.start()` at quiet points (for example after
each agent action settles) adds a fresh keyframe, bounds that cost, and in
chunk mode starts a new keyframe chunk.

## Privacy

A recording holds exactly the post-masking wire content: DOM text,
attribute values, unmasked form values, overlay labels, and mark data.
Masking happens in capture, before a message reaches the recorder, so
configure `blockSelector`, `maskTextSelector`, and `maskInputs` before
recording. Treat stored recordings like the live stream (access control,
retention, encryption at rest). See `docs/SECURITY.md`.
