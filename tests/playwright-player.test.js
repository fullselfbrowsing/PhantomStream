// Real Chromium record-then-replay test for the recorder and player
// (quick task 261127-v9q).
//
// A record page captures itself with createCapture over recorder.transport
// while a scripted agent shops: overlays and action marks for each step, a
// body-level toast, typed input, a #main replacement, and a full
// re-snapshot (capture.stop() then start()). After each step settles, the
// page records its own ground truth as a 'truth' host mark. The record page
// is then closed (so the play page is the only visible page and rAF runs at
// full rate) and a play page replays the recording with createPlayer:
// every truth mark seeks to its ground truth, a backward seek rebuilds, 4x
// play lands on the end state, the mirror is inert and script-free, and a
// click on a mirrored link only navigates when the player is not inert.
//
// Everything is served from one fake origin through context.route: the two
// pages, a link target, and the repo's src/ modules as ES modules. The
// in-page scripts are plain functions serialized with Function.toString.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateRecording } from '../src/recorder/index.js';
import { STREAM, DIFF_OP, BODY_NID } from '../src/protocol/messages.js';

const ORIGIN = 'https://ps-replay.test';
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SRC_DIR = resolve(ROOT, 'src');
const STATE_FIELDS = ['cart', 'address', 'placeDisabled', 'toast', 'main', 'emailed'];

// --- Record page ------------------------------------------------------------------

/** Runs in the record page: the scripted agent plus capture and recorder. */
async function recordPageMain() {
  try {
    const { createCapture } = await import('/src/capture/index.js');
    const { createRecorder } = await import('/src/recorder/index.js');
    window.__captureErrors = [];
    const logger = {
      info() {},
      warn() {},
      error(...args) { window.__captureErrors.push(String(args[0])); },
    };
    const recorder = createRecorder();
    const capture = createCapture({ transport: recorder.transport, logger });
    const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
    const $ = (id) => document.getElementById(id);

    const state = () => {
      const address = $('address');
      const place = $('place');
      const main = $('main');
      return {
        cart: $('cart') ? $('cart').textContent : null,
        address: address ? address.value : null,
        placeDisabled: place ? place.disabled : null,
        toast: !!document.querySelector('.toast'),
        main: main ? main.textContent.replace(/\s+/g, ' ').trim().slice(0, 120) : null,
        emailed: !!$('emailed'),
      };
    };
    const truth = (label) => recorder.mark('truth', { label, state: state() });
    const act = (label, el) => {
      recorder.overlay({
        glow: { state: 'active', nid: capture.getNodeId(el) },
        progress: { label, phase: 'Agent' },
      });
      recorder.mark('action', { label });
    };

    // Each truth comes 300 ms after its DOM change (the mutation flush lands
    // first), and the next action waits 60 ms more, so no next-step event
    // shares a truth's timestamp.
    capture.start();
    await sleep(300);
    truth('start');
    await sleep(60);

    act('Click "Add to cart"', $('add'));
    await sleep(100);
    $('cart').textContent = 'Cart (1)';
    $('add').textContent = 'Added';
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = 'Desk lamp added';
    document.body.appendChild(toast); // body-level append (BODY_NID parent)
    await sleep(300);
    truth('added');
    await sleep(60);

    act('Type the shipping address', $('address'));
    for (const ch of '12 Main St') {
      $('address').value += ch;
      $('address').dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(15);
    }
    toast.remove();
    $('place').disabled = false;
    await sleep(300);
    truth('typed');
    await sleep(60);

    act('Click "Place order"', $('place'));
    await sleep(100);
    $('main').innerHTML = '<section class="card"><p class="ok">Processing payment</p>'
      + ' <p>Do not close this tab.</p></section>';
    await sleep(300);
    truth('processing');
    await sleep(60);

    capture.stop();
    $('cart').textContent = 'Cart (0)';
    $('main').innerHTML = '<section class="card" id="receipt"><p class="ok">Order #1042 confirmed</p>'
      + ' <p>Desk lamp x 1</p></section>';
    capture.start(); // the full re-snapshot: a second keyframe with a new identity
    await sleep(300);
    truth('receipt');
    await sleep(60);

    const note = document.createElement('p');
    note.id = 'emailed';
    note.textContent = 'Receipt emailed';
    $('receipt').appendChild(note);
    await sleep(300);
    truth('emailed');
    await sleep(60);

    capture.stop();
    window.__recording = recorder.toRecording({ title: 'checkout' });
  } catch (err) {
    window.__recordError = String((err && err.stack) || err);
  }
}

const RECORD_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Acme Shop</title>
<style>
  body { font-family: sans-serif; margin: 0; background: #f4f5f9; color: #1d1f24; }
  header { display: flex; gap: 16px; align-items: center; padding: 12px 20px; background: #1d4ed8; color: #fff; }
  header a { color: #fff; }
  .card { background: #fff; margin: 16px 20px; padding: 16px; border-radius: 8px; }
  .toast { position: fixed; right: 16px; bottom: 16px; background: #111827; color: #fff; padding: 10px 14px; }
</style>
</head>
<body>
<header><strong>Acme Shop</strong> <a id="help" href="${ORIGIN}/clicked.html">Help</a> <span id="cart">Cart (0)</span></header>
<main id="main"><section class="card"><h2>Desk lamp</h2> <button id="add">Add to cart</button></section> <section class="card"><input id="address" placeholder="Street address"> <button id="place" disabled>Place order</button></section></main>
<script type="module">(${recordPageMain.toString()})();</script>
</body>
</html>`;

// --- Play page ----------------------------------------------------------------------

/** Runs in the play page: two player stages and inspection helpers. */
async function playPageMain() {
  try {
    const { createPlayer } = await import('/src/player/index.js');
    window.__logs = { errors: [], warns: [] };
    const logger = {
      info() {},
      warn(...args) { window.__logs.warns.push(String(args[0])); },
      error(...args) { window.__logs.errors.push(String(args[0])); },
    };
    const frameIn = (sel) => document.querySelector(sel + ' [data-phantomstream-ui="viewer"] iframe');
    let player = null;
    let livePlayer = null;

    window.__setup = (recording) => {
      player = createPlayer({ container: document.getElementById('stage'), recording, logger });
      return { duration: player.duration, markers: player.markers() };
    };
    window.__inspect = (sel) => {
      const frame = frameIn(sel);
      const doc = frame.contentDocument;
      const q = (s) => (doc ? doc.querySelector(s) : null);
      const main = q('#main');
      const glow = document.querySelector(sel + ' .ps-overlay-glow');
      return {
        cart: q('#cart') ? q('#cart').textContent : null,
        address: q('#address') ? q('#address').value : null,
        placeDisabled: q('#place') ? q('#place').disabled : null,
        toast: !!q('.toast'),
        main: main ? main.textContent.replace(/\s+/g, ' ').trim().slice(0, 120) : null,
        emailed: !!q('#emailed'),
        glowVisible: !!glow && glow.style.display === 'block',
        inert: frame.hasAttribute('inert'),
        tabindex: frame.getAttribute('tabindex'),
        sandbox: frame.getAttribute('sandbox'),
        pointerEvents: getComputedStyle(frame).pointerEvents,
        scripts: doc ? doc.querySelectorAll('script').length : null,
        url: doc ? doc.URL : null,
      };
    };
    window.__seek = async (t) => {
      await player.seek(t);
      return window.__inspect('#stage');
    };
    window.__playToEnd = async (speed) => {
      await player.seek(0);
      const ended = new Promise((done) => {
        const off = player.on('ended', () => {
          off();
          done();
        });
      });
      await player.play({ speed });
      await ended;
      return Object.assign(window.__inspect('#stage'), {
        currentTime: player.currentTime,
        duration: player.duration,
        playing: player.playing,
      });
    };
    window.__live = async (recording, t) => {
      livePlayer = createPlayer({
        container: document.getElementById('stage-live'),
        recording,
        logger,
        inert: false,
      });
      await livePlayer.seek(t);
    };
    window.__linkCenter = (sel) => {
      const frame = frameIn(sel);
      const rect = frame.getBoundingClientRect();
      const s = rect.width / frame.offsetWidth;
      const help = frame.contentDocument.querySelector('#help').getBoundingClientRect();
      return {
        x: rect.left + (help.left + help.width / 2) * s,
        y: rect.top + (help.top + help.height / 2) * s,
      };
    };
    window.__ready = true;
  } catch (err) {
    window.__playError = String((err && err.stack) || err);
  }
}

const PLAY_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Replay</title>
<style>
  body { margin: 0; }
  #stage, #stage-live { position: relative; width: 640px; height: 400px; margin: 8px; }
</style>
</head>
<body>
<div id="stage"></div>
<div id="stage-live"></div>
<script type="module">(${playPageMain.toString()})();</script>
</body>
</html>`;

const CLICKED_HTML = '<!doctype html><html><head><meta charset="utf-8"><title>clicked</title></head>'
  + '<body><h1>clicked</h1></body></html>';

const PAGES = {
  '/record.html': RECORD_HTML,
  '/play.html': PLAY_HTML,
  '/clicked.html': CLICKED_HTML,
};

/** context.route handler: the three pages plus repo src/ modules only. */
async function serve(route) {
  let path = '';
  try {
    path = decodeURIComponent(new URL(route.request().url()).pathname);
  } catch (err) {
    return route.fulfill({ status: 404, body: 'not found' });
  }
  if (Object.prototype.hasOwnProperty.call(PAGES, path)) {
    return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: PAGES[path] });
  }
  if (path.startsWith('/src/')) {
    const file = resolve(ROOT, '.' + path);
    if (!file.startsWith(SRC_DIR + sep)) return route.fulfill({ status: 404, body: 'not found' });
    try {
      const body = await readFile(file);
      return route.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body });
    } catch (err) {
      return route.fulfill({ status: 404, body: 'not found' });
    }
  }
  return route.fulfill({ status: 404, body: 'not found' });
}

function assertState(got, want, label) {
  for (const field of STATE_FIELDS) {
    assert.deepEqual(got[field], want[field], `${label}: ${field}`);
  }
}

test('a recorded Chromium session replays to its ground truth with seek, backward seek, 4x play, and an inert mirror', { timeout: 90000 }, async (t) => {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1000, height: 1000 } });
    await context.route(ORIGIN + '/**', serve);

    // 1. Record, then close the record page before playback starts.
    const recordErrors = [];
    const recordPage = await context.newPage();
    recordPage.on('pageerror', (err) => recordErrors.push(String(err)));
    await recordPage.goto(ORIGIN + '/record.html');
    await recordPage.waitForFunction(
      () => window.__recording || window.__recordError,
      null,
      { timeout: 20000 }
    );
    assert.equal(await recordPage.evaluate(() => window.__recordError || null), null, 'the record script finished');
    assert.deepEqual(await recordPage.evaluate(() => window.__captureErrors), [], 'capture logged no errors');
    const recording = await recordPage.evaluate(() => window.__recording);
    await recordPage.close();

    // 2. The recording itself.
    assert.deepEqual(validateRecording(recording), { ok: true });
    const snapshots = recording.events.filter((e) => e.type === STREAM.SNAPSHOT);
    assert.equal(snapshots.length, 2, 'the initial snapshot plus the full re-snapshot');
    assert.notEqual(snapshots[0].payload.streamSessionId, snapshots[1].payload.streamSessionId);
    assert.equal(recording.events.some((e) => e.type === 'ext:dom-ready'), false, 'no READY');
    assert.ok(
      recording.events.some((e) => e.type === STREAM.MUTATIONS
        && (e.payload.mutations || []).some((op) => op.op === DIFF_OP.ADD && op.parentNid === BODY_NID)),
      'the toast streamed as a body-level add op'
    );
    t.diagnostic('recording: ' + recording.events.length + ' events, '
      + Buffer.byteLength(JSON.stringify(recording), 'utf8') + ' JSON bytes, '
      + (recording.endedAt - recording.startedAt) + ' ms');

    // 3. Play page.
    const playErrors = [];
    const page = await context.newPage();
    page.on('pageerror', (err) => playErrors.push(String(err)));
    await page.goto(ORIGIN + '/play.html');
    await page.waitForFunction(() => window.__ready || window.__playError, null, { timeout: 10000 });
    assert.equal(await page.evaluate(() => window.__playError || null), null, 'the play page loaded');
    const setup = await page.evaluate((rec) => window.__setup(rec), recording);
    const truths = setup.markers.filter((m) => m.kind === 'truth');
    assert.deepEqual(
      truths.map((m) => m.label),
      ['start', 'added', 'typed', 'processing', 'receipt', 'emailed']
    );

    // 4. Every truth mark seeks to its own ground truth.
    const glow = [];
    for (const marker of truths) {
      const got = await page.evaluate((ms) => window.__seek(ms), marker.t);
      assertState(got, marker.state, 'seek to ' + marker.label);
      glow.push(got.glowVisible);
    }
    assert.deepEqual(glow, [false, true, true, false, false, false], 'the agent highlight follows its element');

    // 5. Backward seeks: across keyframes, then within one keyframe (the
    // identical srcdoc is re-fed and must load again).
    await page.evaluate((ms) => window.__seek(ms), setup.duration);
    const added = truths[1];
    const back = await page.evaluate((ms) => window.__seek(ms), added.t);
    assertState(back, added.state, 'backward seek to added');
    assert.equal(back.toast, true, 'the body-level toast is back');
    const start = truths[0];
    const sameKeyframe = await page.evaluate((ms) => window.__seek(ms), start.t);
    assertState(sameKeyframe, start.state, 'same-keyframe backward seek to start');

    // 6 and 7. 4x play to the end, then the inert mirror contract.
    const end = await page.evaluate((speed) => window.__playToEnd(speed), 4);
    assertState(end, truths[5].state, '4x play to the end');
    assert.equal(end.currentTime, setup.duration);
    assert.equal(end.playing, false);
    assert.equal(end.inert, true);
    assert.equal(end.pointerEvents, 'none');
    assert.equal(end.tabindex, '-1');
    assert.equal(end.sandbox, 'allow-same-origin');
    assert.equal(end.scripts, 0, 'no script reaches the mirror');
    assert.equal(end.url, 'about:srcdoc');

    // 8. Clean logs on both pages.
    const logs = await page.evaluate(() => window.__logs);
    assert.deepEqual(logs.errors, []);
    assert.deepEqual(
      logs.warns.filter((w) => w.startsWith('[Renderer] stale mutation')),
      [],
      'no stale-mutation warnings'
    );
    assert.deepEqual(recordErrors, []);
    assert.deepEqual(playErrors, []);

    // 9. Click control: the inert mirror ignores a click on a mirrored link;
    // the same click on an inert: false player navigates it.
    await page.evaluate((ms) => window.__seek(ms), start.t);
    await page.evaluate(([rec, ms]) => window.__live(rec, ms), [recording, start.t]);
    const inertPoint = await page.evaluate(() => window.__linkCenter('#stage'));
    await page.mouse.click(inertPoint.x, inertPoint.y);
    await page.waitForTimeout(500);
    const afterInertClick = await page.evaluate(() => window.__inspect('#stage'));
    assert.equal(afterInertClick.url, 'about:srcdoc', 'the inert mirror did not navigate');
    assert.notEqual(afterInertClick.cart, null, 'the inert mirror still shows the recording');

    const livePoint = await page.evaluate(() => window.__linkCenter('#stage-live'));
    await page.mouse.click(livePoint.x, livePoint.y);
    await page.waitForFunction(() => {
      const frame = document.querySelector('#stage-live [data-phantomstream-ui="viewer"] iframe');
      try {
        return !!frame && !!frame.contentDocument && frame.contentDocument.URL.endsWith('/clicked.html');
      } catch (err) {
        return false;
      }
    }, null, { timeout: 5000 });
  } finally {
    await browser.close().catch(() => {});
  }
});
