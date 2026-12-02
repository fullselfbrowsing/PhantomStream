import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM, VirtualConsole } from 'jsdom';
import { createCapture } from '../src/capture/index.js';
import { STREAM, DIFF_OP } from '../src/protocol/messages.js';
import { RELAY_PER_MESSAGE_LIMIT_BYTES } from '../src/protocol/constants.js';

const AUDITED_GLOBALS = [
  'window', 'document', 'Node', 'NodeFilter', 'MutationObserver',
  'requestAnimationFrame', 'cancelAnimationFrame', 'CustomEvent',
  'ShadowRoot', 'location', 'getComputedStyle', 'URL',
];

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

test('styleMode cssom is opt-in and preserves default computed mode', async () => {
  const env = setupEnv('<!doctype html><html><head><style>.card{color:rgb(1, 2, 3)}</style></head><body><div id="card" class="card">Card</div></body></html>');
  try {
    const defaultTransport = transport();
    env.capture = createCapture({ transport: defaultTransport, logger: logger() });
    env.capture.start();
    await settle(env.window);
    const defaultPayload = snapshot(defaultTransport);
    assert.notEqual(defaultPayload.styleStrategy && defaultPayload.styleStrategy.mode, 'cssom');
    env.capture.stop();

    const cssomTransport = transport();
    env.capture = createCapture({ transport: cssomTransport, logger: logger(), styleMode: 'cssom' });
    env.capture.start();
    await settle(env.window);
    const payload = snapshot(cssomTransport);

    assert.equal(payload.styleStrategy.mode, 'cssom');
    assert.equal(Array.isArray(payload.styleSources), true);
    assert.ok(payload.styleSources.some((source) => source.scope.kind === 'document'));
    assert.ok(payload.styleSources.some((source) => String(source.cssText || '').includes('.card')));
    assert.equal(payload.html.includes('color:rgb(1, 2, 3)'), false, 'generated computed inline styles are absent');
  } finally {
    env.teardown();
  }
});

test('CSSOM snapshots include document, shadow, and frame scoped style sources', async () => {
  const env = setupEnv('<!doctype html><html><head><style>.doc{color:red}</style></head><body><x-card id="host"></x-card><iframe id="frame"></iframe></body></html>');
  try {
    const shadow = env.document.getElementById('host').attachShadow({ mode: 'open' });
    shadow.innerHTML = '<style>.shadow{color:blue}</style><span class="shadow">Shadow</span>';
    const frame = env.document.getElementById('frame');
    const frameDoc = frame.contentDocument;
    frameDoc.open();
    frameDoc.write('<!doctype html><html><head><style>.frame{color:green}</style></head><body><p class="frame">Frame</p></body></html>');
    frameDoc.close();

    const t = transport();
    env.capture = createCapture({ transport: t, logger: logger(), styleMode: 'cssom' });
    env.capture.start();
    await settle(env.window);
    const payload = snapshot(t);
    const hostNid = env.capture.getNodeId(env.document.getElementById('host'));
    const frameNid = env.capture.getNodeId(frame);

    assert.ok(payload.styleSources.some((source) => source.scope.kind === 'document' && source.cssText.includes('.doc')));
    const shadowPayload = payload.shadowRoots.find((entry) => entry.hostNid === hostNid);
    assert.ok(shadowPayload.styleSources.some((source) => source.scope.kind === 'shadow' && source.scope.hostNid === hostNid));
    const framePayload = payload.frames.find((entry) => entry.frameNid === frameNid);
    assert.ok(framePayload.styleSources.some((source) => source.scope.kind === 'frame' && source.scope.frameNid === frameNid));
  } finally {
    env.teardown();
  }
});

test('CSSOM mode does not call hidden fetch and emits dynamic style-source ops', async () => {
  const env = setupEnv('<!doctype html><html><head><style id="theme">.theme{color:red}</style></head><body><main class="theme">Theme</main></body></html>');
  try {
    const t = transport();
    let fetchCalls = 0;
    env.capture = createCapture({
      transport: t,
      logger: logger(),
      styleMode: 'cssom',
      fetchStylesheet() {
        fetchCalls += 1;
        return '.remote{color:purple}';
      },
    });
    env.capture.start();
    await settle(env.window);
    assert.equal(fetchCalls, 0, 'fetchStylesheet is explicit and not called for readable inline CSS');

    env.document.getElementById('theme').textContent = '.theme{color:blue}';
    await settle(env.window);
    const styleOps = mutations(t).filter((op) => op.op === DIFF_OP.STYLE_SOURCE);
    assert.ok(styleOps.length >= 1, 'style-source mutation emitted');
    assert.ok(styleOps.some((op) => op.action === 'replace' && /color:\s*blue/.test(op.source.cssText)));
    assert.equal(styleOps.every((op) => op.scope.kind === 'document'), true);
  } finally {
    env.teardown();
  }
});

test('CSSOM snapshot is pruned under the relay cap when a style source is oversized', async () => {
  // One custom-property rule whose value alone exceeds the 1 MiB relay cap, so
  // the budgeter must shed styleSources (regression: it previously skipped them
  // and the over-cap snapshot got dropped by the relay).
  const oversized = ':root{--ps-oversized:' + 'A'.repeat(1200000) + '}';
  const env = setupEnv('<!doctype html><html><head><style>' + oversized + '</style></head><body><div class="x">hi</div></body></html>');
  try {
    const t = transport();
    env.capture = createCapture({ transport: t, logger: logger(), styleMode: 'cssom' });
    env.capture.start();
    await settle(env.window);
    const payload = snapshot(t);
    const wireBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    assert.ok(
      wireBytes <= RELAY_PER_MESSAGE_LIMIT_BYTES,
      'snapshot wire size ' + wireBytes + ' must not exceed relay cap ' + RELAY_PER_MESSAGE_LIMIT_BYTES
    );
    assert.equal(payload.truncated, true, 'oversized CSSOM sources mark the snapshot truncated');
    assert.equal((payload.styleSources || []).length, 0, 'the oversized CSSOM source is pruned from the budgeted snapshot');
  } finally {
    env.teardown();
  }
});

// --- Quick task 261202-jwf Fix 1: send only style sources that changed ---
//
// jsdom 29 has no document.adoptedStyleSheets, so the per-flush reconcile
// (reconcileAdoptedStyleSheetsForScope) never runs under jsdom. Chromium
// reports [] there, which is truthy, so every flush used to re-serialize and
// resend every stylesheet. defineAdoptedStyleSheets reproduces the Chromium
// shape; it must run BEFORE capture.start().

const THREE_STYLE_PAGE = '<!doctype html><html><head>'
  + '<style id="a">.a{color:rgb(1, 1, 1)}</style>'
  + '<style id="b">.b{color:rgb(2, 2, 2)}</style>'
  + '<style id="c">.c{color:rgb(3, 3, 3)}</style>'
  + '</head><body><main id="main">start</main></body></html>';

function defineAdoptedStyleSheets(env) {
  Object.defineProperty(env.document, 'adoptedStyleSheets', { value: [], configurable: true, writable: true });
}

function styleSourceOps(t) {
  return mutations(t).filter((op) => op.op === DIFF_OP.STYLE_SOURCE);
}

test('CSSOM mode sends no style-source ops while stylesheets are unchanged, then only the changed source', async () => {
  const env = setupEnv(THREE_STYLE_PAGE);
  try {
    defineAdoptedStyleSheets(env);
    const t = transport();
    env.capture = createCapture({ transport: t, logger: logger(), styleMode: 'cssom' });
    env.capture.start();
    await settle(env.window);

    const main = env.document.getElementById('main');
    for (let i = 0; i < 5; i += 1) {
      main.textContent = 'round ' + i;
      await settle(env.window);
    }
    const textOps = mutations(t).filter((op) => op.op === DIFF_OP.TEXT);
    assert.ok(textOps.length >= 5, 'every round flushed a text op (the reconcile ran each time)');
    assert.equal(styleSourceOps(t).length, 0, 'unchanged stylesheets are never resent');

    env.document.getElementById('b').textContent = '.b{color:rgb(9, 9, 9)}';
    await settle(env.window);
    const ops = styleSourceOps(t);
    assert.equal(ops.length, 1, 'exactly one style-source op for the one changed source');
    assert.equal(ops[0].action, 'replace');
    assert.equal(ops[0].sourceId, 'document:1:style');
    assert.ok(ops[0].source.cssText.includes('rgb(9, 9, 9)'));
  } finally {
    env.teardown();
  }
});

test('CSSOM count signature catches rule edits that bypass the patched CSSStyleSheet prototype', async () => {
  const env = setupEnv(THREE_STYLE_PAGE);
  // Grab the native methods BEFORE start(): patchCssStyleSheetMethods replaces
  // the prototype methods while streaming, and calling the natives directly
  // simulates a page insertRule from a world the hooks cannot see.
  const nativeInsertRule = env.window.CSSStyleSheet.prototype.insertRule;
  const nativeDeleteRule = env.window.CSSStyleSheet.prototype.deleteRule;
  const realNow = Date.now;
  try {
    defineAdoptedStyleSheets(env);
    const t = transport();
    env.capture = createCapture({ transport: t, logger: logger(), styleMode: 'cssom' });
    env.capture.start();
    await settle(env.window);

    const main = env.document.getElementById('main');
    const sheetA = env.document.getElementById('a').sheet;
    nativeInsertRule.call(sheetA, '.added{color:red}', 0);
    main.textContent = 'one';
    await settle(env.window);
    let ops = styleSourceOps(t);
    assert.equal(ops.length, 1, 'the cssRules.length change is detected on the next flush');
    assert.equal(ops[0].sourceId, 'document:0:style');
    assert.ok(ops[0].source.cssText.includes('.added'));

    nativeDeleteRule.call(sheetA, 0);
    nativeInsertRule.call(sheetA, '.swapped{color:blue}', 0);
    main.textContent = 'two';
    await settle(env.window);
    assert.equal(styleSourceOps(t).length, 1, 'a same-count edit waits for the full re-check');

    Date.now = () => realNow.call(Date) + 2500;
    main.textContent = 'three';
    await settle(env.window);
    ops = styleSourceOps(t);
    assert.equal(ops.length, 2, 'the full re-check after STYLE_FULL_RECONCILE_MS sends the same-count edit');
    assert.equal(ops[1].sourceId, 'document:0:style');
    assert.ok(ops[1].source.cssText.includes('.swapped'));
  } finally {
    Date.now = realNow;
    env.teardown();
  }
});

test('CSSOM removal of a delivered style source emits exactly one remove op', async () => {
  const env = setupEnv(THREE_STYLE_PAGE);
  try {
    defineAdoptedStyleSheets(env);
    const t = transport();
    env.capture = createCapture({ transport: t, logger: logger(), styleMode: 'cssom' });
    env.capture.start();
    await settle(env.window);

    env.document.getElementById('c').remove();
    await settle(env.window);
    const ops = styleSourceOps(t);
    assert.equal(ops.length, 1, 'one op for the removed source and none for the unchanged ones');
    assert.equal(ops[0].action, 'remove');
    assert.equal(ops[0].sourceId, 'document:2:style');
  } finally {
    env.teardown();
  }
});

test('CSSOM sends style sources a budgeted snapshot dropped in the next flush', async () => {
  // No adoptedStyleSheets stub: under jsdom the periodic reconcile is inert,
  // so every style-source op here comes from healing the pruned snapshot.
  let head = '';
  for (let i = 0; i < 3; i += 1) {
    head += '<style>:root{--p' + i + ':' + 'A'.repeat(400000) + '}</style>';
  }
  const env = setupEnv('<!doctype html><html><head>' + head + '</head><body><div class="x">hi</div></body></html>');
  try {
    const t = transport();
    env.capture = createCapture({ transport: t, logger: logger(), styleMode: 'cssom' });
    env.capture.start();
    await settle(env.window);

    const payload = snapshot(t);
    assert.equal(payload.styleStrategy.sourceCount, 3);
    assert.ok(payload.styleSources.length < 3, 'the default budget prunes at least one source');
    const shipped = payload.styleSources.map((source) => source.sourceId);
    const missing = ['document:0:style', 'document:1:style', 'document:2:style']
      .filter((id) => !shipped.includes(id));

    const ops = styleSourceOps(t);
    assert.deepEqual(ops.map((op) => op.sourceId).sort(), missing.slice().sort(),
      'exactly the pruned sources follow the snapshot');
    for (const op of ops) {
      assert.equal(op.action, 'replace');
      assert.equal(shipped.includes(op.sourceId), false, 'a shipped source is never re-sent');
      const index = op.sourceId.split(':')[1];
      assert.ok(op.source.cssText.includes('--p' + index), 'the op carries the dropped source text');
    }
  } finally {
    env.teardown();
  }
});

test('CSSOM reconciles a style owner added after the snapshot without a fresh snapshot', async () => {
  // No adoptedStyleSheets stub, so only the explicit style-text-mutated path
  // can produce the op: the owner is unregistered and must resolve its scope.
  const env = setupEnv(THREE_STYLE_PAGE);
  try {
    const t = transport();
    env.capture = createCapture({ transport: t, logger: logger(), styleMode: 'cssom' });
    env.capture.start();
    await settle(env.window);

    const late = env.document.createElement('style');
    late.id = 'late';
    env.document.head.appendChild(late);
    late.textContent = '.late{color:red}';
    await settle(env.window);

    const snapshots = t.sent.filter((entry) => entry.type === STREAM.SNAPSHOT);
    assert.equal(snapshots.length, 1, 'no fresh snapshot for a new stylesheet');
    const ops = styleSourceOps(t);
    assert.ok(
      ops.some((op) => op.action !== 'remove' && op.source && op.source.cssText.includes('.late')),
      'the new stylesheet streams as a style-source op'
    );
  } finally {
    env.teardown();
  }
});
