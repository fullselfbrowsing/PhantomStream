// Static parity gate for the hand-maintained Playwright/CDP/bookmarklet inject
// bundle (src/adapters/playwright-inject.js), a verbatim port of the capture
// core with NO build step to regenerate it. When the module's capture-core
// behavior changes, the bundle must track it or adapter-driven sessions
// silently diverge. These cheap substring gates fail loudly on the capture-core
// invariants that have actually drifted before:
//   - select selection identity (selectedIndexes), and
//   - CSSOM snapshot-budget pruning (styleSources), which was missing from the
//     bundle and could blow the relay per-message cap on the adapter path.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BODY_NID, PARSER_SAFE_TAG, PARSER_SAFE_TAG_ATTR } from '../src/protocol/messages.js';
import { SNAPSHOT_BUDGET_FRACTION } from '../src/protocol/constants.js';

const MODULE = readFileSync('src/capture/index.js', 'utf8');
const INJECT = readFileSync('src/adapters/playwright-inject.js', 'utf8');

// Must appear VERBATIM in BOTH the module and the bundle.
const REQUIRED = [
  // select selection identity (PR #2): index-addressed, filter-safe
  'function selectedOptionIndexes',
  'function selectHasFilteredOptions',
  'diff.selectedIndexes = selectedOptionIndexes(control)',
  // CSSOM snapshot-budget pruning of styleSources (commit c241282): an oversized
  // stylesheet must not push the snapshot past the relay per-message cap
  'next.styleSources = next.styleSources.slice()',
  'next.styleSources.pop()',
  'if (Array.isArray(next.styleSources)) next.styleSources = []',
];

test('inject bundle mirrors module capture-core invariants (select selection + CSSOM budget)', () => {
  for (const needle of REQUIRED) {
    assert.ok(
      MODULE.includes(needle),
      `module src/capture/index.js must contain: ${needle}`
    );
    assert.ok(
      INJECT.includes(needle),
      `inject bundle src/adapters/playwright-inject.js must mirror: ${needle}`
    );
  }
});

// Reserved body identity (quick task 261127-u5c): direct <body> children and
// <body> attribute changes stream on BODY_NID. Before this fix both the module
// and the bundle dropped them silently, so a bundle that lags the module would
// reintroduce the drop for Playwright, CDP, and bookmarklet sessions only.
const BODY_NID_REQUIRED = [
  'function mutationTargetNid(target)',
  'if (target && target === document.body) return BODY_NID;',
  'var parentNid = mutationTargetNid(m.target);',
  'var targetNid = mutationTargetNid(m.target);',
  "if (targetNid === BODY_NID && attrNameLower === 'style') continue;",
];

// The two main snapshot literals (budgetInput and snapshotPayload) each carry
// the key exactly once, so the count is a tripwire for a missing or doubled key.
const SNAPSHOT_BODY_NID_KEY = 'bodyNid: BODY_NID,';

function countOccurrences(source, needle) {
  return source.split(needle).length - 1;
}

test('inject bundle mirrors the reserved body identity (BODY_NID)', () => {
  for (const needle of BODY_NID_REQUIRED) {
    assert.ok(
      MODULE.includes(needle),
      `module src/capture/index.js must contain: ${needle}`
    );
    assert.ok(
      INJECT.includes(needle),
      `inject bundle src/adapters/playwright-inject.js must mirror: ${needle}`
    );
  }

  assert.equal(
    countOccurrences(MODULE, SNAPSHOT_BODY_NID_KEY),
    2,
    'module stamps bodyNid on exactly the budgetInput and snapshotPayload literals'
  );
  assert.equal(
    countOccurrences(INJECT, SNAPSHOT_BODY_NID_KEY),
    2,
    'inject bundle stamps bodyNid on exactly the budgetInput and snapshotPayload literals'
  );

  // The bundle is a classic script with protocol constants inlined, so the
  // reserved value itself must match the protocol module.
  const inlineConstant = 'var BODY_NID = ' + JSON.stringify(BODY_NID) + ';';
  assert.ok(
    INJECT.includes(inlineConstant),
    `inject bundle must inline the protocol value: ${inlineConstant}`
  );
});

// Remove /* ... */ block comments first, then // line comments (the regex
// pair from tests/security-chokepoint-purity.test.js), so count tripwires see
// only executable source: a comment that names a call can never break them.
// The line-comment regex also cuts at a `//` inside a string literal, so keep
// URL-like string constants (namespace URIs) on their own lines.
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

const MODULE_CODE = stripComments(MODULE);
const INJECT_CODE = stripComments(INJECT);

// Quick task 261202-jwf Fix 1: CSSOM mode sends only the style sources that
// changed. Fingerprints are seeded from every emitted snapshot, a cheap
// per-scope signature gates the per-flush reconcile, a full re-collect runs
// at most every STYLE_FULL_RECONCILE_MS, pruned snapshot sources heal in the
// next flush, and an unregistered owner reconciles its own scope. A bundle
// that lags the module would bring back the per-frame resend flood (86% of a
// real recording) for Playwright, CDP and bookmarklet sessions only.
const STYLE_DEDUPE_REQUIRED = [
  'var STYLE_FULL_RECONCILE_MS = 2000;',
  'function styleSourceFingerprint(source)',
  'function forEachEmittedStyleScope(payload, visit)',
  'function seedStyleSourceFingerprints(payload)',
  'function healPrunedStyleScopes(payload)',
  'function styleScopeSignature(doc, root)',
  'function resolveStyleScopeForOwner(owner)',
  'if (styleSourceFingerprints.get(sourceId) === fingerprint) return;',
  'if (!styleSourceFingerprints.has(sourceId)) return;',
];

test('inject bundle mirrors CSSOM style-source dedupe (quick task 261202-jwf Fix 1)', () => {
  for (const needle of STYLE_DEDUPE_REQUIRED) {
    assert.ok(
      MODULE.includes(needle),
      `module src/capture/index.js must contain: ${needle}`
    );
    assert.ok(
      INJECT.includes(needle),
      `inject bundle src/adapters/playwright-inject.js must mirror: ${needle}`
    );
  }

  // Definition + start() + sendCssomFreshSnapshot(): every emitted snapshot
  // seeds the fingerprints and heals pruned scopes, and nothing else does.
  for (const call of ['seedStyleSourceFingerprints(', 'healPrunedStyleScopes(']) {
    assert.equal(
      countOccurrences(MODULE_CODE, call),
      3,
      `module calls ${call} exactly at its definition, start() and sendCssomFreshSnapshot()`
    );
    assert.equal(
      countOccurrences(INJECT_CODE, call),
      3,
      `inject bundle calls ${call} exactly at its definition, start() and sendCssomFreshSnapshot()`
    );
  }
});

// Quick task 261202-jwf Fix 2: createCapture({ messageLimitBytes,
// snapshotBudgetBytes }) sizes every budget pass per instance. The module
// constants stay imported as the DEFAULTS, but no budget comparison may read
// them directly any more, or a local recorder's larger budget would be
// silently ignored on that path (in the module or only in the bundle).
const BUDGET_OPTIONS_REQUIRED = [
  'function positiveFiniteOption(value)',
  'Math.floor(messageLimitBytes * SNAPSHOT_BUDGET_FRACTION)',
  'snapshotBudgetBytes = Math.min(snapshotBudgetBytes, messageLimitBytes)',
];

const MODULE_CONSTANT_COMPARISON = /[<>]=?\s*(?:SNAPSHOT_BUDGET_BYTES|RELAY_PER_MESSAGE_LIMIT_BYTES)\b/;

test('inject bundle mirrors the per-instance budget options (quick task 261202-jwf Fix 2)', () => {
  for (const needle of BUDGET_OPTIONS_REQUIRED) {
    assert.ok(
      MODULE.includes(needle),
      `module src/capture/index.js must contain: ${needle}`
    );
    assert.ok(
      INJECT.includes(needle),
      `inject bundle src/adapters/playwright-inject.js must mirror: ${needle}`
    );
  }

  // The bundle inlines protocol constants, so the fraction must match.
  const inlineFraction = 'var SNAPSHOT_BUDGET_FRACTION = ' + SNAPSHOT_BUDGET_FRACTION + ';';
  assert.ok(
    INJECT.includes(inlineFraction),
    `inject bundle must inline the protocol value: ${inlineFraction}`
  );

  assert.equal(
    MODULE_CONSTANT_COMPARISON.test(MODULE_CODE),
    false,
    'module budget passes compare against snapshotBudgetBytes / messageLimitBytes, never the module constants'
  );
  assert.equal(
    MODULE_CONSTANT_COMPARISON.test(INJECT_CODE),
    false,
    'inject bundle budget passes compare against snapshotBudgetBytes / messageLimitBytes, never the module constants'
  );
});

// Quick task 261202-jwf Fix 3: parser-safe serialization. Capture renames
// elements whose nesting HTML text cannot express to <ps-node data-ps-tag>
// placeholders at every serialization site, after the last sanitizeForWire.
// A bundle without the pass would ship restructured, misaligned snapshots for
// Playwright, CDP and bookmarklet sessions only.
const PARSER_SAFE_REQUIRED = [
  'function neutralizeParserHostileNesting(root, cloneToNid, options)',
  "neutralizeParserHostileNesting(clone, cloneToNid, { rootContext: 'container' });",
  "neutralizeParserHostileNesting(container, cloneToNid, { rootContext: 'container' });",
  "neutralizeParserHostileNesting(bodyClone, cloneToNid, { rootContext: 'container' });",
  "wireClone = neutralizeParserHostileNesting(wireClone, cloneToNid, { rootContext: 'fragment' });",
];

test('inject bundle mirrors parser-safe serialization (quick task 261202-jwf Fix 3)', () => {
  for (const needle of PARSER_SAFE_REQUIRED) {
    assert.ok(
      MODULE.includes(needle),
      `module src/capture/index.js must contain: ${needle}`
    );
    assert.ok(
      INJECT.includes(needle),
      `inject bundle src/adapters/playwright-inject.js must mirror: ${needle}`
    );
  }

  // Definition + serializeDOM + serializeOpenShadowRoot + serializeFrameDocument
  // + processAddedNode (which also serves subtree-fetch responses).
  assert.equal(
    countOccurrences(MODULE_CODE, 'neutralizeParserHostileNesting('),
    5,
    'module defines neutralizeParserHostileNesting and calls it at the four serialization sites'
  );
  assert.equal(
    countOccurrences(INJECT_CODE, 'neutralizeParserHostileNesting('),
    5,
    'inject bundle defines neutralizeParserHostileNesting and calls it at the four serialization sites'
  );

  // The bundle inlines protocol constants, so the wire values must match.
  for (const inline of [
    'var PARSER_SAFE_TAG = ' + JSON.stringify(PARSER_SAFE_TAG) + ';',
    'var PARSER_SAFE_TAG_ATTR = ' + JSON.stringify(PARSER_SAFE_TAG_ATTR) + ';',
  ]) {
    assert.ok(INJECT.includes(inline), `inject bundle must inline the protocol value: ${inline}`);
  }
});
