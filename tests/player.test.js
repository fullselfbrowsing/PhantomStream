// Player tests (quick task 261127-v9q): seekable, speed-controlled, inert
// playback of a recording through createViewer (src/player/).
//
// Pins: factory validation, the locked 10-key handle, duration and markers
// from a recording or a bare events array, the inert mirror default, the
// keyframe choice (nearest snapshot at or before the target, else the first),
// the forward fast path versus a backward rebuild, last-seek-wins, overlay
// re-dispatch after mutation batches, the once-per-keyframe-window resync
// bound, the STREAM.MEDIA sentAt rebase, the frame clock (speed, idle skip,
// the hold while a reached snapshot loads), marker/ended/state events,
// destroy, and bare-Node importability plus a comment-stripped purity scan.
//
// jsdom never parses srcdoc, so a MutationObserver on the iframe's srcdoc
// attribute runs the CLOSE-ONLY glue (cd.open/write/close) after every
// snapshot the player feeds. close() alone makes jsdom fire exactly one
// asynchronous load; no load is ever dispatched by hand, because a second
// load would re-run the viewer's positional identity re-pairing against a
// mirror the player may already have mutated. Frames are faked: the player
// reads only rAF timestamps, so step(ts) drives its clock exactly.
//
// Every test imports the player with a dynamic import() so a missing module
// fails per test. Helpers are duplicated locally (parallel-safe convention:
// this file imports nothing from another test file).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';
import { STREAM, DIFF_OP, BODY_NID } from '../src/protocol/messages.js';
import { createRecording, HOST_MARK_TYPE } from '../src/recorder/index.js';

const PLAYER_URL = new URL('../src/player/index.js', import.meta.url);

function loadPlayer() {
  return import('../src/player/index.js');
}

// --- Environment ------------------------------------------------------------------

/**
 * Fresh JSDOM page with an 800x600 stage. teardown destroys the player
 * first (so its frame loop and the viewer detach while the window is
 * alive), disconnects the glue observer, then closes the window.
 */
function setupPlayerEnv() {
  const dom = new JSDOM(
    '<!DOCTYPE html><html><head><title>player fixture</title></head><body>'
      + '<div id="stage" style="width:800px;height:600px"></div></body></html>',
    {
      url: 'https://fixture.test/player',
      pretendToBeVisual: true,
      virtualConsole: new VirtualConsole(), // swallows "Not implemented" noise
    }
  );
  const w = dom.window;
  const env = {
    dom,
    window: w,
    document: w.document,
    container: w.document.getElementById('stage'),
    player: null,
    observer: null,
    teardown() {
      try {
        if (env.player) env.player.destroy();
      } catch (e) { /* already destroyed */ }
      env.player = null;
      if (env.observer) env.observer.disconnect();
      w.close();
    },
  };
  return env;
}

/** setTimeout-only settle (never rAF: frames are faked in some tests). */
function settle(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Replace the window's rAF with a manual queue. Install BEFORE createPlayer.
 * step(ts) runs every queued callback with ts, then settles so a snapshot
 * fed during the frame can glue and load.
 */
function fakeFrames(win) {
  const queue = [];
  let nextId = 1;
  win.requestAnimationFrame = (cb) => {
    const id = nextId++;
    queue.push({ id, cb });
    return id;
  };
  win.cancelAnimationFrame = (id) => {
    const i = queue.findIndex((f) => f.id === id);
    if (i >= 0) queue.splice(i, 1);
  };
  return {
    get size() { return queue.length; },
    async step(ts) {
      const batch = queue.splice(0, queue.length);
      for (const f of batch) f.cb(ts);
      await settle();
    },
  };
}

/**
 * Resolve on the iframe's next load event or after 250 ms, whichever comes
 * first. jsdom fires the initial about:blank load once, asynchronously,
 * after creation; awaiting it means it can never pass for a snapshot load.
 */
function firstLoad(iframe) {
  return new Promise((resolve) => {
    let timer = null;
    function finish() {
      iframe.removeEventListener('load', finish);
      clearTimeout(timer);
      resolve();
    }
    timer = setTimeout(finish, 250);
    iframe.addEventListener('load', finish);
  });
}

/** Close-only srcdoc glue: close() fires the one asynchronous load. */
function glueSrcdoc(iframe) {
  const cd = iframe.contentDocument;
  cd.open();
  cd.write(iframe.getAttribute('srcdoc'));
  cd.close();
}

function silentLogger() {
  return { info() {}, warn() {}, error() {} };
}

function recordingLogger() {
  const errors = [];
  const warns = [];
  return {
    errors,
    warns,
    info() {},
    warn(...args) { warns.push(args); },
    error(...args) { errors.push(args); },
  };
}

/**
 * Create a player in the env's stage, wait for the bare about:blank load,
 * then (unless glue is false) glue the srcdoc after every snapshot write.
 */
async function mountPlayer(env, createPlayer, opts, { glue = true } = {}) {
  const player = createPlayer(Object.assign({ container: env.container, logger: silentLogger() }, opts));
  env.player = player;
  const iframe = env.container.querySelector('[data-phantomstream-ui="viewer"] iframe');
  await firstLoad(iframe);
  let glues = 0;
  if (glue) {
    env.observer = new env.window.MutationObserver(() => {
      glues += 1;
      glueSrcdoc(iframe);
    });
    env.observer.observe(iframe, { attributes: true, attributeFilter: ['srcdoc'] });
  }
  return { player, iframe, glueCount: () => glues };
}

function mirrorText(iframe) {
  const cd = iframe.contentDocument;
  return cd && cd.body ? cd.body.textContent : '';
}

function mirrorQuery(iframe, selector) {
  const cd = iframe.contentDocument;
  return cd ? cd.querySelector(selector) : null;
}

// --- Event builders (absolute t; relative time = t - 1000 in most tests) ----------

function snapPayload(sid, id, html, nodeIds) {
  return {
    html,
    nodeIds,
    stylesheets: [],
    inlineStyles: [],
    htmlAttrs: {},
    bodyAttrs: {},
    htmlStyle: '',
    bodyStyle: '',
    scrollX: 0,
    scrollY: 0,
    viewportWidth: 800,
    viewportHeight: 600,
    streamSessionId: sid,
    snapshotId: id,
    bodyNid: BODY_NID,
  };
}

function snap(t, sid, id, html, nodeIds) {
  return { t, type: STREAM.SNAPSHOT, payload: snapPayload(sid, id, html, nodeIds) };
}

function muts(t, sid, id, ops) {
  return {
    t,
    type: STREAM.MUTATIONS,
    payload: { mutations: ops, streamSessionId: sid, snapshotId: id },
  };
}

function overlayEv(t, sid, id, glow) {
  return {
    t,
    type: STREAM.OVERLAY,
    payload: { glow, progress: null, streamSessionId: sid, snapshotId: id },
  };
}

function mediaEv(t, payload) {
  return { t, type: STREAM.MEDIA, payload };
}

function markEv(t, kind, data) {
  return { t, type: HOST_MARK_TYPE, payload: Object.assign({}, data, { kind }) };
}

function recordingOf(events, endedAt) {
  return createRecording({ events, endedAt });
}

/**
 * Build a recording stub over a jsdom media element: records play/pause calls,
 * currentTime / playbackRate / muted / volume assignments, and lets each test
 * control play()'s return (undefined for the jsdom guard, a rejected promise
 * for the NotAllowedError path). Property reads (paused/readyState/seeking/
 * seekable/duration/currentTime) are defined via Object.defineProperty.
 */
function stubMediaElement(env, el, opts) {
  const o = opts || {};
  const rec = {
    plays: 0,
    pauses: 0,
    currentTimeSets: [],
    playbackRateSets: [],
    mutedSets: [],
    volumeSets: [],
    el,
  };
  let _currentTime = (o.currentTime != null) ? o.currentTime : 0;
  let _playbackRate = (o.playbackRate != null) ? o.playbackRate : 1;
  let _muted = (o.muted != null) ? o.muted : false;
  let _volume = (o.volume != null) ? o.volume : 1;
  const _paused = (o.paused != null) ? o.paused : true;
  const _seeking = (o.seeking != null) ? o.seeking : false;
  const _readyState = (o.readyState != null) ? o.readyState : 4;
  const _seekable = (o.seekable != null) ? o.seekable : { length: 1, end() { return 100; } };
  const _duration = (o.duration != null) ? o.duration : 120;

  Object.defineProperty(el, 'paused', { configurable: true, get() { return _paused; } });
  Object.defineProperty(el, 'seeking', { configurable: true, get() { return _seeking; } });
  Object.defineProperty(el, 'readyState', { configurable: true, get() { return _readyState; } });
  Object.defineProperty(el, 'seekable', { configurable: true, get() { return _seekable; } });
  Object.defineProperty(el, 'duration', { configurable: true, get() { return _duration; } });
  Object.defineProperty(el, 'currentTime', {
    configurable: true,
    get() { return _currentTime; },
    set(v) { _currentTime = v; rec.currentTimeSets.push(v); },
  });
  Object.defineProperty(el, 'playbackRate', {
    configurable: true,
    get() { return _playbackRate; },
    set(v) { _playbackRate = v; rec.playbackRateSets.push(v); },
  });
  Object.defineProperty(el, 'muted', {
    configurable: true,
    get() { return _muted; },
    set(v) { _muted = v; rec.mutedSets.push(v); },
  });
  Object.defineProperty(el, 'volume', {
    configurable: true,
    get() { return _volume; },
    set(v) { _volume = v; rec.volumeSets.push(v); },
  });
  el.play = function () {
    rec.plays++;
    if (o.playReturns === 'undefined') return undefined;
    if (o.playReturns === 'reject-notallowed') {
      return Promise.reject(new env.window.DOMException('blocked', 'NotAllowedError'));
    }
    return Promise.resolve();
  };
  el.pause = function () { rec.pauses++; };
  return rec;
}

function stripComments(source) {
  // Remove /* ... */ block comments first, then // line comments, so the
  // scan below only sees executable source and string literals.
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

function staleWarns(logger) {
  return logger.warns.filter((args) => String(args[0]).startsWith('[Renderer] stale mutation'));
}

// --- Factory --------------------------------------------------------------------------

test('createPlayer validates the container, the recording, skipIdleMs, and passes viewer errors through', async () => {
  const { createPlayer } = await loadPlayer();
  const env = setupPlayerEnv();
  try {
    const good = [snap(1000, 's1', 1, '<main>a</main>', ['1'])];
    assert.throws(() => createPlayer({ recording: good }), /player-container-required/);
    assert.throws(
      () => createPlayer({ container: {}, recording: good }),
      /player-container-required/
    );
    assert.throws(
      () => createPlayer({ container: env.container, recording: [markEv(1000, 'a', {})] }),
      /player-recording-invalid:recording-no-snapshot/
    );
    // t dips in the middle; first <= last keeps the derived bounds valid,
    // so the order fault is the one reported.
    assert.throws(
      () => createPlayer({
        container: env.container,
        recording: [
          snap(1000, 's1', 1, '<main>a</main>', ['1']),
          markEv(1200, 'a', {}),
          markEv(1100, 'b', {}),
          markEv(1300, 'c', {}),
        ],
      }),
      /player-recording-invalid:recording-time-decreasing/
    );
    assert.throws(
      () => createPlayer({ container: env.container, recording: good, skipIdleMs: -5 }),
      /player-skip-idle-invalid/
    );
    assert.throws(
      () => createPlayer({ container: env.container, recording: good, mediaMode: 'bogus' }),
      /viewer-mediamode-invalid/
    );
    assert.equal(env.container.children.length, 0, 'failed factories attach nothing');
  } finally {
    env.teardown();
  }
});

test('the player handle has exactly ten members', async () => {
  const { createPlayer, PLAYER_MIN_SPEED, PLAYER_MAX_SPEED } = await loadPlayer();
  assert.equal(PLAYER_MIN_SPEED, 0.25);
  assert.equal(PLAYER_MAX_SPEED, 16);
  const env = setupPlayerEnv();
  try {
    const { player } = await mountPlayer(env, createPlayer, {
      recording: [snap(1000, 's1', 1, '<main>a</main>', ['1'])],
    });
    assert.deepEqual(
      Object.keys(player).sort(),
      ['currentTime', 'destroy', 'duration', 'markers', 'on', 'pause', 'play', 'playing', 'seek', 'setSpeed']
    );
    assert.equal(player.currentTime, 0);
    assert.equal(player.playing, false);
  } finally {
    env.teardown();
  }
});

test('duration and markers come from a bare events array or a recording, and markers() returns copies', async () => {
  const { createPlayer } = await loadPlayer();
  const env = setupPlayerEnv();
  try {
    const events = [snap(1000, 's1', 1, '<main>a</main>', ['1']), markEv(1300, 'truth', { label: 'x' })];
    const { player } = await mountPlayer(env, createPlayer, { recording: events });
    assert.equal(player.duration, 300);
    assert.deepEqual(player.markers(), [{ label: 'x', kind: 'truth', t: 300 }]);
    const first = player.markers();
    first[0].label = 'changed';
    assert.deepEqual(player.markers(), [{ label: 'x', kind: 'truth', t: 300 }], 'mutating a marker copy changes nothing');
    player.destroy();

    const other = createPlayer({
      container: env.container,
      logger: silentLogger(),
      recording: recordingOf([snap(1000, 's1', 1, '<main>a</main>', ['1'])], 1500),
    });
    env.player = other;
    assert.equal(other.duration, 500, 'endedAt extends the duration');
  } finally {
    env.teardown();
  }
});

test('the mirror is inert by default and the sandbox stays exactly allow-same-origin', async () => {
  const { createPlayer } = await loadPlayer();
  const env = setupPlayerEnv();
  try {
    const recording = [snap(1000, 's1', 1, '<main>a</main>', ['1'])];
    const { player, iframe } = await mountPlayer(env, createPlayer, { recording }, { glue: false });
    assert.equal(iframe.hasAttribute('inert'), true);
    assert.equal(iframe.style.pointerEvents, 'none');
    assert.equal(iframe.getAttribute('tabindex'), '-1');
    assert.equal(iframe.getAttribute('sandbox'), 'allow-same-origin');
    player.destroy();

    const live = createPlayer({ container: env.container, logger: silentLogger(), recording, inert: false });
    env.player = live;
    const liveFrame = env.container.querySelector('[data-phantomstream-ui="viewer"] iframe');
    assert.equal(liveFrame.hasAttribute('inert'), false);
    assert.equal(liveFrame.style.pointerEvents, '');
    assert.equal(liveFrame.hasAttribute('tabindex'), false);
    assert.equal(liveFrame.getAttribute('sandbox'), 'allow-same-origin');
  } finally {
    env.teardown();
  }
});

// --- Seek ---------------------------------------------------------------------------------

test('seek uses the nearest snapshot at or before the target, else the first snapshot', async () => {
  const { createPlayer } = await loadPlayer();
  const env = setupPlayerEnv();
  try {
    const recording = recordingOf([
      markEv(1000, 'start', {}),
      snap(1050, 's1', 1, '<main>alpha</main>', ['1']),
      snap(2000, 's2', 2, '<main>beta</main>', ['1']),
    ], 3000);
    const { player, iframe } = await mountPlayer(env, createPlayer, { recording });
    for (const [target, text] of [[10, 'alpha'], [949, 'alpha'], [1000, 'beta'], [1500, 'beta']]) {
      await player.seek(target);
      assert.ok(mirrorText(iframe).includes(text), `seek(${target}) shows ${text}`);
      assert.equal(player.currentTime, target);
    }
  } finally {
    env.teardown();
  }
});

test('a forward seek inside the loaded keyframe window applies only new events; a backward seek rebuilds', async () => {
  const { createPlayer } = await loadPlayer();
  const env = setupPlayerEnv();
  try {
    const logger = recordingLogger();
    const recording = recordingOf([
      snap(1000, 's1', 1, '<main><p id="a">a</p><ul id="list"></ul></main>', ['1', '2', '3']),
      muts(1100, 's1', 1, [{ op: DIFF_OP.ADD, parentNid: '3', html: '<li id="one">one</li>', nodeIds: ['10'] }]),
      muts(1200, 's1', 1, [{ op: DIFF_OP.ADD, parentNid: '3', html: '<li id="two">two</li>', nodeIds: ['11'] }]),
      muts(1300, 's1', 1, [{ op: DIFF_OP.REMOVE, nid: '10' }]),
    ], 1400);
    const { player, iframe, glueCount } = await mountPlayer(env, createPlayer, { recording, logger });

    await player.seek(250);
    assert.ok(mirrorQuery(iframe, '#one'), '#one present at 250');
    assert.ok(mirrorQuery(iframe, '#two'), '#two present at 250');
    const gluesAfterFirst = glueCount();

    await player.seek(350);
    assert.equal(mirrorQuery(iframe, '#one'), null, '#one removed at 350');
    assert.ok(mirrorQuery(iframe, '#two'), '#two still present at 350');
    assert.equal(glueCount(), gluesAfterFirst, 'forward fast path: no re-feed');

    await player.seek(150);
    assert.ok(mirrorQuery(iframe, '#one'), '#one present again at 150');
    assert.equal(mirrorQuery(iframe, '#two'), null, '#two absent at 150');
    assert.equal(glueCount(), gluesAfterFirst + 1, 'the backward seek rebuilt from the keyframe');
    assert.equal(player.currentTime, 150);
    assert.deepEqual(logger.errors, []);
    assert.deepEqual(staleWarns(logger), [], 'no stale mutation warnings');
  } finally {
    env.teardown();
  }
});

test('when seeks overlap, the last one wins', async () => {
  const { createPlayer } = await loadPlayer();
  const env = setupPlayerEnv();
  try {
    const recording = recordingOf([
      snap(1000, 's1', 1, '<main>first page</main>', ['1']),
      snap(2000, 's2', 2, '<main>second page</main>', ['1']),
    ], 3000);
    const { player, iframe } = await mountPlayer(env, createPlayer, { recording });
    const a = player.seek(1500);
    const b = player.seek(200);
    await Promise.all([a, b]);
    assert.ok(mirrorText(iframe).includes('first page'), 'the mirror shows the last seek target');
    assert.equal(player.currentTime, 200);
  } finally {
    env.teardown();
  }
});

test('the latest overlay is re-dispatched after each mutation batch and hides when its anchor is removed', async () => {
  const { createPlayer } = await loadPlayer();
  const env = setupPlayerEnv();
  try {
    const recording = recordingOf([
      snap(1000, 's1', 1, '<main><button id="go">Go</button><p id="msg">hi</p></main>', ['1', '2', '3']),
      overlayEv(1100, 's1', 1, { state: 'active', nid: '2' }),
      muts(1200, 's1', 1, [{ op: DIFF_OP.ATTR, nid: '3', attr: 'class', val: 'seen' }]),
      muts(1300, 's1', 1, [{ op: DIFF_OP.REMOVE, nid: '2' }]),
    ], 1400);
    const { player } = await mountPlayer(env, createPlayer, { recording });
    const glow = () => env.container.querySelector('.ps-overlay-glow');

    await player.seek(250);
    assert.equal(glow().style.display, 'block', 'the highlight shows on its live anchor');
    await player.seek(350);
    assert.equal(glow().style.display, 'none', 'the re-dispatch after the removal batch hides it');
  } finally {
    env.teardown();
  }
});

test('a viewer resync re-seeks at most once per keyframe window, and a host seek clears that record', async () => {
  const { createPlayer } = await loadPlayer();
  const env = setupPlayerEnv();
  try {
    const recording = recordingOf([
      snap(1000, 's1', 1, '<main>a</main>', ['1']),
      muts(1100, 's1', 1, [
        { op: DIFF_OP.ATTR, nid: '91', attr: 'class', val: 'x' },
        { op: DIFF_OP.ATTR, nid: '92', attr: 'class', val: 'x' },
        { op: DIFF_OP.ATTR, nid: '93', attr: 'class', val: 'x' },
      ]),
    ], 1300);
    const { player, glueCount } = await mountPlayer(env, createPlayer, { recording });

    await player.seek(200);
    await settle(60);
    assert.equal(glueCount(), 2, 'one resync re-seek; the second CONTROL.START is ignored');
    assert.equal(player.currentTime, 200);

    await player.seek(150);
    await settle(60);
    assert.equal(glueCount(), 4, 'the host seek cleared the resync record');
    assert.equal(player.currentTime, 150);
  } finally {
    env.teardown();
  }
});

test('STREAM.MEDIA sentAt is rebased to the playback clock on a copy', async () => {
  const { createPlayer } = await loadPlayer();
  const env = setupPlayerEnv();
  try {
    const media = {
      nid: '1',
      event: 'timeupdate',
      currentTime: 5,
      paused: false,
      muted: true,
      volume: 1,
      playbackRate: 1,
      loop: false,
      ended: false,
      duration: 120,
      sentAt: 1000,
      streamSessionId: 's1',
      snapshotId: 1,
    };
    const events = [snap(1000, 's1', 1, '<video></video>', ['1']), mediaEv(1100, media)];
    const recording = recordingOf(events, 1600);
    const { player, iframe } = await mountPlayer(env, createPlayer, { recording });
    assert.equal(player.duration, 600);
    let rec = null;
    player.on('loaded', () => {
      rec = stubMediaElement(env, mirrorQuery(iframe, 'video'), { currentTime: 0, readyState: 4 });
    });

    await player.seek(600);
    assert.ok(rec, 'the loaded handler ran before the media event was applied');
    assert.equal(rec.currentTimeSets.length, 1, 'exactly one hard seek');
    const v = rec.currentTimeSets[0];
    assert.ok(v >= 5.4 && v <= 5.7, `expected about 5.5 s (recorded 5 s plus 500 ms), got ${v}`);
    assert.equal(events[1].payload.sentAt, 1000, 'the recorded payload is never mutated');
  } finally {
    env.teardown();
  }
});

// --- Clock --------------------------------------------------------------------------------

test('play advances by frame time times speed, and setSpeed and play validate the speed synchronously', async () => {
  const { createPlayer } = await loadPlayer();
  const env = setupPlayerEnv();
  try {
    const frames = fakeFrames(env.window);
    const recording = [snap(1000, 's1', 1, '<main>a</main>', ['1']), markEv(2000, 'end', {})];
    const { player } = await mountPlayer(env, createPlayer, { recording });
    assert.equal(player.duration, 1000);

    await player.play({ speed: 4 });
    await frames.step(0);
    await frames.step(100);
    assert.equal(player.currentTime, 400);
    assert.equal(player.playing, true);

    player.setSpeed(2);
    await frames.step(150);
    assert.equal(player.currentTime, 500);

    assert.throws(() => player.setSpeed(0.1), /player-speed-invalid/);
    assert.throws(() => player.setSpeed(17), /player-speed-invalid/);
    assert.throws(() => player.play({ speed: 'fast' }), /player-speed-invalid/);
  } finally {
    env.teardown();
  }
});

test('skipIdleMs caps an idle gap without skipping the next event', async () => {
  const { createPlayer } = await loadPlayer();
  const recording = [
    snap(1000, 's1', 1, '<main>a</main>', ['1']),
    muts(6000, 's1', 1, [{ op: DIFF_OP.ATTR, nid: '1', attr: 'class', val: 'late' }]),
  ];

  const env = setupPlayerEnv();
  try {
    const frames = fakeFrames(env.window);
    const { player, iframe } = await mountPlayer(env, createPlayer, { recording, skipIdleMs: 200 });
    let ended = 0;
    player.on('ended', () => { ended += 1; });
    await player.play();
    await frames.step(0);
    await frames.step(16);
    assert.equal(player.currentTime, 4800, 'the clock jumped to 200 ms before the next event');
    assert.equal(mirrorQuery(iframe, 'main').getAttribute('class'), null);
    await frames.step(216);
    assert.equal(mirrorQuery(iframe, 'main').getAttribute('class'), 'late', 'the event still applied');
    assert.equal(player.currentTime, 5000);
    assert.equal(ended, 1);
  } finally {
    env.teardown();
  }

  const plain = setupPlayerEnv();
  try {
    const frames = fakeFrames(plain.window);
    const { player } = await mountPlayer(plain, createPlayer, { recording, skipIdleMs: 0 });
    await player.play();
    await frames.step(0);
    await frames.step(16);
    assert.equal(player.currentTime, 16, 'skipIdleMs 0 never jumps');
  } finally {
    plain.teardown();
  }
});

test('the clock holds while a reached snapshot loads, then rebases before advancing', async () => {
  const { createPlayer } = await loadPlayer();
  const env = setupPlayerEnv();
  try {
    const frames = fakeFrames(env.window);
    const logger = recordingLogger();
    const recording = [
      snap(1000, 's1', 1, '<main>page one</main>', ['1']),
      snap(1500, 's2', 2, '<main><p>page two</p></main>', ['1', '2']),
      muts(1520, 's2', 2, [{ op: DIFF_OP.ATTR, nid: '2', attr: 'class', val: 'late' }]),
      markEv(1600, 'end', {}),
    ];
    const { player, iframe } = await mountPlayer(env, createPlayer, { recording, logger });
    let loads = 0;
    player.on('loaded', () => { loads += 1; });

    await player.play();
    await frames.step(0);
    await frames.step(600);
    await settle();
    assert.equal(player.currentTime, 500, 'the clock stopped at the snapshot');
    assert.ok(mirrorText(iframe).includes('page two'));
    assert.equal(mirrorQuery(iframe, 'p').getAttribute('class'), null, 'later events wait for the load');

    await frames.step(700);
    assert.equal(player.currentTime, 500, 'the first frame after the load only rebases');
    await frames.step(720);
    assert.equal(player.currentTime, 520);
    assert.equal(mirrorQuery(iframe, 'p').getAttribute('class'), 'late');
    assert.equal(loads, 2);
    assert.deepEqual(logger.errors, []);
    assert.deepEqual(staleWarns(logger), [], 'no mutation reached the old document');
  } finally {
    env.teardown();
  }
});

test('play emits markers as it passes host marks and ends exactly once at the duration', async () => {
  const { createPlayer } = await loadPlayer();
  const env = setupPlayerEnv();
  try {
    const frames = fakeFrames(env.window);
    const recording = recordingOf([
      snap(1000, 's1', 1, '<main>a</main>', ['1']),
      markEv(1050, 'action', { label: 'Click' }),
      markEv(1150, 'action', { label: 'Type' }),
    ], 1200);
    const { player } = await mountPlayer(env, createPlayer, { recording });
    const markers = [];
    const ended = [];
    const states = [];
    player.on('marker', (m) => markers.push(m));
    player.on('ended', (e) => ended.push(e));
    player.on('state', (s) => states.push(s.state));

    await player.play();
    await frames.step(0);
    await frames.step(100);
    assert.deepEqual(markers, [{ label: 'Click', kind: 'action', t: 50 }]);

    await frames.step(200);
    assert.equal(markers.length, 2);
    assert.deepEqual(markers[1], { label: 'Type', kind: 'action', t: 150 });
    assert.deepEqual(ended, [{ currentTime: 200, duration: 200 }]);
    assert.equal(states[states.length - 1], 'ended');
    assert.equal(player.playing, false);
    assert.equal(frames.size, 0, 'no frame is queued after the end');
    await frames.step(300);
    assert.equal(ended.length, 1, 'ended fires once');

    await player.play();
    assert.equal(player.currentTime, 0, 'play() from the end restarts at 0');
    assert.equal(states[states.length - 1], 'playing');
    assert.equal(player.playing, true);
  } finally {
    env.teardown();
  }
});

test("on('state') replays the current state, unknown names throw, and every on() unsubscribes", async () => {
  const { createPlayer } = await loadPlayer();
  const env = setupPlayerEnv();
  try {
    const frames = fakeFrames(env.window);
    const recording = recordingOf([snap(1000, 's1', 1, '<main>a</main>', ['1'])], 2000);
    const { player } = await mountPlayer(env, createPlayer, { recording });
    const states = [];
    const offState = player.on('state', (s) => states.push(s));
    assert.deepEqual(states, [{ state: 'paused', currentTime: 0 }]);
    assert.throws(() => player.on('bogus', () => {}), /player-event-unsupported/);
    assert.throws(() => player.on('time', 'x'), /player-event-unsupported/);

    await player.play();
    assert.equal(states[states.length - 1].state, 'playing');
    player.pause();
    assert.equal(states[states.length - 1].state, 'paused');

    const counts = { time: 0, marker: 0, ended: 0, loaded: 0 };
    const offs = Object.keys(counts).map((name) => player.on(name, () => { counts[name] += 1; }));
    for (const off of offs.concat(offState)) assert.equal(typeof off, 'function');
    offs.forEach((off) => off());
    offState();
    const stateCount = states.length;
    await player.seek(500);
    await player.seek(0); // backward: re-feeds, so a loaded event happens
    await player.play();
    await frames.step(0);
    await frames.step(5000);
    assert.deepEqual(counts, { time: 0, marker: 0, ended: 0, loaded: 0 }, 'unsubscribed handlers hear nothing');
    assert.equal(states.length, stateCount, 'the unsubscribed state handler hears nothing');
  } finally {
    env.teardown();
  }
});

test('destroy resolves a waiting seek, removes the mirror, and leaves a safe inert handle', async () => {
  const { createPlayer } = await loadPlayer();
  const env = setupPlayerEnv();
  try {
    const recording = recordingOf([
      snap(1000, 's1', 1, '<main>a</main>', ['1']),
      markEv(1100, 'action', { label: 'x' }),
    ], 1200);
    const { player } = await mountPlayer(env, createPlayer, { recording }, { glue: false });
    const p = player.seek(0);
    player.destroy();
    const outcome = await Promise.race([p.then(() => 'resolved'), settle(1000).then(() => 'timeout')]);
    assert.equal(outcome, 'resolved', 'a seek waiting on a load that never comes resolves on destroy');
    player.destroy();
    assert.equal(env.container.querySelector('[data-phantomstream-ui="viewer"]'), null);
    await player.seek(100);
    await player.play();
    assert.equal(player.playing, false);
    assert.deepEqual(player.markers(), [{ label: 'x', kind: 'action', t: 100 }]);
  } finally {
    env.teardown();
  }
});

// --- Purity -----------------------------------------------------------------------------

test('the player imports in bare Node with no DOM globals and carries no forbidden tokens', async () => {
  assert.equal(typeof globalThis.window, 'undefined', 'no DOM globals installed');
  assert.equal(typeof globalThis.document, 'undefined', 'no DOM globals installed');
  // A query string forces a fresh module evaluation, so this import proves
  // the module touches no DOM at import time even if another test loaded it.
  const fresh = await import(PLAYER_URL.href + '?bare-node');
  assert.equal(typeof fresh.createPlayer, 'function');

  const stripped = stripComments(readFileSync(PLAYER_URL, 'utf8'));
  for (const pattern of [/innerHTML/, /allow-scripts/, /chrome\./, /\bFSB\b/, /\bWebSocket\b/]) {
    assert.equal(pattern.test(stripped), false, `src/player/index.js matches ${pattern}`);
  }
});
