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
import { BODY_NID } from '../src/protocol/messages.js';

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
