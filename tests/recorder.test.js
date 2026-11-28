// Recorder tests (quick task 261127-v9q): the timestamped capture transport
// and the portable 'phantomstream-recording/1' format in src/recorder/.
//
// Pins: stamping (t = now(), never decreasing, same payload reference),
// STREAM.READY dropped unless recordReady, identity tracking from snapshot
// payloads, overlay() with identity stamped last (capture E1 rule), JSON-safe
// host marks with kind stamped last, toRecording() bounds, keyframe-aligned
// chunk mode (a snapshot always opens a chunk; chunkMaxEvents, chunkMaxMs,
// and flush() cut), factory validation, validateRecording reasons in their
// documented order, createRecording defaults, a real capture recorded end to
// end, and bare-Node importability plus a comment-stripped purity scan.
//
// Every test imports the module with a dynamic import() so a missing module
// fails per test instead of at load. Helpers are duplicated locally
// (parallel-safe convention: this file imports nothing from another test
// file). The jsdom globals recipe for the capture test is copied verbatim
// from tests/renderer-loopback.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';
import { STREAM, DIFF_OP } from '../src/protocol/messages.js';

const RECORDER_URL = new URL('../src/recorder/index.js', import.meta.url);

function loadRecorder() {
  return import('../src/recorder/index.js');
}

/** Minimal snapshot payload: enough for the format and identity tests. */
function snap(sid, id, html) {
  return {
    html: html || '<main></main>',
    nodeIds: ['1'],
    streamSessionId: sid,
    snapshotId: id,
  };
}

/** One mutation batch stamped with the given identity. */
function muts(sid, id) {
  return {
    mutations: [{ op: DIFF_OP.ATTR, nid: '1', attr: 'class', val: 'x' }],
    streamSessionId: sid,
    snapshotId: id,
  };
}

/** A recorder over a settable fake clock. */
function clocked(createRecorder, extra) {
  const clock = { now: 1000 };
  const recorder = createRecorder(Object.assign({ now: () => clock.now }, extra || {}));
  return { clock, recorder };
}

/** A structurally valid recording to break one field at a time. */
function validRecording(RECORDING_FORMAT) {
  return {
    format: RECORDING_FORMAT,
    version: 1,
    startedAt: 1000,
    endedAt: 1200,
    meta: {},
    events: [
      { t: 1000, type: STREAM.SNAPSHOT, payload: snap('s1', 1) },
      { t: 1200, type: STREAM.MUTATIONS, payload: muts('s1', 1) },
    ],
  };
}

function stripComments(source) {
  // Remove /* ... */ block comments first, then // line comments, so the
  // scan below only sees executable source and string literals.
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

// --- jsdom globals recipe (verbatim from tests/renderer-loopback.test.js) ---

// Complete global set the capture core dereferences (audited from the
// reference source in 01-RESEARCH.md Pattern 2). The viewer needs no swap
// (it works off container.ownerDocument), but the capture side does.
const AUDITED_GLOBALS = [
  'window', 'document', 'Node', 'NodeFilter', 'MutationObserver',
  'requestAnimationFrame', 'cancelAnimationFrame', 'CustomEvent',
  'ShadowRoot', 'location', 'getComputedStyle', 'URL',
];

/**
 * Build a fresh JSDOM page, install its globals on globalThis (recording
 * prior state including presence), and return an env whose teardown
 * destroys the viewer and stops the capture FIRST (while the instance
 * globals are still installed -- stop() clears the self-re-arming watchdog
 * setTimeout chain), then restores every global exactly and closes the
 * window. Every test body wraps in try/finally(env.teardown).
 * @param {string} bodyHtml
 */
function setupEnv(bodyHtml) {
  const dom = new JSDOM(
    '<!DOCTYPE html><html><head><title>loopback fixture</title></head><body>'
      + bodyHtml + '</body></html>',
    {
      url: 'https://fixture.test/page',
      pretendToBeVisual: true, // rAF for the capture flush + iframe load delivery
      virtualConsole: new VirtualConsole(), // swallows "Not implemented" scrollTo noise
    }
  );
  const w = dom.window;

  const prior = new Map();
  for (const key of AUDITED_GLOBALS) {
    prior.set(key, {
      present: Object.prototype.hasOwnProperty.call(globalThis, key),
      value: globalThis[key],
    });
    globalThis[key] = key === 'window' ? w : w[key];
  }

  const env = {
    dom,
    window: w,
    document: w.document,
    capture: null,
    viewer: null,
    teardown() {
      // Viewer first (detaches its DOM + transport subscription), then the
      // capture (clears the watchdog chain) -- both while the globals are
      // still installed.
      try {
        if (env.viewer) env.viewer.destroy();
      } catch (e) { /* already destroyed */ }
      env.viewer = null;
      try {
        if (env.capture) env.capture.stop();
      } catch (e) { /* already stopped or torn down */ }
      env.capture = null;
      for (const key of AUDITED_GLOBALS) {
        const p = prior.get(key);
        if (p.present) {
          globalThis[key] = p.value;
        } else {
          delete globalThis[key];
        }
      }
      w.close();
    },
  };
  return env;
}

/**
 * Deterministic mutation-flush cadence (01-RESEARCH.md Pattern 3, verified):
 * MutationObserver microtask delivery -> rAF flush -> async send settle.
 * The 20ms tail also drains the loopback transport's queueMicrotask hops.
 * @param {Window} win
 */
async function settle(win) {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => win.requestAnimationFrame(resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

function silentLogger() {
  return { info() {}, warn() {}, error() {} };
}

// --- Stamping and identity ------------------------------------------------------

test('transport.send stamps t from now(), keeps the payload reference, never lets t decrease, and drops READY unless recordReady', async () => {
  const { createRecorder } = await loadRecorder();
  const { clock, recorder } = clocked(createRecorder);
  const first = snap('s1', 1);
  recorder.transport.send(STREAM.SNAPSHOT, first);
  clock.now = 5000;
  recorder.transport.send(STREAM.MUTATIONS, muts('s1', 1));
  clock.now = 4000; // wall clock steps back
  recorder.transport.send(STREAM.MUTATIONS, muts('s1', 1));
  recorder.transport.send(STREAM.READY, {});

  const rec = recorder.toRecording();
  assert.deepEqual(
    rec.events.map((e) => e.t),
    [1000, 5000, 5000],
    'a clock step back records the previous t again'
  );
  assert.deepEqual(
    rec.events.map((e) => e.type),
    [STREAM.SNAPSHOT, STREAM.MUTATIONS, STREAM.MUTATIONS],
    'STREAM.READY is dropped by default'
  );
  assert.deepEqual(Object.keys(rec.events[0]).sort(), ['payload', 't', 'type']);
  assert.equal(rec.events[0].payload, first, 'the recorded payload is the same reference');

  const ready = clocked(createRecorder, { recordReady: true });
  ready.recorder.transport.send(STREAM.READY, {});
  ready.recorder.transport.send(STREAM.SNAPSHOT, snap('s1', 1));
  assert.deepEqual(
    ready.recorder.toRecording().events.map((e) => e.type),
    [STREAM.READY, STREAM.SNAPSHOT],
    'recordReady: true records STREAM.READY'
  );
});

test('identity() is null before the first snapshot, then a fresh copy of the latest snapshot identity', async () => {
  const { createRecorder } = await loadRecorder();
  const { recorder } = clocked(createRecorder);
  assert.equal(recorder.identity(), null);
  recorder.transport.send(STREAM.MUTATIONS, muts('s0', 0));
  assert.equal(recorder.identity(), null, 'only snapshots set identity');

  recorder.transport.send(STREAM.SNAPSHOT, snap('s1', 1));
  assert.deepEqual(recorder.identity(), { streamSessionId: 's1', snapshotId: 1 });
  recorder.transport.send(STREAM.SNAPSHOT, snap('s2', 2));
  const a = recorder.identity();
  const b = recorder.identity();
  assert.deepEqual(a, { streamSessionId: 's2', snapshotId: 2 });
  assert.notEqual(a, b, 'each call returns a fresh copy');
  a.streamSessionId = 'tampered';
  assert.deepEqual(recorder.identity(), { streamSessionId: 's2', snapshotId: 2 });
});

// --- Overlays and marks -----------------------------------------------------------

test('overlay() is a no-op before the first snapshot, then records STREAM.OVERLAY with the current identity stamped last', async () => {
  const { createRecorder } = await loadRecorder();
  const { recorder } = clocked(createRecorder);
  assert.equal(recorder.overlay({ glow: { state: 'active', nid: '1' } }), false);

  recorder.transport.send(STREAM.SNAPSHOT, snap('s1', 7));
  const input = {
    glow: { state: 'active', nid: '1' },
    streamSessionId: 'evil',
    snapshotId: 999,
  };
  const before = JSON.stringify(input);
  assert.equal(recorder.overlay(input), true);
  assert.equal(JSON.stringify(input), before, 'the input object is not mutated');

  const events = recorder.toRecording().events;
  assert.equal(events.length, 2, 'the pre-snapshot overlay recorded nothing');
  assert.equal(events[1].type, STREAM.OVERLAY);
  assert.deepEqual(events[1].payload, {
    glow: { state: 'active', nid: '1' },
    progress: null,
    streamSessionId: 's1',
    snapshotId: 7,
  });
});

test('mark() records a JSON-safe host:mark with kind stamped last and refuses bad kinds or unserializable data', async () => {
  const { createRecorder, HOST_MARK_TYPE } = await loadRecorder();
  assert.equal(HOST_MARK_TYPE, 'host:mark');
  const { clock, recorder } = clocked(createRecorder);

  // Marks work before the first snapshot.
  const ok = recorder.mark('action', {
    label: 'Click',
    kind: 'spoof',
    skip: undefined,
    fn() {},
  });
  assert.equal(ok, true);
  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  assert.equal(recorder.mark(''), false, 'an empty kind is refused');
  assert.equal(recorder.mark('x', cyclic), false, 'a cyclic object is refused');
  assert.equal(recorder.mark('x', { n: BigInt(1) }), false, 'a BigInt is refused');
  clock.now = 1100;
  assert.equal(recorder.mark('x'), true);
  recorder.transport.send(STREAM.SNAPSHOT, snap('s1', 1));

  const events = recorder.toRecording().events;
  assert.equal(events.length, 3, 'refused marks record nothing');
  assert.deepEqual(events[0], {
    t: 1000,
    type: HOST_MARK_TYPE,
    payload: { label: 'Click', kind: 'action' },
  });
  assert.deepEqual(events[1], { t: 1100, type: HOST_MARK_TYPE, payload: { kind: 'x' } });
});

// --- Recording format -------------------------------------------------------------

test('toRecording() bounds come from the first event and the last flush, validate, and survive a JSON round trip', async () => {
  const { createRecorder, validateRecording, RECORDING_FORMAT } = await loadRecorder();
  assert.equal(RECORDING_FORMAT, 'phantomstream-recording/1');
  const { clock, recorder } = clocked(createRecorder);
  recorder.transport.send(STREAM.SNAPSHOT, snap('s1', 1));
  clock.now = 1200;
  recorder.transport.send(STREAM.MUTATIONS, muts('s1', 1));
  clock.now = 1500;
  recorder.flush();
  clock.now = 9999;

  const rec = recorder.toRecording({ title: 't' });
  assert.deepEqual(rec, {
    format: RECORDING_FORMAT,
    version: 1,
    startedAt: 1000,
    endedAt: 1500,
    meta: { title: 't' },
    events: [
      { t: 1000, type: STREAM.SNAPSHOT, payload: snap('s1', 1) },
      { t: 1200, type: STREAM.MUTATIONS, payload: muts('s1', 1) },
    ],
  });
  assert.deepEqual(validateRecording(rec), { ok: true });
  const roundTrip = JSON.parse(JSON.stringify(rec));
  assert.deepEqual(roundTrip, rec);
  assert.deepEqual(validateRecording(roundTrip), { ok: true });

  const unflushed = clocked(createRecorder);
  unflushed.recorder.transport.send(STREAM.SNAPSHOT, snap('s1', 1));
  unflushed.clock.now = 3333;
  assert.equal(
    unflushed.recorder.toRecording().endedAt,
    3333,
    'without a flush, endedAt is the clock at the call'
  );
});

// --- Chunk mode -------------------------------------------------------------------

test('chunk mode opens a new keyframe chunk at every snapshot', async () => {
  const { createRecorder } = await loadRecorder();
  const chunks = [];
  const { clock, recorder } = clocked(createRecorder, { onChunk: (c) => chunks.push(c) });
  const send = (t, type, payload) => {
    clock.now = t;
    recorder.transport.send(type, payload);
  };
  send(1000, STREAM.SNAPSHOT, snap('s1', 1));
  send(1100, STREAM.MUTATIONS, muts('s1', 1));
  send(1200, STREAM.MUTATIONS, muts('s1', 1));
  send(1300, STREAM.SNAPSHOT, snap('s2', 2));
  assert.equal(chunks.length, 1, 'the second snapshot closed the first chunk');
  send(1400, STREAM.MUTATIONS, muts('s2', 2));
  recorder.flush();

  assert.equal(chunks.length, 2);
  assert.deepEqual(
    chunks.map((c) => ({ seq: c.seq, t0: c.t0, t1: c.t1, keyframe: c.keyframe, n: c.events.length })),
    [
      { seq: 0, t0: 1000, t1: 1200, keyframe: true, n: 3 },
      { seq: 1, t0: 1300, t1: 1400, keyframe: true, n: 2 },
    ]
  );
  for (const c of chunks) {
    assert.deepEqual(Object.keys(c).sort(), ['events', 'keyframe', 'seq', 't0', 't1']);
    const snapshotIndexes = c.events
      .map((e, i) => (e.type === STREAM.SNAPSHOT ? i : -1))
      .filter((i) => i >= 0);
    assert.deepEqual(snapshotIndexes, [0], 'one snapshot per chunk, only at index 0');
  }
});

test('chunk mode cuts at chunkMaxEvents, at chunkMaxMs, and on flush()', async () => {
  const { createRecorder } = await loadRecorder();

  const byCount = [];
  const a = clocked(createRecorder, { onChunk: (c) => byCount.push(c), chunkMaxEvents: 3 });
  a.recorder.transport.send(STREAM.SNAPSHOT, snap('s1', 1));
  a.recorder.transport.send(STREAM.MUTATIONS, muts('s1', 1));
  a.recorder.transport.send(STREAM.MUTATIONS, muts('s1', 1));
  assert.equal(byCount.length, 1, 'the third event emits the chunk immediately');
  assert.equal(byCount[0].events.length, 3);
  a.recorder.transport.send(STREAM.MUTATIONS, muts('s1', 1));
  a.recorder.flush();
  assert.equal(byCount.length, 2);
  assert.equal(byCount[1].seq, 1);
  assert.equal(byCount[1].keyframe, false, 'a chunk opened by a mutation is not a keyframe');

  const byTime = [];
  const b = clocked(createRecorder, { onChunk: (c) => byTime.push(c), chunkMaxMs: 1000 });
  b.recorder.transport.send(STREAM.SNAPSHOT, snap('s1', 1));
  b.clock.now = 1500;
  b.recorder.transport.send(STREAM.MUTATIONS, muts('s1', 1));
  assert.equal(byTime.length, 0, 'a 500 ms span stays open');
  b.clock.now = 2001;
  b.recorder.transport.send(STREAM.MUTATIONS, muts('s1', 1));
  assert.equal(byTime.length, 1, 'an event that would span more than chunkMaxMs cuts first');
  assert.deepEqual([byTime[0].t0, byTime[0].t1], [1000, 1500]);
  assert.equal(byTime[0].events.length, 2);

  const flushed = [];
  const c = clocked(createRecorder, { onChunk: (chunk) => flushed.push(chunk) });
  c.recorder.flush();
  assert.equal(flushed.length, 0, 'flush() with an empty chunk emits nothing');
  c.recorder.transport.send(STREAM.SNAPSHOT, snap('s1', 1));
  c.recorder.transport.send(STREAM.MUTATIONS, muts('s1', 1));
  c.recorder.transport.flush();
  assert.equal(flushed.length, 1, 'transport.flush() emits the partial chunk like flush()');
  assert.equal(flushed[0].events.length, 2);
  assert.equal(c.recorder.transport.flush, c.recorder.flush, 'transport.flush is recorder.flush');
});

test('chunk mode retains nothing, and the concatenated chunk events rebuild a valid recording', async () => {
  const { createRecorder, createRecording, validateRecording } = await loadRecorder();
  const chunks = [];
  const { clock, recorder } = clocked(createRecorder, {
    onChunk: (c) => chunks.push(c),
    chunkMaxEvents: 2,
  });
  recorder.transport.send(STREAM.SNAPSHOT, snap('s1', 1));
  clock.now = 1100;
  recorder.mark('action', { label: 'Click' });
  clock.now = 1200;
  recorder.transport.send(STREAM.MUTATIONS, muts('s1', 1));
  recorder.flush();

  assert.equal(recorder.toRecording(), null, 'chunk mode never returns a retained recording');
  assert.ok(chunks.length >= 2);
  const rebuilt = createRecording({ events: chunks.flatMap((c) => c.events), meta: {} });
  assert.equal(rebuilt.events.length, 3);
  assert.deepEqual(validateRecording(rebuilt), { ok: true });
});

// --- Factory validation -----------------------------------------------------------

test('createRecorder returns exactly six members and rejects invalid options at factory time', async () => {
  const { createRecorder } = await loadRecorder();
  assert.deepEqual(
    Object.keys(createRecorder()).sort(),
    ['flush', 'identity', 'mark', 'overlay', 'toRecording', 'transport']
  );
  assert.deepEqual(Object.keys(createRecorder().transport).sort(), ['flush', 'send']);
  assert.throws(() => createRecorder({ onChunk: 'x' }), /recorder-onchunk-invalid/);
  assert.throws(() => createRecorder({ chunkMaxEvents: 0 }), /recorder-chunk-max-events-invalid/);
  assert.throws(() => createRecorder({ chunkMaxEvents: 1.5 }), /recorder-chunk-max-events-invalid/);
  assert.throws(() => createRecorder({ chunkMaxMs: 0 }), /recorder-chunk-max-ms-invalid/);
  assert.throws(() => createRecorder({ chunkMaxMs: -1 }), /recorder-chunk-max-ms-invalid/);
  assert.throws(() => createRecorder({ chunkMaxMs: NaN }), /recorder-chunk-max-ms-invalid/);
  assert.throws(() => createRecorder({ now: 5 }), /recorder-now-invalid/);
});

// --- validateRecording --------------------------------------------------------------

test('validateRecording never throws and reports one kebab-case reason per fault', async () => {
  const { validateRecording, RECORDING_FORMAT, HOST_MARK_TYPE } = await loadRecorder();
  const reason = (rec) => {
    const result = validateRecording(rec);
    return result.ok ? 'ok' : result.error;
  };
  const broken = (mutate) => {
    const rec = validRecording(RECORDING_FORMAT);
    mutate(rec);
    return rec;
  };

  assert.deepEqual(validateRecording(validRecording(RECORDING_FORMAT)), { ok: true });
  assert.equal(reason(null), 'recording-not-object');
  assert.equal(reason(42), 'recording-not-object');
  const hostile = {};
  Object.defineProperty(hostile, 'format', { get() { throw new Error('getter'); } });
  assert.equal(reason(hostile), 'recording-not-object', 'a throwing getter is contained');

  assert.equal(reason(broken((r) => { r.format = 'other/1'; })), 'recording-format-unsupported');
  assert.equal(reason(broken((r) => { r.version = 2; })), 'recording-version-unsupported');
  assert.equal(reason(broken((r) => { r.startedAt = 2000; })), 'recording-bounds-invalid');
  assert.equal(reason(broken((r) => { r.endedAt = Infinity; })), 'recording-bounds-invalid');
  assert.equal(reason(broken((r) => { r.startedAt = NaN; })), 'recording-bounds-invalid');
  assert.equal(reason(broken((r) => { r.meta = 'x'; })), 'recording-meta-invalid');
  assert.equal(reason(broken((r) => { r.events = []; })), 'recording-events-missing');
  assert.equal(reason(broken((r) => { r.events = 'x'; })), 'recording-events-missing');
  assert.equal(reason(broken((r) => { r.events[1].t = NaN; })), 'recording-event-invalid');
  assert.equal(reason(broken((r) => { r.events[1].type = ''; })), 'recording-event-invalid');
  assert.equal(reason(broken((r) => { r.events[1].payload = null; })), 'recording-event-invalid');
  assert.equal(
    reason(broken((r) => { r.events.push({ t: 1200, type: HOST_MARK_TYPE, payload: { label: 'x' } }); })),
    'recording-event-invalid',
    'a host mark needs a kind'
  );
  assert.equal(reason(broken((r) => { r.events[1].t = 999; })), 'recording-time-decreasing');
  assert.equal(
    reason(broken((r) => { r.events = [r.events[1]]; })),
    'recording-no-snapshot',
    'only mutations'
  );
  assert.equal(
    reason(broken((r) => { r.events[0].payload = { html: 5 }; })),
    'recording-no-snapshot',
    'a snapshot whose html is not a string does not count'
  );
});

test('createRecording copies events, defaults the bounds and meta, and keeps explicit bounds', async () => {
  const { createRecording, RECORDING_FORMAT } = await loadRecorder();
  const e = (t) => ({ t, type: STREAM.MUTATIONS, payload: muts('s1', 1) });
  const events = [e(10), e(20)];
  const rec = createRecording({ events });
  assert.equal(rec.format, RECORDING_FORMAT);
  assert.equal(rec.version, 1);
  assert.equal(rec.startedAt, 10);
  assert.equal(rec.endedAt, 20);
  assert.deepEqual(rec.meta, {});
  assert.notEqual(rec.events, events, 'events is a new array');
  assert.equal(rec.events[0], events[0], 'holding the same elements');
  assert.equal(rec.events[1], events[1]);

  const empty = createRecording({ events: [] });
  assert.equal(empty.startedAt, 0);
  assert.equal(empty.endedAt, 0);
  assert.deepEqual(createRecording({ events, meta: 'x' }).meta, {}, 'a non-object meta becomes {}');
  const meta = { title: 'm' };
  const withMeta = createRecording({ events, meta });
  assert.deepEqual(withMeta.meta, meta);
  assert.notEqual(withMeta.meta, meta, 'meta is a shallow copy');
  const explicit = createRecording({ events, startedAt: 5, endedAt: 50 });
  assert.equal(explicit.startedAt, 5);
  assert.equal(explicit.endedAt, 50);
  assert.deepEqual(createRecording().events, [], 'no options gives an empty recording');
});

// --- Real capture -------------------------------------------------------------------

test('a real capture wired to recorder.transport produces a valid recording whose endedAt comes from stop()', async () => {
  const { createRecorder, validateRecording } = await loadRecorder();
  const { createCapture } = await import('../src/capture/index.js');
  const env = setupEnv('<main id="root"><p>a</p></main>');
  try {
    const { clock, recorder } = clocked(createRecorder);
    env.capture = createCapture({ transport: recorder.transport, logger: silentLogger() });
    env.capture.start();
    await settle(env.window);
    const div = env.document.createElement('div');
    div.textContent = 'added';
    env.document.getElementById('root').appendChild(div);
    await settle(env.window);
    clock.now = 4242;
    env.capture.stop();

    const rec = recorder.toRecording();
    assert.deepEqual(validateRecording(rec), { ok: true });
    assert.equal(rec.events[0].type, STREAM.SNAPSHOT);
    assert.equal(rec.events.some((e) => e.type === STREAM.READY), false, 'no READY');
    const snapshot = rec.events[0].payload;
    const overlay = rec.events.find((e) => e.type === STREAM.OVERLAY);
    assert.ok(overlay, 'capture.start() recorded an overlay');
    assert.equal(overlay.payload.streamSessionId, snapshot.streamSessionId);
    assert.equal(overlay.payload.snapshotId, snapshot.snapshotId);
    assert.ok(rec.events.some((e) => e.type === STREAM.MUTATIONS), 'the append recorded a mutation batch');
    assert.equal(rec.endedAt, 4242, 'stop() set endedAt through transport.flush');
    assert.equal(rec.startedAt, 1000);
  } finally {
    env.teardown();
  }
});

// --- Purity -----------------------------------------------------------------------

test('the recorder imports in bare Node with no DOM globals and carries no forbidden tokens', async () => {
  assert.equal(typeof globalThis.window, 'undefined', 'no DOM globals installed');
  assert.equal(typeof globalThis.document, 'undefined', 'no DOM globals installed');
  // A query string forces a fresh module evaluation, so this import proves
  // the module has no DOM access at import time even if another test
  // already loaded it.
  const fresh = await import(RECORDER_URL.href + '?bare-node');
  assert.equal(typeof fresh.createRecorder, 'function');
  assert.equal(typeof fresh.createRecording, 'function');
  assert.equal(typeof fresh.validateRecording, 'function');

  const stripped = stripComments(readFileSync(RECORDER_URL, 'utf8'));
  for (const pattern of [/innerHTML/, /allow-scripts/, /chrome\./, /\bFSB\b/, /\bWebSocket\b/]) {
    assert.equal(pattern.test(stripped), false, `src/recorder/index.js matches ${pattern}`);
  }
});
