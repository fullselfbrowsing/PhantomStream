// Quick task 261202-jwf Fix 3: parser-safe serialization.
//
// A DOM built by scripts can hold nesting that HTML text cannot express (a
// button inside a button, a link inside a link, a div inside a paragraph, a
// row without a tbody, ...). Both renderer parse paths (the srcdoc snapshot and
// template.innerHTML for add ops, shadow roots and subtree responses) rewrite
// such markup, which moved whole columns and misaligned positional nid pairing.
// Capture renames those elements to <ps-node data-ps-tag="..."> placeholders
// (neutralizeParserHostileNesting) and the renderer restores them right after
// every parse (restoreParserSafePlaceholders), before sanitizeFragment and
// identity pairing. jsdom parses with parse5, which is spec-compliant, so these
// round trips exercise the real HTML tree-construction rules.
//
// parser-safe.js is imported dynamically inside the tests, so a missing module
// fails each test by name instead of failing the whole file at link time.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';
import { createCapture } from '../src/capture/index.js';
import { createViewer } from '../src/renderer/index.js';
import { buildSnapshotHtml } from '../src/renderer/snapshot.js';
import { getPlaywrightInjectSource } from '../src/adapters/playwright.js';
import { STREAM, CONTROL, DIFF_OP } from '../src/protocol/messages.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const AUDITED_GLOBALS = [
  'window', 'document', 'Node', 'NodeFilter', 'MutationObserver',
  'requestAnimationFrame', 'cancelAnimationFrame', 'CustomEvent',
  'ShadowRoot', 'location', 'getComputedStyle', 'URL',
];

async function loadRestore() {
  const mod = await import('../src/renderer/parser-safe.js');
  return mod.restoreParserSafePlaceholders;
}

function setupEnv(bodyHtml) {
  const dom = new JSDOM('<!doctype html><html><head><title>parser-safe</title></head><body>' + (bodyHtml || '') + '</body></html>', {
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
  const env = {
    dom,
    window: dom.window,
    document: dom.window.document,
    capture: null,
    viewer: null,
    teardown() {
      try {
        if (env.viewer) env.viewer.destroy();
      } catch (e) {}
      try {
        if (env.capture) env.capture.stop();
      } catch (e) {}
      for (const key of AUDITED_GLOBALS) {
        const p = prior.get(key);
        if (p.present) globalThis[key] = p.value;
        else delete globalThis[key];
      }
      dom.window.close();
    },
  };
  return env;
}

function transport() {
  const sent = [];
  return { sent, send(type, payload) { sent.push({ type, payload }); } };
}

function silentLogger() {
  return { info() {}, warn() {}, error() {} };
}

function recordingWarnLogger() {
  const warns = [];
  return { warns, info() {}, warn(...args) { warns.push(String(args[0])); }, error() {} };
}

async function settle(win) {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => win.requestAnimationFrame(resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

function snapshotOf(t) {
  const msg = t.sent.find((entry) => entry.type === STREAM.SNAPSHOT);
  assert.ok(msg, 'snapshot emitted');
  return msg.payload;
}

function mutationsOf(t) {
  return t.sent
    .filter((entry) => entry.type === STREAM.MUTATIONS)
    .flatMap((entry) => entry.payload.mutations || []);
}

// Per element, in preorder: namespace, localName and the index of its parent
// element in the same list (-1 for the root's children).
function elementSignature(root, includeRoot) {
  const els = (includeRoot ? [root] : []).concat(Array.from(root.querySelectorAll('*')));
  return els.map((el) => el.namespaceURI + '|' + el.localName + '@' + els.indexOf(el.parentElement));
}

function preorderElements(root, includeRoot) {
  return (includeRoot ? [root] : []).concat(Array.from(root.querySelectorAll('*')));
}

// DOM-API element builder: the only way to create these structures, since the
// HTML parser itself would rewrite them.
function h(d, tag, ...kids) {
  const el = d.createElement(tag);
  for (const kid of kids) el.appendChild(typeof kid === 'string' ? d.createTextNode(kid) : kid);
  return el;
}

function withId(el, id) {
  el.id = id;
  return el;
}

// The 11 CONTEXT fixtures plus valid nested tables (which must stay as they are).
const FIXTURES = {
  'nested button followed by a sibling column': (d) => h(d, 'main',
    h(d, 'div', h(d, 'button', h(d, 'div', h(d, 'button', 'inner')), 'tail')),
    h(d, 'aside', 'side')),
  'nested a': (d) => h(d, 'div', h(d, 'a', h(d, 'div', h(d, 'a', 'x'))), h(d, 'span', 'after')),
  'form in form': (d) => h(d, 'div', h(d, 'form', h(d, 'form', h(d, 'input')), h(d, 'span'))),
  'p > div': (d) => h(d, 'div', h(d, 'p', h(d, 'div', 'x'), h(d, 'span', 'y'))),
  'h2 > h3': (d) => h(d, 'div', h(d, 'h2', h(d, 'h3', 'x'), h(d, 'span'))),
  'li > div > li': (d) => h(d, 'ul', h(d, 'li', h(d, 'div', h(d, 'li', 'x')), h(d, 'span'))),
  'table > tr without tbody': (d) => h(d, 'div', h(d, 'table', h(d, 'tr', h(d, 'td', 'x')))),
  'td directly in tbody': (d) => h(d, 'div', h(d, 'table', h(d, 'tbody', h(d, 'td', 'x')))),
  'div > tr': (d) => h(d, 'div', h(d, 'div', h(d, 'tr', h(d, 'td', 'x')))),
  'void element with children': (d) => h(d, 'div', h(d, 'img', h(d, 'span', 'x')), h(d, 'b')),
  'select with rich content': (d) => h(d, 'div', h(d, 'select', h(d, 'option', h(d, 'span', 'x'))), h(d, 'i')),
  'valid nested tables': (d) => h(d, 'div', h(d, 'table', h(d, 'tbody', h(d, 'tr', h(d, 'td',
    h(d, 'table', h(d, 'tbody', h(d, 'tr', h(d, 'td', 'x')))))))))
};

// div#layout > nav, main#main > div#primary > button#outer > div.card >
// (span, button#inner, span), aside#sidebar. Reparsing the HTML of this tree
// closes #outer at #inner, then closes #primary, #main and #layout early, so
// #sidebar ends up outside <main> (the x.com "Who to follow" failure).
function nestedButtonCard(d, suffix) {
  const card = h(d, 'div', h(d, 'span', 'Who to follow'), withId(h(d, 'button', 'Follow'), 'inner' + suffix), h(d, 'span', 'more'));
  card.className = 'card';
  return withId(h(d, 'button', card), 'outer' + suffix);
}

function buildLayout(d) {
  const primary = withId(h(d, 'div', nestedButtonCard(d, '')), 'primary');
  const main = withId(h(d, 'main', primary, withId(h(d, 'aside', 'Sidebar'), 'sidebar')), 'main');
  return withId(h(d, 'div', h(d, 'nav', 'Nav'), main), 'layout');
}

// --- restoreParserSafePlaceholders unit tests -------------------------------------

function parseBody(html) {
  return new JSDOM('<!doctype html><html><body>' + html + '</body></html>').window.document;
}

test('restore turns allowlisted placeholders back into their tags with attributes, children and position', async () => {
  const restore = await loadRestore();
  const doc = parseBody('<div id="wrap"><i>before</i><ps-node data-ps-tag="button" id="b" class="c" aria-label="Go"><span>label</span></ps-node><i>after</i></div>');
  restore(doc.body);
  const wrap = doc.getElementById('wrap');
  assert.deepEqual(Array.from(wrap.children).map((el) => el.localName), ['i', 'button', 'i']);
  const button = doc.getElementById('b');
  assert.equal(button.localName, 'button');
  assert.equal(button.getAttribute('class'), 'c');
  assert.equal(button.getAttribute('aria-label'), 'Go');
  assert.equal(button.hasAttribute('data-ps-tag'), false, 'the placeholder attribute is not copied');
  assert.equal(button.innerHTML, '<span>label</span>');
});

test('restore handles nested placeholders', async () => {
  const restore = await loadRestore();
  const doc = parseBody('<ps-node data-ps-tag="a" id="outer"><div><ps-node data-ps-tag="a" id="inner">x</ps-node></div></ps-node>');
  restore(doc.body);
  const inner = doc.getElementById('inner');
  assert.equal(inner.localName, 'a');
  assert.equal(inner.parentElement.parentElement.id, 'outer');
  assert.equal(doc.getElementById('outer').localName, 'a');
  assert.equal(doc.querySelectorAll('ps-node').length, 0);
});

test('restore never creates script, iframe, object, embed, style, link, meta, base, html, head, body or frameset', async () => {
  const restore = await loadRestore();
  const hostile = ['script', 'iframe', 'object', 'embed', 'style', 'link', 'meta', 'base', 'html', 'head', 'body', 'frameset'];
  const doc = parseBody(hostile.map((tag) => '<ps-node data-ps-tag="' + tag + '" id="h-' + tag + '">x</ps-node>').join(''));
  const restored = restore(doc.body);
  assert.equal(restored, 0);
  for (const tag of hostile) {
    const el = doc.getElementById('h-' + tag);
    assert.equal(el.localName, 'ps-node', tag + ' stays a generic placeholder');
  }
  assert.equal(doc.body.querySelectorAll('script, iframe, object, embed, style, link, meta, base').length, 0);
});

test('restore leaves a ps-node without data-ps-tag untouched', async () => {
  const restore = await loadRestore();
  const doc = parseBody('<ps-node id="page-owned" title="t">x</ps-node>');
  const before = doc.getElementById('page-owned');
  assert.equal(restore(doc.body), 0);
  assert.equal(doc.getElementById('page-owned'), before);
  assert.equal(before.localName, 'ps-node');
});

test('restore returns the number of placeholders it restored', async () => {
  const restore = await loadRestore();
  const doc = parseBody('<ps-node data-ps-tag="p">a</ps-node><ps-node data-ps-tag=" TR ">b</ps-node><ps-node data-ps-tag="script">c</ps-node><ps-node data-ps-tag="li">d</ps-node>');
  assert.equal(restore(doc.body), 3, 'p, tr (trimmed, lowercased) and li; never script');
  assert.equal(restore({}), 0, 'a root without querySelectorAll restores nothing');
});

test('restore gates src and srcset of restored assets through filterUrl before setting them', async () => {
  const restore = await loadRestore();
  const dom = new JSDOM('<!doctype html><html><body>'
    + '<ps-node data-ps-tag="img" id="i" alt="pic" src="https://blocked.test/a.png" srcset="https://blocked.test/a.png 1x"><b>child</b></ps-node>'
    + '<ps-node data-ps-tag="img" id="ok" src="https://cdn.test/ok.png"><b>child</b></ps-node>'
    + '</body></html>');
  const doc = dom.window.document;
  const calls = [];
  const proto = dom.window.Element.prototype;
  const nativeSetAttribute = proto.setAttribute;
  proto.setAttribute = function (name, value) {
    calls.push([this.localName, String(name), String(value)]);
    return nativeSetAttribute.call(this, name, value);
  };
  const filtered = [];
  try {
    restore(doc.body, {
      filterUrl(tag, attr, value) {
        filtered.push([tag, attr]);
        return value.indexOf('blocked.test') !== -1 ? null : value;
      },
    });
  } finally {
    proto.setAttribute = nativeSetAttribute;
  }
  const img = doc.getElementById('i');
  assert.equal(img.localName, 'img');
  assert.equal(img.hasAttribute('src'), false);
  assert.equal(img.hasAttribute('srcset'), false);
  assert.equal(img.getAttribute('alt'), 'pic', 'other attributes still copy');
  assert.equal(calls.some((call) => call[0] === 'img' && call[2].indexOf('blocked.test') !== -1), false,
    'a blocked URL is never set on a restored element');
  assert.equal(doc.getElementById('ok').getAttribute('src'), 'https://cdn.test/ok.png', 'an allowed URL is set');
  assert.ok(filtered.some((entry) => entry[0] === 'img' && entry[1] === 'src'));
  assert.ok(filtered.some((entry) => entry[0] === 'img' && entry[1] === 'srcset'));
});

// --- capture -> parse -> restore round trips ---------------------------------------

test('snapshot round trip: every parser-hostile fixture keeps its tag tree and nid pairing', async () => {
  const restore = await loadRestore();
  const env = setupEnv('');
  try {
    const d = env.document;
    for (const name of Object.keys(FIXTURES)) {
      d.body.appendChild(withId(h(d, 'section', FIXTURES[name](d)), 'fixture-' + Object.keys(FIXTURES).indexOf(name)));
    }
    // A page-owned placeholder must never be upgraded by the viewer.
    const pageOwned = d.createElement('ps-node');
    pageOwned.setAttribute('data-ps-tag', 'script');
    pageOwned.id = 'page-owned';
    pageOwned.textContent = 'alert(1)';
    d.body.appendChild(pageOwned);

    const t = transport();
    env.capture = createCapture({ transport: t, logger: silentLogger() });
    env.capture.start();
    await settle(env.window);
    const payload = snapshotOf(t);

    assert.ok(payload.html.includes('<ps-node data-ps-tag="button"'), 'the parser-safe pass ran');
    const pageOwnedTag = /<ps-node[^>]*\bid="page-owned"[^>]*>/.exec(payload.html);
    assert.ok(pageOwnedTag, 'the page-owned ps-node reaches the wire');
    assert.equal(pageOwnedTag[0].includes('data-ps-tag'), false, 'without its data-ps-tag attribute');

    const mirror = new JSDOM(buildSnapshotHtml(payload)).window.document;
    restore(mirror.body);
    const liveElements = preorderElements(d.body, false);
    const mirrorElements = preorderElements(mirror.body, false);
    for (const name of Object.keys(FIXTURES)) {
      const id = 'fixture-' + Object.keys(FIXTURES).indexOf(name);
      assert.deepEqual(
        elementSignature(mirror.getElementById(id), true),
        elementSignature(d.getElementById(id), true),
        name + ': the restored mirror keeps the live tag tree'
      );
    }
    assert.deepEqual(elementSignature(mirror.body, false), elementSignature(d.body, false));
    assert.equal(payload.nodeIds.length, mirrorElements.length, 'one nid per mirror element');
    for (let i = 0; i < liveElements.length; i += 1) {
      assert.equal(payload.nodeIds[i], env.capture.getNodeId(liveElements[i]),
        'nid ' + i + ' pairs with live ' + liveElements[i].localName);
    }
    assert.equal(mirror.getElementById('page-owned').localName, 'ps-node');
  } finally {
    env.teardown();
  }
});

test('add-op round trip: appended parser-hostile subtrees keep their tag tree and nids', async () => {
  const restore = await loadRestore();
  const env = setupEnv('<div id="container"></div>');
  try {
    const d = env.document;
    const t = transport();
    env.capture = createCapture({ transport: t, logger: silentLogger() });
    env.capture.start();
    await settle(env.window);

    const roots = Object.keys(FIXTURES).map((name) => ({ name, root: FIXTURES[name](d) }));
    roots.push({ name: 'fragment-root p holding a div', root: h(d, 'p', h(d, 'div', 'x')) });
    roots.push({ name: 'fragment-root tr holding a div and a td', root: h(d, 'tr', h(d, 'div', 'x'), h(d, 'td', 'y')) });
    roots.push({ name: 'fragment-root td (exempt)', root: h(d, 'td', h(d, 'b', 'x')) });
    const container = d.getElementById('container');
    for (const entry of roots) container.appendChild(entry.root);
    await settle(env.window);

    const adds = mutationsOf(t).filter((op) => op.op === DIFF_OP.ADD);
    assert.equal(adds.length, roots.length, 'one add op per appended root');
    for (const entry of roots) {
      const rootNid = env.capture.getNodeId(entry.root);
      const op = adds.find((candidate) => candidate.nodeIds[0] === rootNid);
      assert.ok(op, entry.name + ': add op found');
      const tpl = d.createElement('template');
      tpl.innerHTML = op.html;
      restore(tpl.content);
      assert.equal(tpl.content.children.length, 1, entry.name + ': a single root');
      assert.deepEqual(elementSignature(tpl.content.firstElementChild, true), elementSignature(entry.root, true),
        entry.name + ': the restored fragment keeps the live tag tree');
      assert.deepEqual(op.nodeIds, preorderElements(entry.root, true).map((el) => env.capture.getNodeId(el)),
        entry.name + ': nodeIds pair in preorder');
    }
  } finally {
    env.teardown();
  }
});

test('masking runs before the rename: a password input with children is renamed and still masked', async () => {
  const env = setupEnv('');
  try {
    const d = env.document;
    const input = d.createElement('input');
    input.setAttribute('type', 'password');
    input.setAttribute('value', 'secret');
    input.value = 'secret';
    input.appendChild(d.createTextNode('child'));
    d.body.appendChild(h(d, 'div', input));
    const t = transport();
    env.capture = createCapture({ transport: t, logger: silentLogger() });
    env.capture.start();
    const payload = snapshotOf(t);
    assert.ok(payload.html.includes('data-ps-tag="input"'), 'the input with a child is renamed');
    assert.equal(payload.html.includes('secret'), false, 'the password value never reaches the wire');
  } finally {
    env.teardown();
  }
});

// --- viewer wiring (loopback) ------------------------------------------------------

function createLoopbackTransport() {
  const toViewer = new Set();
  const toHost = new Set();
  function fanOut(handlers, type, payload) {
    queueMicrotask(() => { handlers.forEach((handler) => handler(type, payload)); });
  }
  return {
    captureTransport: { send(type, payload) { fanOut(toViewer, type, payload); } },
    viewerTransport: {
      send(type, payload) { fanOut(toHost, type, payload); },
      onMessage(handler) { toViewer.add(handler); return () => { toViewer.delete(handler); }; },
    },
    onControl(handler) { toHost.add(handler); return () => { toHost.delete(handler); }; },
  };
}

async function waitForStreaming(frame) {
  for (let i = 0; i < 200; i += 1) {
    if (frame.style.display !== 'none') return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('viewer never reached streaming');
}

// jsdom never parses srcdoc, so the test performs the browser's parse step.
function glueMirror(frame) {
  const cd = frame.contentDocument;
  cd.open();
  cd.write(frame.getAttribute('srcdoc'));
  cd.close();
  frame.dispatchEvent(new frame.ownerDocument.defaultView.Event('load'));
  return cd;
}

function parentChain(el) {
  const chain = [];
  for (let node = el; node && node.localName !== 'body'; node = node.parentElement) {
    chain.push(node.localName + (node.id ? '#' + node.id : ''));
  }
  return chain;
}

test('loopback viewer restores a nested-button page, pairs attr ops with the right nodes, and mirrors a nested add op', async () => {
  const env = setupEnv('<div id="source-pane"></div><div id="mirror-container"></div>');
  try {
    const d = env.document;
    d.getElementById('source-pane').appendChild(buildLayout(d));
    const wire = createLoopbackTransport();
    const viewerLogger = recordingWarnLogger();
    env.viewer = createViewer({
      container: d.getElementById('mirror-container'),
      transport: wire.viewerTransport,
      logger: viewerLogger,
    });
    env.capture = createCapture({
      transport: wire.captureTransport,
      logger: silentLogger(),
      skipElement(el) { return !!(el.getAttribute && el.getAttribute('data-phantomstream-ui')); },
    });
    wire.onControl((type) => { if (type === CONTROL.START) env.capture.start(); });
    env.capture.start();
    await settle(env.window);
    const frame = d.getElementById('mirror-container').querySelector('iframe');
    await waitForStreaming(frame);
    // jsdom fires the viewer's first load on the empty about:blank document
    // (it never parses srcdoc), which pairs 0 elements against the sidecar.
    // Real browsers fire load only after the srcdoc parse, so only warns after
    // the glue below count.
    const warnsBeforeGlue = viewerLogger.warns.length;
    const cd = glueMirror(frame);

    const inner = cd.getElementById('inner');
    assert.equal(inner.localName, 'button');
    assert.deepEqual(parentChain(inner), ['button#inner', 'div', 'button#outer', 'div#primary', 'main#main', 'div#layout', 'div#source-pane']);
    assert.equal(cd.getElementById('sidebar').parentElement.id, 'main', 'the sidebar column stays inside <main>');

    d.getElementById('inner').setAttribute('data-probe', 'inner');
    d.getElementById('sidebar').setAttribute('data-probe', 'sidebar');
    await settle(env.window);
    assert.deepEqual(Array.from(cd.querySelectorAll('[data-probe]')).map((el) => el.id + '=' + el.getAttribute('data-probe')),
      ['inner=inner', 'sidebar=sidebar'], 'attr ops land on exactly the paired nodes');

    d.getElementById('primary').appendChild(nestedButtonCard(d, '-2'));
    await settle(env.window);
    assert.deepEqual(parentChain(cd.getElementById('inner-2')),
      ['button#inner-2', 'div', 'button#outer-2', 'div#primary', 'main#main', 'div#layout', 'div#source-pane'],
      'the nested-button add op keeps its structure');

    assert.deepEqual(viewerLogger.warns.slice(warnsBeforeGlue).filter((w) => w.indexOf('identity sidecar mismatch') !== -1), [],
      'the parsed mirror pairs exactly with the nodeIds sidecar');
  } finally {
    env.teardown();
  }
});

function manualTransport() {
  const handlers = new Set();
  return {
    transport: {
      send() {},
      onMessage(handler) { handlers.add(handler); return () => handlers.delete(handler); },
    },
    emit(type, payload) { for (const handler of handlers) handler(type, payload || {}); },
  };
}

test('add ops under SVG parents keep the SVG namespace, and an HTML breakout still lands', () => {
  const env = setupEnv('<div id="viewer" style="width:800px;height:600px"></div>');
  try {
    const wire = manualTransport();
    env.viewer = createViewer({ container: env.document.getElementById('viewer'), transport: wire.transport, logger: silentLogger() });
    wire.emit(STREAM.SNAPSHOT, {
      html: '<svg id="s"><defs id="d"></defs><g id="g"></g></svg>',
      nodeIds: ['svg-nid', 'defs-nid', 'g-nid'],
      shadowRoots: [], frames: [], stylesheets: [], inlineStyles: [], htmlAttrs: {}, bodyAttrs: {},
      truncated: false, missingDescendants: 0, scrollX: 0, scrollY: 0,
      viewportWidth: 800, viewportHeight: 600, pageWidth: 800, pageHeight: 600,
      url: 'https://fixture.test/', title: 'svg', streamSessionId: 'stream-svg', snapshotId: 1,
    });
    const cd = glueMirror(env.document.querySelector('#viewer iframe'));
    wire.emit(STREAM.MUTATIONS, {
      streamSessionId: 'stream-svg',
      snapshotId: 1,
      mutations: [
        { op: DIFF_OP.ADD, parentNid: 'defs-nid', html: '<clipPath id="c"><rect width="1" height="1"></rect></clipPath>', nodeIds: ['clip-nid', 'rect-nid'] },
        { op: DIFF_OP.ADD, parentNid: 'g-nid', html: '<div id="breakout">x</div>', nodeIds: ['div-nid'] },
      ],
    });
    const clip = cd.getElementById('c');
    assert.ok(clip, 'the clipPath add op landed');
    assert.equal(clip.namespaceURI, SVG_NS);
    assert.equal(clip.localName, 'clipPath');
    assert.equal(clip.parentElement.id, 'd');
    assert.equal(clip.firstElementChild.namespaceURI, SVG_NS, 'descendants keep the SVG namespace too');
    const breakout = cd.getElementById('breakout');
    assert.ok(breakout, 'an HTML breakout under an SVG parent is not dropped');
    assert.equal(breakout.namespaceURI, 'http://www.w3.org/1999/xhtml');
    assert.equal(breakout.parentElement.id, 'g');
  } finally {
    env.teardown();
  }
});

// --- inject bundle -----------------------------------------------------------------

test('inject bundle round trip: the nested-button page restores to the live structure', async () => {
  const restore = await loadRestore();
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    pretendToBeVisual: true,
    runScripts: 'outside-only',
    url: 'https://fixture.test/',
    virtualConsole: new VirtualConsole(),
  });
  const sent = [];
  try {
    const d = dom.window.document;
    d.body.appendChild(buildLayout(d));
    dom.window.__phantomStreamBridge = (message) => {
      sent.push(message);
      return { ok: true };
    };
    dom.window.eval(getPlaywrightInjectSource());
    await settle(dom.window);
    const snapshotMessage = sent.find((entry) => entry.type === STREAM.SNAPSHOT);
    assert.ok(snapshotMessage, 'the bundle emits a snapshot');
    const payload = snapshotMessage.payload;
    assert.ok(payload.html.includes('<ps-node data-ps-tag="button"'), 'the bundle runs the parser-safe pass');
    const mirror = new JSDOM(buildSnapshotHtml(payload)).window.document;
    restore(mirror.body);
    assert.deepEqual(elementSignature(mirror.body, false), elementSignature(d.body, false));
    const liveElements = preorderElements(d.body, false);
    // Array.from: the bundle's arrays come from the jsdom realm.
    assert.deepEqual(Array.from(payload.nodeIds), liveElements.map((el) => dom.window.__phantomStreamGetNodeId(el)));
  } finally {
    try {
      if (dom.window.__phantomStreamStop) dom.window.__phantomStreamStop();
    } catch (e) {}
    dom.window.close();
  }
});

// --- static wiring pins -------------------------------------------------------------

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

function rendererCode(file) {
  return stripComments(readFileSync(new URL('../src/renderer/' + file, import.meta.url), 'utf8'));
}

test('the restore runs at every renderer parse site, right before sanitizeFragment', () => {
  const sites = { 'index.js': 4, 'diff.js': 2 };
  for (const file of Object.keys(sites)) {
    const code = rendererCode(file);
    const calls = Array.from(code.matchAll(/restoreParserSafePlaceholders\(([^,)]+)/g));
    assert.equal(calls.length, sites[file], file + ' calls restoreParserSafePlaceholders( at every parse site');
    for (const call of calls) {
      const argument = call[1].trim();
      const rest = code.slice(call.index + call[0].length);
      const next = /sanitizeFragment\(([^,)]+)/.exec(rest);
      assert.ok(next, file + ': a sanitizeFragment( call follows the restore of ' + argument);
      assert.equal(next[1].trim(), argument, file + ': the next sanitizeFragment( scrubs the restored ' + argument);
    }
  }
  const parserSafe = rendererCode('parser-safe.js');
  assert.equal(/\.innerHTML\s*=/.test(parserSafe), false, 'parser-safe.js has no innerHTML sink');
});
