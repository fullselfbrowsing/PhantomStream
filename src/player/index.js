// PhantomStream player: seekable, speed-controlled, inert playback of a
// recording (see src/recorder/) through createViewer.
//
// The player creates a viewer in the host container over a private
// ViewerTransport and feeds it recorded messages. It writes no HTML itself:
// every recorded payload goes through the viewer's render sanitizers, the
// srcdoc CSP, the sandbox (which stays exactly allow-same-origin), and the
// fail-closed asset gate, exactly as a live stream would. A seek feeds the
// nearest snapshot at or before the target, waits for the viewer's 'loaded'
// event, then applies every later event up to the target. Play is a frame
// clock that reads only requestAnimationFrame timestamps.
//
// No DOM access at import: window, document, frames, and timers are touched
// only inside createPlayer and the functions it builds, so the module
// imports in bare Node.

import { createViewer } from '../renderer/index.js';
import { STREAM, CONTROL, isCurrentStream } from '../protocol/messages.js';
import { createRecording, validateRecording, HOST_MARK_TYPE } from '../recorder/index.js';

/** Slowest playback speed (a quarter of recorded time). */
export const PLAYER_MIN_SPEED = 0.25;

/** Fastest playback speed (16 times recorded time). */
export const PLAYER_MAX_SPEED = 16;

// Frame cadence when the window has no requestAnimationFrame (about 60 Hz).
var FRAME_FALLBACK_MS = 16;

/**
 * @typedef {Object} PlayerOptions
 * @property {Element} container
 *   Required. Host element the playback viewer is appended into. It must be
 *   connected to a document: the mirror only loads in a connected iframe.
 *   Otherwise the factory throws Error('player-container-required').
 * @property {import('../recorder/index.js').Recording|import('../recorder/index.js').RecordingEvent[]} recording
 *   Required. A Recording (see the recorder module) or a bare array of
 *   RecordingEvent objects. Validated at creation; an invalid one throws
 *   Error('player-recording-invalid:' + reason).
 * @property {{info: Function, warn: Function, error: Function}} [logger]
 *   Optional. Defaults to a console-backed logger. Shared with the viewer.
 * @property {Document} [document]
 *   Optional construction-document fallback, passed to createViewer.
 * @property {number} [skipIdleMs]
 *   Optional cap, in recording ms, on how long an idle gap plays. 0 (the
 *   default) plays every gap in full. Negative or non-finite values throw
 *   Error('player-skip-idle-invalid').
 * @property {boolean} [inert]
 *   Optional. Default true: the mirror iframe gets the inert attribute,
 *   pointer-events none, and tabindex -1, so pointer and keyboard input
 *   never reach mirrored links or forms. Pass false only for trusted
 *   recordings.
 * @property {string} [mediaMode]
 *   'reference' (default), 'poster', or 'off'. Passed to createViewer, which
 *   throws Error('viewer-mediamode-invalid') for anything else.
 * @property {Function} [assetOriginPolicy]
 *   Optional asset origin hook, passed to createViewer unchanged.
 * @property {string[]} [allowAssetOrigins]
 *   Optional asset host allowlist, passed to createViewer unchanged.
 */

/**
 * A host mark on the playback timeline: the recorded mark data plus its
 * kind and its time in ms from the first event.
 *
 * @typedef {{t: number, kind: string} & Object<string, *>} PlayerMarker
 */

/**
 * @typedef {Object} PlayerTimeEvent
 * @property {number} currentTime
 *   Playback position in ms from the first event.
 * @property {number} duration
 *   Recording length in ms.
 */

/**
 * @typedef {Object} PlayerStateEvent
 * @property {'paused'|'playing'|'ended'} state
 * @property {number} currentTime
 */

/**
 * @typedef {Object} PlayerHandle
 * @property {(ms: number) => Promise<void>} seek
 *   Show exactly the recorded state at ms (clamped to [0, duration]).
 *   Resolves once that state is applied, or once a newer seek supersedes
 *   this one.
 * @property {(options?: {speed?: number}) => Promise<void>} play
 *   Start the frame clock. Throws Error('player-speed-invalid')
 *   synchronously for a bad speed. From the end, restarts at 0.
 * @property {() => void} pause
 * @property {(speed: number) => void} setSpeed
 *   Speed in [PLAYER_MIN_SPEED, PLAYER_MAX_SPEED]; otherwise throws
 *   Error('player-speed-invalid').
 * @property {number} currentTime
 *   Read-only playback position in ms from the first event.
 * @property {number} duration
 *   Read-only recording length in ms.
 * @property {boolean} playing
 *   Read-only.
 * @property {() => PlayerMarker[]} markers
 *   Fresh copies of every host mark, in timeline order.
 * @property {(eventName: 'time'|'ended'|'marker'|'state'|'loaded', handler: (event: Object) => void) => (() => void)} on
 *   Subscribe to playback events. Returns unsubscribe. Only 'state' calls
 *   the handler immediately with the current value. Unknown names or
 *   non-function handlers throw Error('player-event-unsupported').
 * @property {() => void} destroy
 *   Stop playback, resolve waiting seeks, and remove the viewer. Idempotent.
 */

function isFiniteNumber(value) {
  return typeof value === 'number' && isFinite(value);
}

/** A snapshot the viewer renders: a keyframe. Any other snapshot is skipped. */
function isKeyframeEvent(event) {
  return event.type === STREAM.SNAPSHOT && !!event.payload &&
    typeof event.payload.html === 'string';
}

function assertSpeed(speed) {
  if (!isFiniteNumber(speed) || speed < PLAYER_MIN_SPEED || speed > PLAYER_MAX_SPEED) {
    throw new Error('player-speed-invalid');
  }
}

/**
 * Create a player for one recording in a host container. Creation is
 * synchronous and renders nothing: call seek() or play() to show a frame.
 *
 * @param {PlayerOptions} options
 * @returns {PlayerHandle}
 */
export function createPlayer(options) {
  var cfg = options || {};

  // --- Factory-time validation: the only place the player throws (besides
  // the synchronous speed checks). Nothing is attached until all pass. ---
  var container = cfg.container;
  if (!container || typeof container !== 'object' || typeof container.appendChild !== 'function') {
    throw new Error('player-container-required');
  }
  var recording = Array.isArray(cfg.recording)
    ? createRecording({ events: cfg.recording })
    : cfg.recording;
  var verdict = validateRecording(recording);
  if (!verdict.ok) {
    throw new Error('player-recording-invalid:' + verdict.error);
  }
  var skipIdleMs = cfg.skipIdleMs === undefined ? 0 : cfg.skipIdleMs;
  if (!isFiniteNumber(skipIdleMs) || skipIdleMs < 0) {
    throw new Error('player-skip-idle-invalid');
  }
  var inert = cfg.inert !== false;
  var logger = cfg.logger || {
    info: function () { console.info.apply(console, arguments); },
    warn: function () { console.warn.apply(console, arguments); },
    error: function () { console.error.apply(console, arguments); }
  };

  // --- Timeline derived from the validated recording. Times are ms from
  // the first event (rel). The events array is copied; payloads are shared
  // and never mutated (media payloads are rebased on a copy). ---
  var events = recording.events.slice();
  var t0 = events[0].t;
  var lastT = events[events.length - 1].t;
  if (isFiniteNumber(recording.endedAt) && recording.endedAt > lastT) lastT = recording.endedAt;
  var duration = lastT - t0;
  var keyframeIndexes = [];
  var markerAt = new Map(); // event index -> PlayerMarker
  var markerList = [];
  events.forEach(function (event, index) {
    if (isKeyframeEvent(event)) {
      keyframeIndexes.push(index);
    } else if (event.type === HOST_MARK_TYPE) {
      var marker = Object.assign({}, event.payload, { t: event.t - t0 });
      markerAt.set(index, marker);
      markerList.push(marker);
    }
  });

  function rel(index) {
    return events[index].t - t0;
  }

  /** The last keyframe at or before target, else the first keyframe. */
  function keyframeFor(target) {
    var chosen = keyframeIndexes[0];
    for (var k = 0; k < keyframeIndexes.length; k++) {
      if (rel(keyframeIndexes[k]) <= target) {
        chosen = keyframeIndexes[k];
      } else {
        break;
      }
    }
    return chosen;
  }

  // --- Playback state ---
  var position = 0; // ms from the first event
  var appliedIndex = -1; // newest event index reflected in the mirror
  var loadedKeyframe = -1; // keyframe index whose document is loaded, or -1
  var loadedIdentity = null; // { streamSessionId, snapshotId } of that keyframe
  var pending = null; // the one in-flight snapshot load
  var seekToken = 0; // bumped by every seek; stale seeks stop at their next await
  var playing = false;
  var speed = 1;
  var framePending = false;
  var frameHandle = null;
  var frameKind = '';
  var lastFrameTs = null; // null = rebase on the next frame
  var overlayCache = null; // newest overlay payload for the loaded identity
  var resyncedKeyframes = new Set();
  var state = 'paused';
  var destroyed = false;
  var deliver = null; // the viewer's onMessage handler
  var listeners = {
    time: new Set(),
    ended: new Set(),
    marker: new Set(),
    state: new Set(),
    loaded: new Set()
  };

  // --- Private transport: the viewer's only link to "capture". The only
  // control the player honors is CONTROL.START (the viewer's resync
  // request), answered by a bounded re-seek. Subtree requests and every
  // remote-control frame are ignored: a recording cannot answer them. ---
  var privateTransport = {
    send: function (type) {
      if (type === CONTROL.START) requestResync();
    },
    onMessage: function (handler) {
      deliver = handler;
      return function () {
        if (deliver === handler) deliver = null;
      };
    }
  };

  var viewer = createViewer({
    container: container,
    transport: privateTransport,
    logger: logger,
    document: cfg.document,
    mediaMode: cfg.mediaMode,
    assetOriginPolicy: cfg.assetOriginPolicy,
    allowAssetOrigins: cfg.allowAssetOrigins
  });

  // createViewer appends its root as the container's last element child.
  var root = container.lastElementChild;
  var iframe = root && typeof root.querySelector === 'function'
    ? root.querySelector('iframe')
    : null;
  if (inert && iframe) {
    // A sandboxed srcdoc frame runs no script, but it can still follow a
    // link click (navigation needs no script) and accept keyboard focus,
    // so the playback mirror is inert by default: no pointer input, no
    // focus, no navigation. Only DOM attribute and style APIs are used
    // here; the sandbox attribute is never touched.
    iframe.setAttribute('inert', '');
    iframe.style.pointerEvents = 'none';
    iframe.setAttribute('tabindex', '-1');
  }

  viewer.on('loaded', onViewerLoaded);

  // --- Events ---

  function emit(name, payload) {
    Array.from(listeners[name]).forEach(function (handler) {
      try {
        handler(Object.assign({}, payload));
      } catch (err) {
        logger.error('[Player] event handler failed', name, err);
      }
    });
  }

  function emitTime() {
    emit('time', { currentTime: position, duration: duration });
  }

  function setState(next) {
    if (state === next) return;
    state = next;
    emit('state', { state: state, currentTime: position });
  }

  // --- Snapshot loading (at most one in flight) ---

  /**
   * Hand one keyframe to the viewer and return a promise that resolves on
   * its 'loaded' event (or on destroy). The pending record is created
   * BEFORE delivery, so a synchronous load can never be missed.
   */
  function feedSnapshot(index) {
    overlayCache = null;
    loadedKeyframe = -1;
    loadedIdentity = null;
    var payload = events[index].payload;
    var resolveLoad;
    var promise = new Promise(function (resolve) { resolveLoad = resolve; });
    pending = {
      index: index,
      streamSessionId: payload.streamSessionId || '',
      snapshotId: payload.snapshotId || 0,
      promise: promise,
      resolve: resolveLoad
    };
    if (deliver) deliver(STREAM.SNAPSHOT, payload);
    return promise;
  }

  function onViewerLoaded(evt) {
    if (destroyed) return;
    var identity = {
      streamSessionId: (evt && evt.streamSessionId) || '',
      snapshotId: (evt && evt.snapshotId) || 0
    };
    var settled = null;
    if (pending && pending.streamSessionId === identity.streamSessionId &&
        pending.snapshotId === identity.snapshotId) {
      settled = pending;
      pending = null;
      loadedKeyframe = settled.index;
      appliedIndex = settled.index;
      loadedIdentity = identity;
    }
    // Host listeners run synchronously, before the awaiting seek applies
    // later events (resolve only queues its continuation).
    emit('loaded', identity);
    if (overlayCache && deliver && isCurrentStream(overlayCache, identity)) {
      deliver(STREAM.OVERLAY, overlayCache);
    }
    if (settled) settled.resolve();
  }

  // --- Applying recorded events ---

  /**
   * Apply event index to the viewer as of playback time atMs. Host marks
   * fire 'marker' only during play; READY, recorded subtree responses (they
   * answer request ids this viewer never issued), and non-keyframe
   * snapshots are never sent to the viewer.
   */
  function dispatchAt(index, atMs, emitMarkers) {
    var event = events[index];
    appliedIndex = index;
    var type = event.type;
    if (type === HOST_MARK_TYPE) {
      if (emitMarkers && markerAt.has(index)) emit('marker', markerAt.get(index));
      return;
    }
    if (type === STREAM.READY || type === STREAM.SUBTREE_RESPONSE || type === STREAM.SNAPSHOT) {
      return;
    }
    if (!deliver) return;
    if (type === STREAM.MEDIA) {
      // Rebase the capture-side clock onto the playback clock, on a copy:
      // the viewer's reconciler then expects exactly the recorded media
      // position at the current playback time.
      deliver(type, Object.assign({}, event.payload, {
        sentAt: Date.now() - Math.max(0, atMs - rel(index))
      }));
      return;
    }
    if (type === STREAM.OVERLAY) {
      if (loadedIdentity && isCurrentStream(event.payload, loadedIdentity)) {
        overlayCache = event.payload;
      }
      deliver(type, event.payload);
      return;
    }
    deliver(type, event.payload);
    if (type === STREAM.MUTATIONS && overlayCache && deliver) {
      // An anchored highlight is placed when its overlay arrives; re-apply
      // it after every batch so it follows its element, and hides once that
      // element is removed.
      deliver(STREAM.OVERLAY, overlayCache);
    }
  }

  // --- Seeking ---

  /**
   * Internal seek. Waits for any in-flight load to settle, then feeds the
   * keyframe for target unless the forward fast path applies (same loaded
   * keyframe, target not behind the current position), then applies every
   * later event up to target. A newer seek makes this one stop at its next
   * await, so the last seek wins.
   * @param {number} target
   * @param {boolean} force  Always re-feed (the resync path).
   */
  async function seekTo(target, force) {
    var token = ++seekToken;
    while (pending) {
      await pending.promise;
      if (token !== seekToken || destroyed) return;
    }
    var keyframe = keyframeFor(target);
    if (force || keyframe !== loadedKeyframe || target < position) {
      await feedSnapshot(keyframe);
      if (token !== seekToken || destroyed) return;
    }
    for (var i = appliedIndex + 1; i < events.length && rel(i) <= target; i++) {
      if (isKeyframeEvent(events[i])) break;
      dispatchAt(i, target, false);
      if (token !== seekToken || destroyed) return;
    }
    position = target;
    emitTime();
    if (playing) lastFrameTs = null;
  }

  function seek(ms) {
    if (destroyed) return Promise.resolve();
    var target = isFiniteNumber(ms) ? ms : 0;
    target = Math.max(0, Math.min(duration, target));
    resyncedKeyframes.clear();
    if (state === 'ended') setState('paused');
    return seekTo(target, false);
  }

  /**
   * The viewer asked capture for a fresh snapshot (stale misses). Re-seek
   * the current time with a forced re-feed, at most once per keyframe
   * window until the next host seek. Scheduled on a microtask so the viewer
   * is never re-entered from inside its own dispatch.
   */
  function requestResync() {
    if (destroyed || loadedKeyframe < 0 || resyncedKeyframes.has(loadedKeyframe)) return;
    resyncedKeyframes.add(loadedKeyframe);
    Promise.resolve().then(function () {
      if (!destroyed) return seekTo(position, true);
      return undefined;
    });
  }

  // --- Frame clock ---

  function frameWindow() {
    var doc = container.ownerDocument || cfg.document;
    return doc && doc.defaultView ? doc.defaultView : null;
  }

  function requestFrame() {
    if (framePending || destroyed) return;
    framePending = true;
    var win = frameWindow();
    if (win && typeof win.requestAnimationFrame === 'function') {
      frameKind = 'raf';
      frameHandle = win.requestAnimationFrame(onFrame);
    } else {
      frameKind = 'timeout';
      frameHandle = setTimeout(function () { onFrame(Date.now()); }, FRAME_FALLBACK_MS);
    }
  }

  function cancelFrame() {
    if (!framePending) return;
    framePending = false;
    var handle = frameHandle;
    frameHandle = null;
    try {
      if (frameKind === 'raf') {
        var win = frameWindow();
        if (win && typeof win.cancelAnimationFrame === 'function') win.cancelAnimationFrame(handle);
      } else {
        clearTimeout(handle);
      }
    } catch (err) { /* a torn-down window has nothing left to cancel */ }
  }

  function onFrame(ts) {
    framePending = false;
    frameHandle = null;
    if (!playing || destroyed) return;
    if (pending) {
      // A snapshot is loading: the clock is frozen until it lands.
      requestFrame();
      return;
    }
    if (!isFiniteNumber(ts)) {
      requestFrame();
      return;
    }
    if (lastFrameTs === null) {
      lastFrameTs = ts; // rebase frame: no time passes
      requestFrame();
      return;
    }
    var token = seekToken;
    var target = Math.min(duration, position + Math.max(0, ts - lastFrameTs) * speed);
    lastFrameTs = ts;
    while (appliedIndex + 1 < events.length && rel(appliedIndex + 1) <= target) {
      var next = appliedIndex + 1;
      if (isKeyframeEvent(events[next])) {
        // A reached snapshot holds the clock at its time until it loads,
        // then the next frame rebases instead of jumping ahead.
        position = rel(next);
        feedSnapshot(next).then(function () {
          if (destroyed) return;
          if (token === seekToken) {
            lastFrameTs = null;
            emitTime();
          }
          if (playing) requestFrame();
        });
        return;
      }
      dispatchAt(next, target, true);
      // A marker handler may have sought or destroyed the player.
      if (destroyed || token !== seekToken) return;
    }
    if (skipIdleMs > 0) {
      var nextRel = appliedIndex + 1 < events.length ? rel(appliedIndex + 1) : duration;
      if (nextRel - target > skipIdleMs) target = nextRel - skipIdleMs;
    }
    position = target;
    emitTime();
    if (destroyed || token !== seekToken) return;
    if (position >= duration) {
      if (playing) finish();
    } else if (playing) {
      requestFrame();
    }
  }

  function finish() {
    playing = false;
    cancelFrame();
    setState('ended');
    emit('ended', { currentTime: position, duration: duration });
  }

  function play(opts) {
    var o = opts || {};
    if (o.speed !== undefined) {
      assertSpeed(o.speed);
      speed = o.speed;
    }
    if (destroyed || playing) return Promise.resolve();
    playing = true;
    lastFrameTs = null;
    setState('playing');
    var ready;
    if (position >= duration) {
      ready = seekTo(0, false);
    } else if (loadedKeyframe < 0 && !pending) {
      ready = seekTo(position, false);
    } else {
      ready = Promise.resolve();
    }
    return ready.then(function () {
      if (playing && !destroyed) requestFrame();
    });
  }

  function pause() {
    if (!playing) return;
    playing = false;
    cancelFrame();
    setState('paused');
  }

  function setSpeed(next) {
    assertSpeed(next);
    speed = next;
  }

  function markers() {
    return markerList.map(function (marker) { return Object.assign({}, marker); });
  }

  function on(eventName, handler) {
    if (!Object.prototype.hasOwnProperty.call(listeners, eventName) ||
        typeof handler !== 'function') {
      throw new Error('player-event-unsupported');
    }
    var set = listeners[eventName];
    set.add(handler);
    if (eventName === 'state') {
      try {
        handler({ state: state, currentTime: position });
      } catch (err) {
        logger.error('[Player] event handler failed', 'state', err);
      }
    }
    return function unsubscribePlayerEvent() {
      set.delete(handler);
    };
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    playing = false;
    cancelFrame();
    if (pending) {
      var waiting = pending;
      pending = null;
      waiting.resolve();
    }
    try {
      viewer.destroy();
    } catch (err) {
      logger.error('[Player] viewer destroy failed', err);
    }
    Object.keys(listeners).forEach(function (name) { listeners[name].clear(); });
  }

  return {
    seek: seek,
    play: play,
    pause: pause,
    setSpeed: setSpeed,
    get currentTime() { return position; },
    get duration() { return duration; },
    get playing() { return playing; },
    markers: markers,
    on: on,
    destroy: destroy
  };
}
