// Real Chromium record-then-replay check for parser-safe serialization (quick
// task 261202-jwf Fix 3). The record page builds, with DOM APIs, the x.com
// "Who to follow" shape (a <button> inside a <button>, followed by a sidebar
// column) plus a link inside a link, records it with createCapture over
// createRecorder, then appends a second nested-button card (an add op). The
// play page replays the recording with createPlayer and compares the mirror
// with the record page's ground truth. Before the fix, Chromium's HTML parser
// closed the outer button at the inner one and hoisted the sidebar out of
// <main>, and positional nid pairing then hit the wrong nodes.
//
// Pages and the repo's src/ modules are served from one fake origin through
// context.route; in-page scripts are serialized with Function.toString.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ORIGIN = 'https://ps-parser-safe.test';
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SRC_DIR = resolve(ROOT, 'src');

/** Runs in both pages: preorder tag tree of a subtree, with ids. */
function layoutSignature(root) {
  const els = [root].concat(Array.from(root.querySelectorAll('*')));
  return els.map((el) => el.namespaceURI + '|' + el.localName + (el.id ? '#' + el.id : '') + '@' + els.indexOf(el.parentElement));
}

/** Runs in both pages: the ancestor chain of an element up to <body>. */
function parentChain(el) {
  const chain = [];
  for (let node = el; node && node.localName !== 'body'; node = node.parentElement) {
    chain.push(node.localName + (node.id ? '#' + node.id : ''));
  }
  return chain;
}

/** Runs in the record page. */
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
    const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
    const h = (tag, ...kids) => {
      const el = document.createElement(tag);
      for (const kid of kids) el.appendChild(typeof kid === 'string' ? document.createTextNode(kid) : kid);
      return el;
    };
    const withId = (el, id) => {
      el.id = id;
      return el;
    };
    const card = (suffix) => {
      const c = h('div', h('span', 'Who to follow'), withId(h('button', 'Follow'), 'inner' + suffix), h('span', 'more'));
      c.className = 'card';
      return withId(h('button', c), 'outer' + suffix);
    };
    const primary = withId(h('div', card('')), 'primary');
    const main = withId(h('main', primary, withId(h('aside', 'Sidebar'), 'sidebar')), 'main');
    const innerLink = withId(h('a', 'inner link'), 'inner-link');
    innerLink.href = '#inner';
    const outerLink = withId(h('a', h('div', innerLink)), 'outer-link');
    outerLink.href = '#outer';
    document.body.appendChild(withId(h('div', h('nav', outerLink), main), 'layout'));

    const recorder = createRecorder();
    const capture = createCapture({ transport: recorder.transport, logger });
    capture.start();
    await sleep(200);
    primary.appendChild(card('-2')); // an add op with a nested button
    await sleep(300);
    window.__truth = {
      signature: layoutSignature(document.getElementById('layout')),
      innerChain: parentChain(document.getElementById('inner')),
      inner2Chain: parentChain(document.getElementById('inner-2')),
      innerLinkChain: parentChain(document.getElementById('inner-link')),
    };
    capture.stop();
    window.__recording = recorder.toRecording({ title: 'parser-safe' });
  } catch (err) {
    window.__recordError = String((err && err.stack) || err);
  }
}

/** Runs in the play page. */
async function playPageMain() {
  try {
    const { createPlayer } = await import('/src/player/index.js');
    window.__warns = [];
    const logger = {
      info() {},
      warn(...args) { window.__warns.push(String(args[0])); },
      error(...args) { window.__warns.push('error: ' + String(args[0])); },
    };
    window.__replay = async (recording) => {
      const player = createPlayer({ container: document.getElementById('stage'), recording, logger });
      await player.seek(player.duration);
      const frame = document.querySelector('#stage [data-phantomstream-ui="viewer"] iframe');
      const doc = frame.contentDocument;
      const byId = (id) => doc.getElementById(id);
      return {
        signature: byId('layout') ? layoutSignature(byId('layout')) : null,
        innerChain: byId('inner') ? parentChain(byId('inner')) : null,
        inner2Chain: byId('inner-2') ? parentChain(byId('inner-2')) : null,
        innerLinkChain: byId('inner-link') ? parentChain(byId('inner-link')) : null,
        sidebarParent: byId('sidebar') && byId('sidebar').parentElement ? byId('sidebar').parentElement.id : null,
        warns: window.__warns,
      };
    };
    window.__ready = true;
  } catch (err) {
    window.__playError = String((err && err.stack) || err);
  }
}

const HELPERS = layoutSignature.toString() + '\n' + parentChain.toString();

const RECORD_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Who to follow</title></head>
<body>
<script type="module">${HELPERS}
(${recordPageMain.toString()})();</script>
</body></html>`;

const PLAY_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Replay</title>
<style>body { margin: 0; } #stage { position: relative; width: 800px; height: 600px; }</style>
</head>
<body>
<div id="stage"></div>
<script type="module">${HELPERS}
(${playPageMain.toString()})();</script>
</body></html>`;

const PAGES = { '/record.html': RECORD_HTML, '/play.html': PLAY_HTML };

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

test('a recorded nested-button page replays in Chromium with the live structure', { timeout: 60000 }, async () => {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
    await context.route(ORIGIN + '/**', serve);

    const recordPage = await context.newPage();
    await recordPage.goto(ORIGIN + '/record.html');
    await recordPage.waitForFunction(() => window.__recording || window.__recordError, null, { timeout: 20000 });
    assert.equal(await recordPage.evaluate(() => window.__recordError || null), null, 'the record script finished');
    assert.deepEqual(await recordPage.evaluate(() => window.__captureErrors), [], 'capture logged no errors');
    const truth = await recordPage.evaluate(() => window.__truth);
    const recording = await recordPage.evaluate(() => window.__recording);
    await recordPage.close();

    assert.deepEqual(truth.innerChain.slice(0, 5), ['button#inner', 'div', 'button#outer', 'div#primary', 'main#main'],
      'sanity: the live page really holds a button inside a button');

    const page = await context.newPage();
    await page.goto(ORIGIN + '/play.html');
    await page.waitForFunction(() => window.__ready || window.__playError, null, { timeout: 10000 });
    assert.equal(await page.evaluate(() => window.__playError || null), null, 'the play page loaded');
    const mirror = await page.evaluate((rec) => window.__replay(rec), recording);

    assert.deepEqual(mirror.signature, truth.signature, 'the replayed mirror has the live tag tree');
    assert.deepEqual(mirror.innerChain, truth.innerChain, '#inner sits inside BUTTON #outer');
    assert.deepEqual(mirror.inner2Chain, truth.inner2Chain, 'the nested-button add op keeps its structure');
    assert.deepEqual(mirror.innerLinkChain, truth.innerLinkChain, 'the inner link stays an A inside an A');
    assert.equal(mirror.sidebarParent, 'main', '#sidebar is still a child of <main>');
    assert.deepEqual(mirror.warns.filter((w) => w.indexOf('identity sidecar mismatch') !== -1), [],
      'node ids pair with the right elements');
  } finally {
    await browser.close().catch(() => {});
  }
});
