// PhantomStream recorder: a timestamped capture transport plus the portable
// recording format ('phantomstream-recording/1').
//
// createRecorder() returns a Transport that capture sends into directly.
// Every message is stamped { t, type, payload } with the recorder clock, so a
// recording holds exactly the post-masking wire messages capture sends: the
// recorder never reads the page, and masking (blockSelector,
// maskTextSelector, maskInputs, the asset URL maskers) has already run in
// capture before a message reaches it. Hosts add their own timeline entries
// with mark() and agent highlights with overlay(). Optional chunk mode emits
// keyframe-aligned chunks for streaming upload instead of retaining events.
//
// No DOM access and no side effects at import: the module only reads the
// protocol constants, so it imports in bare Node, workers, and pages alike.
// There are no timers either; chunks are cut on the next event or flush().

import { STREAM } from '../protocol/messages.js';

/** Recording format id carried in every recording. */
export const RECORDING_FORMAT = 'phantomstream-recording/1';

/** Recording schema version carried in every recording. */
export const RECORDING_VERSION = 1;

/** Event type of host timeline marks. Never a wire message type. */
export const HOST_MARK_TYPE = 'host:mark';

// Chunk mode defaults: a chunk is cut after this many events, or before an
// event that would make it span more than this many ms of recorder time.
var DEFAULT_CHUNK_MAX_EVENTS = 200; // events per chunk
var DEFAULT_CHUNK_MAX_MS = 1000; // 1 s of recorder time per chunk

/**
 * One recorded message: the recorder clock time in ms, the wire type (or
 * HOST_MARK_TYPE), and the payload exactly as it was sent.
 *
 * @typedef {Object} RecordingEvent
 * @property {number} t
 *   Recorder clock time in ms. Never decreases within a recording.
 * @property {string} type
 *   A STREAM.* protocol string, or HOST_MARK_TYPE for host marks.
 * @property {Object} payload
 *   The wire payload (same reference as sent), or the JSON-safe mark data
 *   with its `kind`.
 */

/**
 * A portable recording. JSON-safe whenever its payloads are (capture
 * payloads and host marks always are).
 *
 * @typedef {Object} Recording
 * @property {string} format
 *   Exactly RECORDING_FORMAT.
 * @property {number} version
 *   Exactly RECORDING_VERSION.
 * @property {number} startedAt
 *   Recorder clock ms of the first event.
 * @property {number} endedAt
 *   Recorder clock ms of the end of the recording (the last flush, never
 *   below the last event's t).
 * @property {Object} meta
 *   Host metadata, shallow-copied from toRecording(meta).
 * @property {RecordingEvent[]} events
 *   Non-decreasing t; at least one STREAM.SNAPSHOT for playback.
 */

/**
 * One chunk-mode upload unit. A chunk whose first event is a snapshot is a
 * keyframe: playback can start from it without any earlier chunk.
 *
 * @typedef {Object} RecordingChunk
 * @property {number} seq
 *   0-based chunk counter.
 * @property {number} t0
 *   t of the first event in the chunk.
 * @property {number} t1
 *   t of the last event in the chunk.
 * @property {boolean} keyframe
 *   True when events[0] is a STREAM.SNAPSHOT.
 * @property {RecordingEvent[]} events
 *   At most one snapshot, and only at index 0.
 */

/**
 * @typedef {Object} RecorderOptions
 * @property {() => number} [now]
 *   Clock in ms. Defaults to Date.now(). A non-finite reading reuses the
 *   previous event time.
 * @property {(chunk: RecordingChunk) => void} [onChunk]
 *   Enables chunk mode: events are not retained, and each finished chunk is
 *   handed to this callback synchronously.
 * @property {number} [chunkMaxEvents]
 *   Positive integer. Chunk mode cuts a chunk once it holds this many
 *   events. Default 200.
 * @property {number} [chunkMaxMs]
 *   Positive finite ms. Chunk mode cuts before an event that would make the
 *   chunk span more than this. Default 1000.
 * @property {boolean} [recordReady]
 *   Record STREAM.READY readiness pings too. Default false.
 */

/**
 * Capture-compatible transport returned on the recorder handle.
 *
 * @typedef {Object} RecorderTransport
 * @property {(type: string, payload: Object) => void} send
 *   Stamp and record one wire message.
 * @property {() => void} flush
 *   Same function as Recorder.flush; capture.stop() calls it.
 */

/**
 * @typedef {Object} RecorderIdentity
 * @property {string} streamSessionId
 * @property {number} snapshotId
 */

/**
 * @typedef {Object} Recorder
 * @property {RecorderTransport} transport
 *   Pass to createCapture({ transport }).
 * @property {(kind: string, data?: Object) => boolean} mark
 *   Record a JSON-safe host mark. Returns false (recording nothing) for an
 *   empty kind or data that cannot be serialized.
 * @property {(payload: Object) => boolean} overlay
 *   Record a STREAM.OVERLAY with the current identity stamped last. Returns
 *   false (recording nothing) before the first snapshot.
 * @property {() => (RecorderIdentity|null)} identity
 *   A copy of the latest snapshot identity, or null before the first one.
 * @property {() => void} flush
 *   Mark the end time and, in chunk mode, emit the partial chunk.
 * @property {(meta?: Object) => (Recording|null)} toRecording
 *   The retained recording, or null in chunk mode.
 */

/**
 * @typedef {Object} RecordingValidation
 * @property {boolean} ok
 * @property {string} [error]
 *   Lowercase kebab-case reason, present only when ok is false.
 */

function isFiniteNumber(value) {
  return typeof value === 'number' && isFinite(value);
}

function isRecordObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The per-event structural rule, shared by validateRecording and the
 * recorder itself so the recorder never records an event that validation
 * would reject: a non-empty string type, a non-array object payload, and a
 * non-empty string kind on host marks.
 * @param {*} type
 * @param {*} payload
 * @returns {boolean}
 */
function isEventBody(type, payload) {
  if (typeof type !== 'string' || type === '') return false;
  if (!isRecordObject(payload)) return false;
  if (type === HOST_MARK_TYPE &&
      (typeof payload.kind !== 'string' || payload.kind === '')) {
    return false;
  }
  return true;
}

/** A snapshot the viewer can render: STREAM.SNAPSHOT with string html. */
function isRenderableSnapshot(type, payload) {
  return type === STREAM.SNAPSHOT && isRecordObject(payload) &&
    typeof payload.html === 'string';
}

function eventTime(event) {
  return event && isFiniteNumber(event.t) ? event.t : null;
}

function defaultNow() {
  return Date.now();
}

/**
 * Build a recording object from events (and optional bounds and meta).
 * Never validates: pair it with validateRecording when the input is not
 * the recorder's own output.
 *
 * Bounds default to the first and last event times (0 and 0 with no
 * events); explicit finite startedAt/endedAt are kept as given.
 *
 * @param {{events?: RecordingEvent[], meta?: Object, startedAt?: number, endedAt?: number}} [options]
 * @returns {Recording}
 */
export function createRecording(options) {
  var cfg = options || {};
  var events = Array.isArray(cfg.events) ? cfg.events.slice() : [];
  var meta = isRecordObject(cfg.meta) ? Object.assign({}, cfg.meta) : {};
  var firstT = events.length ? eventTime(events[0]) : null;
  var lastT = events.length ? eventTime(events[events.length - 1]) : null;
  var startedAt = isFiniteNumber(cfg.startedAt)
    ? cfg.startedAt
    : (firstT !== null ? firstT : 0);
  var endedAt = isFiniteNumber(cfg.endedAt)
    ? cfg.endedAt
    : (lastT !== null ? lastT : startedAt);
  return {
    format: RECORDING_FORMAT,
    version: RECORDING_VERSION,
    startedAt: startedAt,
    endedAt: endedAt,
    meta: meta,
    events: events
  };
}

/**
 * Structural check of a recording. Never throws. Checks, in order: an
 * object, the format, the version, finite bounds with startedAt not above
 * endedAt, a non-array object meta, a non-empty events array, each event's
 * shape, non-decreasing t, and at least one snapshot with string html.
 * Reports the first fault only. It checks structure, not content: payloads
 * still go through the viewer's sanitizers at playback.
 *
 * @param {*} rec
 * @returns {RecordingValidation}
 */
export function validateRecording(rec) {
  try {
    if (!isRecordObject(rec)) return { ok: false, error: 'recording-not-object' };
    if (rec.format !== RECORDING_FORMAT) {
      return { ok: false, error: 'recording-format-unsupported' };
    }
    if (rec.version !== RECORDING_VERSION) {
      return { ok: false, error: 'recording-version-unsupported' };
    }
    if (!isFiniteNumber(rec.startedAt) || !isFiniteNumber(rec.endedAt) ||
        rec.startedAt > rec.endedAt) {
      return { ok: false, error: 'recording-bounds-invalid' };
    }
    if (!isRecordObject(rec.meta)) return { ok: false, error: 'recording-meta-invalid' };
    var events = rec.events;
    if (!Array.isArray(events) || events.length === 0) {
      return { ok: false, error: 'recording-events-missing' };
    }
    var previousT = -Infinity;
    var hasSnapshot = false;
    for (var i = 0; i < events.length; i++) {
      var event = events[i];
      if (!isRecordObject(event) || !isFiniteNumber(event.t) ||
          !isEventBody(event.type, event.payload)) {
        return { ok: false, error: 'recording-event-invalid' };
      }
      if (event.t < previousT) return { ok: false, error: 'recording-time-decreasing' };
      previousT = event.t;
      if (isRenderableSnapshot(event.type, event.payload)) hasSnapshot = true;
    }
    if (!hasSnapshot) return { ok: false, error: 'recording-no-snapshot' };
    return { ok: true };
  } catch (err) {
    // A hostile object (a throwing getter or proxy trap) is not a recording.
    return { ok: false, error: 'recording-not-object' };
  }
}

/**
 * Create a recorder: a capture transport that timestamps every message into
 * a portable recording.
 *
 * Retained mode (no onChunk) keeps every event; toRecording(meta) returns
 * the full recording. Chunk mode (onChunk given) retains nothing: every
 * snapshot opens a new keyframe chunk, and a chunk is emitted when it
 * reaches chunkMaxEvents, before an event that would make it span more than
 * chunkMaxMs, or on flush(). onChunk runs synchronously; the recorder
 * updates its own state first, so a throwing onChunk propagates to the
 * caller without corrupting the recorder (capture contains transport
 * throws).
 *
 * @param {RecorderOptions} [options]
 * @returns {Recorder}
 */
export function createRecorder(options) {
  var cfg = options || {};

  // Factory-time validation is the only place the recorder throws.
  var now = cfg.now == null ? defaultNow : cfg.now;
  if (typeof now !== 'function') throw new Error('recorder-now-invalid');
  var onChunk = cfg.onChunk == null ? null : cfg.onChunk;
  if (onChunk !== null && typeof onChunk !== 'function') {
    throw new Error('recorder-onchunk-invalid');
  }
  var chunkMaxEvents = cfg.chunkMaxEvents == null
    ? DEFAULT_CHUNK_MAX_EVENTS
    : cfg.chunkMaxEvents;
  if (!isFiniteNumber(chunkMaxEvents) || chunkMaxEvents < 1 ||
      Math.floor(chunkMaxEvents) !== chunkMaxEvents) {
    throw new Error('recorder-chunk-max-events-invalid');
  }
  var chunkMaxMs = cfg.chunkMaxMs == null ? DEFAULT_CHUNK_MAX_MS : cfg.chunkMaxMs;
  if (!isFiniteNumber(chunkMaxMs) || chunkMaxMs <= 0) {
    throw new Error('recorder-chunk-max-ms-invalid');
  }
  var recordReady = cfg.recordReady === true;

  var retained = []; // retained mode: every event
  var chunk = []; // chunk mode: the open chunk
  var seq = 0; // chunk mode: the next chunk's seq
  var lastT = null; // t of the newest event, or null before the first
  var lastFlushAt = null; // time of the newest flush(), or null
  var identity = null; // { streamSessionId, snapshotId } of the newest snapshot

  /** A finite clock reading, or null (a throwing clock counts as non-finite). */
  function readNow() {
    var value;
    try {
      value = now();
    } catch (err) {
      return null;
    }
    return isFiniteNumber(value) ? value : null;
  }

  /** t = max(now(), previous t): a wall-clock step back never decreases t. */
  function stamp() {
    var value = readNow();
    var t;
    if (value === null) {
      t = lastT === null ? 0 : lastT;
    } else {
      t = lastT === null ? value : Math.max(value, lastT);
    }
    lastT = t;
    return t;
  }

  /** Detach the open chunk and advance seq. The caller hands it to onChunk. */
  function takeChunk() {
    var events = chunk;
    chunk = [];
    var out = {
      seq: seq,
      t0: events[0].t,
      t1: events[events.length - 1].t,
      keyframe: events[0].type === STREAM.SNAPSHOT,
      events: events
    };
    seq += 1;
    return out;
  }

  function record(type, payload) {
    var event = { t: stamp(), type: type, payload: payload };
    if (!onChunk) {
      retained.push(event);
      return;
    }
    // Place the event BEFORE calling onChunk so a throwing callback never
    // loses it: every state update happens first, then the callbacks run.
    var ready = [];
    if (chunk.length > 0 &&
        (type === STREAM.SNAPSHOT || event.t - chunk[0].t > chunkMaxMs)) {
      ready.push(takeChunk());
    }
    chunk.push(event);
    if (chunk.length >= chunkMaxEvents) ready.push(takeChunk());
    for (var i = 0; i < ready.length; i++) onChunk(ready[i]);
  }

  /**
   * Capture-facing send. STREAM.READY is dropped unless recordReady. A
   * message whose type is not a non-empty string or whose payload is not an
   * object is not recorded, so recorder output always passes the event
   * shape check. A renderable snapshot updates the tracked identity.
   * @param {string} type
   * @param {Object} payload
   */
  function send(type, payload) {
    if (type === STREAM.READY && !recordReady) return;
    if (!isEventBody(type, payload)) return;
    if (isRenderableSnapshot(type, payload)) {
      identity = {
        streamSessionId: payload.streamSessionId || '',
        snapshotId: payload.snapshotId || 0
      };
    }
    record(type, payload);
  }

  /**
   * Record the end time (max of now() and the newest event t) and, in chunk
   * mode, emit the open chunk when it holds any event. capture.stop() calls
   * this through transport.flush. Hosts that want timed uploads call it on
   * their own interval.
   */
  function flush() {
    var value = readNow();
    var at = value === null ? (lastT === null ? 0 : lastT) : value;
    if (lastT !== null && at < lastT) at = lastT;
    lastFlushAt = at;
    if (onChunk && chunk.length > 0) onChunk(takeChunk());
  }

  /**
   * Record an agent overlay against the current snapshot. Mirrors capture's
   * overlay rule (E1): glow and progress default to null and the identity
   * keys are assigned LAST, so an input can never spoof the stream identity.
   * The input object is never mutated.
   * @param {Object} payload
   * @returns {boolean}
   */
  function overlay(payload) {
    if (!identity) return false;
    var body = Object.assign(
      { glow: null, progress: null },
      isRecordObject(payload) ? payload : {},
      { streamSessionId: identity.streamSessionId, snapshotId: identity.snapshotId }
    );
    body.glow = body.glow || null;
    body.progress = body.progress || null;
    record(STREAM.OVERLAY, body);
    return true;
  }

  /**
   * Record a host timeline mark { kind, ...data }. kind is stamped last so
   * data.kind cannot override it, and the payload is a JSON clone (functions
   * and undefined values drop). Allowed before the first snapshot.
   * @param {string} kind
   * @param {Object} [data]
   * @returns {boolean} false, recording nothing, for an empty kind or data
   *   that cannot be serialized (a cycle or a BigInt)
   */
  function mark(kind, data) {
    if (typeof kind !== 'string' || kind === '') return false;
    var payload;
    try {
      payload = JSON.parse(JSON.stringify(
        Object.assign({}, isRecordObject(data) ? data : {}, { kind: kind })
      ));
    } catch (err) {
      return false;
    }
    if (!isEventBody(HOST_MARK_TYPE, payload) || payload.kind !== kind) return false;
    record(HOST_MARK_TYPE, payload);
    return true;
  }

  function getIdentity() {
    return identity
      ? { streamSessionId: identity.streamSessionId, snapshotId: identity.snapshotId }
      : null;
  }

  /**
   * The retained recording: startedAt is the first event's t, endedAt the
   * newest flush time (or now() when never flushed), never below the last
   * event's t. Returns null in chunk mode, where hosts rebuild a recording
   * with createRecording({ events: chunks.flatMap((c) => c.events) }).
   * @param {Object} [meta]
   * @returns {Recording|null}
   */
  function toRecording(meta) {
    if (onChunk) return null;
    var events = retained.slice();
    var end = lastFlushAt;
    if (end === null) {
      var value = readNow();
      end = value === null ? (lastT === null ? 0 : lastT) : value;
    }
    if (lastT !== null && end < lastT) end = lastT;
    return createRecording({
      events: events,
      meta: meta,
      startedAt: events.length ? events[0].t : end,
      endedAt: end
    });
  }

  return {
    transport: { send: send, flush: flush },
    mark: mark,
    overlay: overlay,
    identity: getIdentity,
    flush: flush,
    toRecording: toRecording
  };
}
