// Quick task 261202-jwf Fix 2: recording-sized budgets. createCapture accepts
// messageLimitBytes (default RELAY_PER_MESSAGE_LIMIT_BYTES) and
// snapshotBudgetBytes (default floor(messageLimitBytes * SNAPSHOT_BUDGET_FRACTION),
// clamped to messageLimitBytes). Relay users keep the defaults, so with no
// options the wire is unchanged; local recorders such as FSB raise both so a
// large page's snapshot keeps every stylesheet.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM, VirtualConsole } from 'jsdom';
import { createCapture } from '../src/capture/index.js';
import { getPlaywrightInjectSource } from '../src/adapters/playwright.js';
import { STREAM, DIFF_OP } from '../src/protocol/messages.js';
import { RELAY_PER_MESSAGE_LIMIT_BYTES } from '../src/protocol/constants.js';

const AUDITED_GLOBALS = [
  'window', 'document', 'Node', 'NodeFilter', 'MutationObserver',
  'requestAnimationFrame', 'cancelAnimationFrame', 'CustomEvent',
  'ShadowRoot', 'location', 'getComputedStyle', 'URL',
];

const FOUR_MIB = 4194304; // 4 MiB, the snapshot budget FSB records with
const EIGHT_MIB = 8388608; // 8 MiB, the message limit FSB records with

function setupEnv(html) {
  const dom = new JSDOM(html, {
    url: 'https://fixture.test/page',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
  });
  const prior = new Map();
  for (const key of AUDITED_GLOBALS) {
    prior.set(key, {
      present: Object.prototype.hasOwnProperty.call(globalThis, key),
      value: globalThis[key],
    });
    globalThis[key] = key === 'window' ? dom.window : dom.window[key];
  }
  return {
    dom,
    window: dom.window,
    document: dom.window.document,
    capture: null,
    teardown() {
      try {
        if (this.capture) this.capture.stop();
      } catch (e) {}
      for (const key of AUDITED_GLOBALS) {
        const p = prior.get(key);
        if (p.present) globalThis[key] = p.value;
        else delete globalThis[key];
      }
      dom.window.close();
    },
  };
}

function transport() {
  const sent = [];
  return {
    sent,
    send(type, payload) { sent.push({ type, payload }); },
  };
}

function logger() {
  return { info() {}, warn() {}, error() {} };
}

async function settle(win) {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => win.requestAnimationFrame(resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

async function settleWindow(win) {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => win.requestAnimationFrame(resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

function snapshot(t) {
  const msg = t.sent.find((entry) => entry.type === STREAM.SNAPSHOT);
  assert.ok(msg, 'snapshot emitted');
  return msg.payload;
}

function mutations(t) {
  return t.sent
    .filter((entry) => entry.type === STREAM.MUTATIONS)
    .flatMap((entry) => entry.payload.mutations || []);
}

function wireBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

// count custom-property stylesheets of `size` characters each.
function bigStylePage(count, size) {
  let head = '';
  for (let i = 0; i < count; i += 1) {
    head += '<style>:root{--p' + i + ':' + 'A'.repeat(size) + '}</style>';
  }
  return '<!doctype html><html><head>' + head + '</head><body><main id="main"><p>hello</p></main></body></html>';
}

const THREE_BY_400K = bigStylePage(3, 400000);

function captureSnapshot(env, options) {
  const t = transport();
  env.capture = createCapture(Object.assign({ transport: t, logger: logger() }, options));
  env.capture.start();
  const payload = snapshot(t);
  env.capture.stop();
  env.capture = null;
  return payload;
}

test('default budgets are unchanged: a 1.2 MB-of-CSS snapshot stays under the relay cap and is pruned', () => {
  const env = setupEnv(THREE_BY_400K);
  try {
    const payload = captureSnapshot(env, { styleMode: 'cssom' });
    assert.ok(wireBytes(payload) <= RELAY_PER_MESSAGE_LIMIT_BYTES, 'default snapshot fits the relay cap');
    assert.ok(payload.styleSources.length < 3, 'the default budget sheds style sources');
    assert.equal(payload.styleStrategy.sourceCount, 3);
  } finally {
    env.teardown();
  }
});

test('messageLimitBytes 8 MiB + snapshotBudgetBytes 4 MiB keep every style source', () => {
  const env = setupEnv(THREE_BY_400K);
  try {
    const payload = captureSnapshot(env, {
      styleMode: 'cssom',
      messageLimitBytes: EIGHT_MIB,
      snapshotBudgetBytes: FOUR_MIB,
    });
    assert.equal(payload.styleSources.length, 3, 'all three stylesheets ship');
    assert.equal(payload.truncated, false);
    assert.ok(wireBytes(payload) <= FOUR_MIB, 'the snapshot still respects its own budget');
  } finally {
    env.teardown();
  }
});

test('invalid budget values are ignored and behave like the defaults', () => {
  const env = setupEnv(THREE_BY_400K);
  try {
    for (const bad of [0, -1, NaN, Infinity, '4194304', null, {}]) {
      const payload = captureSnapshot(env, {
        styleMode: 'cssom',
        messageLimitBytes: bad,
        snapshotBudgetBytes: bad,
      });
      const label = 'value ' + String(typeof bad === 'object' && bad !== null ? '{}' : bad);
      assert.ok(payload.styleSources.length < 3, label + ' is ignored: the snapshot is pruned');
      assert.ok(wireBytes(payload) <= RELAY_PER_MESSAGE_LIMIT_BYTES, label + ' is ignored: the relay cap holds');
    }
  } finally {
    env.teardown();
  }
});

test('snapshotBudgetBytes is clamped to messageLimitBytes', () => {
  // 6 x 500 KB of CSS against a 2 MiB message limit and a 16 MiB snapshot
  // budget: without the clamp nothing is pruned and the hard reset at the
  // message limit empties the whole snapshot, html included.
  const env = setupEnv(bigStylePage(6, 500000));
  try {
    const payload = captureSnapshot(env, {
      styleMode: 'cssom',
      messageLimitBytes: 2097152, // 2 MiB
      snapshotBudgetBytes: 16777216, // 16 MiB
    });
    assert.ok(payload.html.length > 0, 'the DOM survives: the budget passes pruned instead of hard-resetting');
    assert.ok(payload.styleSources.length >= 1 && payload.styleSources.length <= 5,
      'some, not all, style sources fit: got ' + payload.styleSources.length);
    assert.ok(wireBytes(payload) <= 2097152, 'the snapshot fits the message limit');
  } finally {
    env.teardown();
  }
});

test('messageLimitBytes raises the single mutation diff budget', async () => {
  const bigText = 'B'.repeat(1500000); // about 1.5 MB, over the 1 MiB relay cap

  async function addOpFor(options) {
    const env = setupEnv('<!doctype html><html><head></head><body><main id="main"><p>hello</p></main></body></html>');
    try {
      const t = transport();
      env.capture = createCapture(Object.assign({ transport: t, logger: logger() }, options));
      env.capture.start();
      await settle(env.window);
      const div = env.document.createElement('div');
      div.id = 'big';
      div.textContent = bigText;
      env.document.getElementById('main').appendChild(div);
      await settle(env.window);
      const add = mutations(t).find((op) => op.op === DIFF_OP.ADD);
      assert.ok(add, 'the append streams an add op');
      return add;
    } finally {
      env.teardown();
    }
  }

  const bounded = await addOpFor({});
  assert.ok(bounded.html.includes('data-phantomstream-truncated'), 'the default budget bounds the add op');
  assert.equal(bounded.html.includes(bigText), false);

  const full = await addOpFor({ messageLimitBytes: EIGHT_MIB });
  assert.ok(full.html.includes(bigText), 'an 8 MiB message limit carries the full text');
  assert.equal(full.html.includes('data-phantomstream-truncated'), false);
});

test('the Playwright adapter forwards valid budget options through captureOptions', () => {
  const source = getPlaywrightInjectSource({
    captureOptions: { styleMode: 'cssom', messageLimitBytes: EIGHT_MIB, snapshotBudgetBytes: FOUR_MIB },
  });
  assert.ok(
    source.includes('var PHANTOM_STREAM_CAPTURE_OPTIONS = {"styleMode":"cssom","messageLimitBytes":8388608,"snapshotBudgetBytes":4194304};'),
    'styleMode first, then the numeric budgets'
  );

  const invalid = getPlaywrightInjectSource({ captureOptions: { messageLimitBytes: -1 } });
  assert.ok(invalid.includes('var PHANTOM_STREAM_CAPTURE_OPTIONS = {};'), 'an invalid budget is not forwarded');

  const budgetOnly = getPlaywrightInjectSource({ captureOptions: { snapshotBudgetBytes: FOUR_MIB, messageLimitBytes: 'x' } });
  assert.ok(budgetOnly.includes('var PHANTOM_STREAM_CAPTURE_OPTIONS = {"snapshotBudgetBytes":4194304};'));

  const cssomOnly = getPlaywrightInjectSource({ captureOptions: { styleMode: 'cssom' } });
  assert.ok(cssomOnly.includes('var PHANTOM_STREAM_CAPTURE_OPTIONS = {"styleMode":"cssom"};'), 'the existing pin holds');
});

test('the inject bundle honours forwarded budget options (jsdom)', async () => {
  const dom = new JSDOM(THREE_BY_400K, {
    pretendToBeVisual: true,
    runScripts: 'outside-only',
    url: 'https://fixture.test/',
    virtualConsole: new VirtualConsole(),
  });
  const sent = [];
  try {
    dom.window.__phantomStreamBridge = (message) => {
      sent.push(message);
      return { ok: true };
    };
    dom.window.eval(getPlaywrightInjectSource({
      captureOptions: { styleMode: 'cssom', messageLimitBytes: EIGHT_MIB, snapshotBudgetBytes: FOUR_MIB },
    }));
    await settleWindow(dom.window);
    const snapshotMessage = sent.find((entry) => entry.type === STREAM.SNAPSHOT);
    assert.ok(snapshotMessage, 'the bundle emits a snapshot');
    assert.equal(snapshotMessage.payload.styleSources.length, 3, 'all three stylesheets ship through the bundle');
    assert.equal(snapshotMessage.payload.truncated, false);
  } finally {
    try {
      if (dom.window.__phantomStreamStop) dom.window.__phantomStreamStop();
    } catch (e) {}
    dom.window.close();
  }
});
