---
phase: quick-261202-jwf-playback-fidelity-send-only-changed-styl
plan: 01
status: complete
subsystem: capture, renderer, protocol, inject bundle
tags: [cssom, style-sources, budgets, parser-safe, playback-fidelity, recorder]
requires:
  - 0.3.0 record and playback (quick task 261127-v9q)
provides:
  - CSSOM style-source dedupe (fingerprints, scope signatures, pruned-snapshot healing, owner-scope reconcile)
  - cascade-order style-source install in the viewer (data-ps-style-order)
  - createCapture messageLimitBytes / snapshotBudgetBytes options, forwarded by the Playwright adapter
  - parser-safe serialization (PARSER_SAFE_TAG / PARSER_SAFE_TAG_ATTR, capture rename pass, renderer restore, SVG/MathML add-op wrapper)
affects:
  - FSB recordings (style-source volume, snapshot budgets, structure of x.com / YouTube style pages)
tech-stack:
  added: []
  patterns:
    - fingerprint dedupe seeded from the emitted payload
    - cheap signature gate plus a time-boxed full re-check inside flushes (no new timer)
    - structural rename to placeholders after the last sanitizeForWire, restore before sanitizeFragment
key-files:
  created:
    - src/renderer/parser-safe.js
    - tests/capture-budget-options.test.js
    - tests/parser-safe.test.js
    - tests/playwright-parser-safe.test.js
  modified:
    - src/protocol/messages.js
    - src/capture/index.js
    - src/capture/README.md
    - src/adapters/playwright-inject.js
    - src/adapters/playwright.js
    - src/renderer/index.js
    - src/renderer/diff.js
    - src/renderer/README.md
    - docs/SECURITY.md
    - CHANGELOG.md
    - tests/capture-cssom-mode.test.js
    - tests/renderer-cssom-mode.test.js
    - tests/playwright-cssom-mode.test.js
    - tests/inject-value-parity.test.js
    - tests/security-chokepoint-purity.test.js
decisions:
  - "The parser-safe rename sets data-ps-tag FIRST and never copies a page-owned data-ps-tag from the renamed element, so a page attribute cannot override the real tag."
  - "restoreUrlFilter also gates data-ps-currentsrc on restored img/input/source/track, because the asset gate promotes it to src before gating, which in a live document could start a blocked fetch; a throwing filter fails closed."
  - "No D29 ledger entry: the differential oracle stayed 52/52 with no undeclared divergence (no oracle fixture holds parser-hostile nesting)."
metrics:
  duration: 37 min
  completed: 2026-12-02
  tasks: 3
  commits: 3
  files: 19
  tests: "788/788 (756 baseline + 32 new); oracle 52/52; npm run package:check green"
---

# Quick task 261202-jwf: playback fidelity fixes (ships in 0.3.0) Summary

CSSOM capture now sends a stylesheet only when it changes: fingerprints are seeded from each emitted snapshot, a cheap per-scope signature gates the per-flush reconcile, and a full re-check runs at most every 2 s. Pruned snapshot sources are sent in the next flush, and the viewer keeps cascade order. `createCapture({ messageLimitBytes, snapshotBudgetBytes })` lets local recorders keep every stylesheet. Script-built nesting that HTML cannot express now round-trips through `ps-node` placeholders, with SVG and MathML add ops keeping their namespace. Every capture-side change is mirrored in the inject bundle and pinned by parity gates.

## Commits

| Task | Commit | Message |
|------|--------|---------|
| 1 | `9236ca6` | fix(cssom): send only style sources that changed and keep their cascade order |
| 2 | `0c7fc35` | feat(capture): snapshotBudgetBytes and messageLimitBytes options for local recorders |
| 3 | `3e98a5d` | fix(capture,renderer): parser-safe serialization for nesting HTML text cannot express |

All three are on `ps-playback-fixes` (base `a28f8bd`) and were not pushed. `git log a28f8bd..HEAD --format=%B | grep -ci co-authored-by` prints 0.

## Final verification

- `npm test`: **788 of 788** (756 baseline + 32 new). After Task 1 it was 765 (+9: 5 capture, 2 renderer, 1 Chromium, 1 parity). After Task 2 it was 773 (+8: 7 budget, 1 parity). After Task 3 it was 788 (+15: 13 jsdom parser-safe, 1 Chromium, 1 parity).
- Differential oracle: **52 of 52**, with no undeclared or stale entries. **No D29 ledger entry was needed.**
- `npm run types`: green after Task 2.
- `npm run package:check`: green after Task 3 (full suite, types, publint "All good!", attw, pack dry run, smoke). `src/renderer/parser-safe.js` and its `.d.ts` ship in the tarball.
- Chromium through the inject bundle: 10 DOM-mutating frames on an unchanged 3-style CSSOM page give **0** style-source ops (30 before the fix). One `insertRule` gives exactly **1**.
- jsdom (parse5) and Chromium round trips: all 11 CONTEXT fixtures plus valid nested tables keep their tag tree and aligned nodeIds, for snapshots and add ops, through the module and the inject bundle. A recorded nested-button page with a nested link replays in Chromium with the live structure, and the logs show no `identity sidecar mismatch`.
- diff.js and index.js still have exactly 2 innerHTML sinks each, and parser-safe.js has 0.
- The module/bundle divergence stayed at 58 diff hunks through all three tasks, so every capture-side change is mirrored verbatim.

## What was built

### Task 1: send only changed style sources (capture + bundle + renderer)
- `STYLE_FULL_RECONCILE_MS = 2000`, the closure state (`styleSourceFingerprints`, `styleScopeSignatures`, `styleSheetIdentities`, `nextStyleSheetIdentity` and `lastFullStyleReconcileAt`), and resets in `beginStreamSession`.
- `fnv1a32` and `styleSourceFingerprint`. `queueStyleSourceChange` skips held fingerprints and removes only held ids.
- `styleSheetIdentity` and `styleScopeSignature`. The signature reads the raw href, so it has no counter side effects. It is stored after every `queueStyleScopeReplacement`.
- `reconcileAdoptedStyleSheetsForScope(root, scope, forceFull)` uses the signature gate. `reconcileAllKnownStyleScopes` computes forceFull at most every 2000 ms.
- `resolveStyleScopeForOwner` handles an element or a sheet ownerNode through `getRootNode()`, and a constructable sheet through `adoptedStyleSheets`. `markStyleOwnerDirty` reconciles the resolved scope and falls back to a fresh snapshot only when no scope matches.
- `forEachEmittedStyleScope`, `seedStyleSourceFingerprints` and `healPrunedStyleScopes` run after the snapshot send in `start()` and `sendCssomFreshSnapshot()`.
- Renderer: `installOneStyleSource` stamps `data-ps-style-order`, replaces in place, and inserts a new source before the first direct child with a higher order (`nextStyleSourceByOrder`). `applyStyleSource` no longer removes the node first.

### Task 2: recording-sized budgets
- `positiveFiniteOption`, plus `messageLimitBytes` and `snapshotBudgetBytes` with the clamp, in `createCapture`. All 21 budget comparisons in each capture file use the instance values. The constants stay imported as defaults; there is a new `void SNAPSHOT_BUDGET_BYTES;` and a `SNAPSHOT_BUDGET_FRACTION` import.
- Bundle: `var SNAPSHOT_BUDGET_FRACTION = 0.8;` inlined, with the mirrored parsing and comparisons.
- `normalizeCaptureOptions` forwards `styleMode` first, then each valid numeric budget. The default is still `{}`.
- JSDoc typedef entries in both files, the README option rows with relay and FSB guidance, and the CHANGELOG bullet.

### Task 3: parser-safe serialization
- Protocol: `PARSER_SAFE_TAG = 'ps-node'` and `PARSER_SAFE_TAG_ATTR = 'data-ps-tag'`, documented in the BODY_NID style.
- Capture: module-level tag maps, and `neutralizeParserHostileNesting(root, cloneToNid, options)` implementing rules a-i with the plan's refinements: HTML namespace only, `container` and `fragment` contexts, the stray-part exemption for the fragment root, table cascades that stop at nested tables, and the list walk stopping at the SVG/MathML integration points. It runs at all four call sites after the last `sanitizeForWire`, and the subtree responses reuse `processAddedNode`. There is an inventory-comment note, and the code is mirrored verbatim in the bundle with the inlined constants.
- Renderer: `src/renderer/parser-safe.js` (`restoreParserSafePlaceholders` with the RESTORABLE allowlist and the `filterUrl` hook). `restoreUrlFilter` sits in index.js. Restores run before `sanitizeFragment` at the load handler, `installOneShadowRoot`, `indexFrameDocument` and `handleSubtreeResponse`.
- diff.js: `foreignParseContextTag`, the restore in `installShadowRootDirect`, and `parseAddOpNode(html, wrapTag)` as the single ADD sink with a breakout fallback.
- Purity pin: the ADD sink regex is now the `wrapTag ?` and `parseAddOpNode(m.html` pair, the counts are unchanged, and `'Parser-safe placeholders'` joins `requiredMarkers`. There is a SECURITY.md paragraph, the capture and renderer README sections, and the CHANGELOG bullet with an updated intro and Quality line.

## Deviations from Plan

### Auto-fixed issues

**1. [Rule 1 - Bug] Placeholder attribute order and a page-owned `data-ps-tag`**
- **Found during:** Task 3, in the snapshot round-trip test.
- **Issue:** The plan's order (copy every attribute, then set `data-ps-tag`) puts `data-ps-tag` after any `style` attribute in computed mode, so the wire never reads `<ps-node data-ps-tag="button"`, which the plan's own test expects. It also let a page-owned `data-ps-tag` on the renamed element be copied, though the later set overwrote it.
- **Fix:** Set `data-ps-tag` first, then copy every attribute except `data-ps-tag`. Applied in both files.
- **Commit:** `3e98a5d`

**2. [Rule 2 - Security] `restoreUrlFilter` also gates `data-ps-currentsrc`; a throwing filter fails closed**
- **Found during:** Task 3, while reviewing the live-document restore against `gateFragmentAssets`.
- **Issue:** For an `<img>` carrying the ASST-03 pin, `gateFragmentAssets` sets `src = data-ps-currentsrc` BEFORE gating it. In the live mirror, a restored img whose pinned URL points at a blocked origin could therefore start that fetch. This extends threat T-jwf-03.
- **Fix:** The restore passes `data-ps-currentsrc`, as well as `src` and `srcset`, on img, input, source and track through `filterUrl`. A filter that throws drops the attribute. This is documented in the renderer README and SECURITY.md.
- **Commit:** `3e98a5d`

**3. [Rule 3 - Blocking] Typedef wording in the bundle**
- **Found during:** Task 2, in the full suite.
- **Issue:** `tests/playwright-adapter.test.js` asserts that the inject artifact never contains `ignored`, the value of an unsupported option it passes. The new JSDoc said "anything else is ignored".
- **Fix:** Reworded to "any other value falls back to the default" in both capture files. The test was not changed.
- **Commit:** `0c7fc35`

### Small additions beyond the plan text
- `void SNAPSHOT_BUDGET_BYTES;` next to the existing void line, in both files. It marks the import that is now kept only as a default.
- The two option entries also go into the bundle's CaptureOptions typedef, as a documentation mirror.
- A Task 2 parity block. The plan named its contents; it is placed alongside the Fix 1 and Fix 3 blocks.

### Test-harness notes (no production effect)
- The loopback wiring test counts `identity sidecar mismatch` warns only after the srcdoc glue. jsdom fires the viewer's first load on the empty `about:blank` document (verified: `elements: 0, nodeIds: 12`). After the glue the pairing is exact.
- Two fixes to my own new tests: an `Array.from` around the bundle's jsdom-realm `nodeIds` before `deepEqual`, and a page-owned `ps-node` assertion that allows the computed `style` attribute.

## Known limitations (pre-existing, or listed as out of scope)
- If a snapshot drops a shadow or frame scope whole, that scope's style sources are still sent by the 2 s full re-check, now once per snapshot instead of on every flush. The viewer cannot resolve the scope and asks for a resync with `stale-style-scope`. The plan lists this under "Not in this plan".
- Fingerprints are stored when a change is queued. A style-source diff that `sendMutationDiffs` later drops over `messageLimitBytes` is not retried until it changes or a new snapshot arrives. Before, it was resent and dropped on every flush. Local recorders avoid this with the Task 2 options.
- Only snapshots seed fingerprints. When a scope is added later, through a shadow-root or frame diff, its sources are resent once at that scope's first re-collect.
- Truncation placeholders that budget passes create after the parser-safe pass can still nest inside a `<p>`. The plan lists this as out of scope.

## Known Stubs

None.

## Threat Flags

None. The only new surface is the restore URL gate, which is T-jwf-03 extended to `data-ps-currentsrc` (deviation 2).

## Self-Check: PASSED

- FOUND: src/renderer/parser-safe.js, tests/capture-budget-options.test.js, tests/parser-safe.test.js, tests/playwright-parser-safe.test.js, and every modified source file listed above.
- FOUND: commits `9236ca6`, `0c7fc35` and `3e98a5d` in `git log`.
- FOUND: `function neutralizeParserHostileNesting(root, cloneToNid, options)` once in each capture file; `function seedStyleSourceFingerprints(payload)` in the bundle; `export function restoreParserSafePlaceholders(root, options)`; `data-ps-style-order` in index.js; `function parseAddOpNode(` in diff.js.
