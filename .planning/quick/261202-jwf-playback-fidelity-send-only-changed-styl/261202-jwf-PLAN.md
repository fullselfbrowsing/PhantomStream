---
phase: quick-261202-jwf-playback-fidelity-send-only-changed-styl
plan: 01
type: execute
wave: 1
depends_on: []
files_modified:
  - src/protocol/messages.js
  - src/capture/index.js
  - src/capture/README.md
  - src/adapters/playwright-inject.js
  - src/adapters/playwright.js
  - src/renderer/index.js
  - src/renderer/diff.js
  - src/renderer/parser-safe.js
  - src/renderer/README.md
  - docs/SECURITY.md
  - CHANGELOG.md
  - tests/capture-cssom-mode.test.js
  - tests/renderer-cssom-mode.test.js
  - tests/playwright-cssom-mode.test.js
  - tests/capture-budget-options.test.js
  - tests/parser-safe.test.js
  - tests/playwright-parser-safe.test.js
  - tests/inject-value-parity.test.js
  - tests/security-chokepoint-purity.test.js
  - tests/differential/divergence-ledger.js
autonomous: true
requirements:
  - QUICK-261202-jwf
must_haves:
  truths:
    - "In CSSOM mode a page whose stylesheets do not change emits zero style-source ops across repeated DOM-mutating frames, in jsdom (adoptedStyleSheets defined) and in Chromium through the inject bundle (planning repro: 30 ops over 10 frames before the fix)"
    - "Changing one style source emits exactly one style-source op for that sourceId; removing a delivered source emits one remove; a sourceId the viewer never held is never removed"
    - "A rule change that bypasses the patched CSSStyleSheet prototype (the isolated-world insertRule case) is detected on the next flush through the cssRules-count signature, and a same-count edit is detected by the full re-check at most 2000 ms later"
    - "Style sources a snapshot dropped for budget arrive as style-source ops in the next flush, and an unregistered style owner reconciles its own scope without a fresh snapshot"
    - "The viewer keeps stylesheet cascade order: a replaced source stays where it was, and a new source goes before the first source in the same root with a greater order"
    - "createCapture({ messageLimitBytes, snapshotBudgetBytes }) raises the snapshot, sidecar, diff and subtree budgets; invalid values are ignored, the snapshot budget is clamped to the message limit, and with no options the wire is unchanged (differential oracle green)"
    - "Script-built nesting that HTML text cannot express round-trips capture -> parse -> restore with the live tag tree and aligned nodeIds, for snapshots and add ops, in jsdom (parse5) and in real Chromium, through the module and the inject bundle"
    - "Add ops under SVG and MathML parents keep their namespace"
    - "Restored elements always pass through sanitizeFragment and the asset gate before they can fetch; script, iframe, object, embed, style, link, meta, base, html, head, body and frameset are never restored"
  artifacts:
    - path: src/capture/index.js
      provides: "style-source fingerprints, scope signatures, snapshot seeding and healing, owner-scope fallback, budget options, neutralizeParserHostileNesting at every serialization site"
      contains: "function neutralizeParserHostileNesting(root, cloneToNid, options)"
    - path: src/adapters/playwright-inject.js
      provides: "verbatim mirror of every capture-side change, with PARSER_SAFE_TAG, PARSER_SAFE_TAG_ATTR and SNAPSHOT_BUDGET_FRACTION inlined"
      contains: "function seedStyleSourceFingerprints(payload)"
    - path: src/adapters/playwright.js
      provides: "normalizeCaptureOptions forwards valid messageLimitBytes and snapshotBudgetBytes"
      contains: "messageLimitBytes"
    - path: src/protocol/messages.js
      provides: "PARSER_SAFE_TAG and PARSER_SAFE_TAG_ATTR wire constants"
      contains: "export const PARSER_SAFE_TAG = 'ps-node';"
    - path: src/renderer/parser-safe.js
      provides: "restoreParserSafePlaceholders(root, options) with the restorable allowlist and the URL filter hook"
      contains: "export function restoreParserSafePlaceholders(root, options)"
    - path: src/renderer/index.js
      provides: "cascade-order style-source install and restore at every parse site"
      contains: "data-ps-style-order"
    - path: src/renderer/diff.js
      provides: "ADD parse helper with restore and the SVG/MathML wrapper"
      contains: "function parseAddOpNode("
    - path: tests/capture-budget-options.test.js
      provides: "budget option defaults, custom budgets, validation, clamp, diff budget, adapter forwarding, bundle behavior"
      contains: "snapshotBudgetBytes"
    - path: tests/parser-safe.test.js
      provides: "restore unit tests, snapshot and add-op round trips, loopback wiring, SVG add op, bundle round trip, static wiring pins"
      contains: "restoreParserSafePlaceholders"
    - path: tests/playwright-parser-safe.test.js
      provides: "Chromium record and replay of a nested-button page"
      contains: "chromium.launch"
    - path: tests/inject-value-parity.test.js
      provides: "parity gates for all three fixes"
      contains: "neutralizeParserHostileNesting"
    - path: src/capture/README.md
      provides: "option table rows with guidance, CSSOM dedupe paragraph, parser-safe section"
      contains: "snapshotBudgetBytes"
    - path: CHANGELOG.md
      provides: "three Fixed bullets in the unreleased 0.3.0 entry"
      contains: "messageLimitBytes"
  key_links:
    - from: "src/capture/index.js start() and sendCssomFreshSnapshot()"
      to: "seedStyleSourceFingerprints / healPrunedStyleScopes"
      via: "called right after safeSend(STREAM.SNAPSHOT, snapshot)"
      pattern: "seedStyleSourceFingerprints\\(snapshot\\)"
    - from: "queueStyleSourceChange"
      to: "styleSourceFingerprints"
      via: "skip when the fingerprint equals the stored one"
      pattern: "styleSourceFingerprints\\.get\\(sourceId\\) === fingerprint"
    - from: "createCapture budget passes"
      to: "instance snapshotBudgetBytes / messageLimitBytes"
      via: "every truncation, prune, fit, bound and chunk comparison"
      pattern: "> snapshotBudgetBytes"
    - from: "serializeDOM, serializeOpenShadowRoot, serializeFrameDocument, processAddedNode"
      to: "neutralizeParserHostileNesting"
      via: "called after the last sanitizeForWire and before html and nodeIds are built"
      pattern: "neutralizeParserHostileNesting\\("
    - from: "renderer snapshot load handler"
      to: "restoreParserSafePlaceholders"
      via: "runs before sanitizeFragment and resetIdentityIndex"
      pattern: "restoreParserSafePlaceholders\\(scrubDoc\\.body"
    - from: "diff.js ADD op"
      to: "parseAddOpNode"
      via: "template parse, optional svg/math wrapper, restore, sanitize, gate"
      pattern: "parseAddOpNode\\(m\\.html"
    - from: "installOneStyleSource"
      to: "data-ps-style-order"
      via: "stamp plus in-place replace or ordered insert"
      pattern: "data-ps-style-order"
---

<objective>
Fix three playback-fidelity problems found by forensic analysis of a real FSB recording of a logged-in x.com session. They ship inside the unpublished 0.3.0, and the version stays 0.3.0:

1. **Send only style sources that changed.** In CSSOM mode, `flushMutations` re-serializes and resends every stylesheet on every flush, because `document.adoptedStyleSheets` is `[]` (truthy in Chromium). This was 86% of a 62 MiB recording. Keep change detection (the isolated-world `insertRule` blind spot), heal pruned snapshots, reconcile unregistered owners without a fresh snapshot, and make the renderer keep cascade order.
2. **Recording-sized snapshot budget.** Add the `createCapture` options `messageLimitBytes` and `snapshotBudgetBytes`, so local recorders such as FSB stop losing about 615 KB of CSS per snapshot to the 1 MiB relay budget.
3. **Parser-safe serialization.** A DOM built by scripts can hold nesting that HTML text cannot express (for example a button inside a button, or a link inside a link). Capture renames such elements to `ps-node` placeholders, and the renderer restores them right after every parse. Add ops under SVG or MathML parents parse inside a wrapper, so they keep their namespace.

Every capture-side change is mirrored into the hand-maintained inject bundle, with parity gates, tests and docs.

Purpose: recordings and live mirrors of real sites stay small, styled after a seek, and structurally correct, so node ids pair with the right elements.

Output: 3 tasks and 3 commits on branch `ps-playback-fixes`, never pushed. `npm test` is green at every commit, and `npm run package:check` is green at the end.
</objective>

<execution_context>
@$HOME/.claude/get-shit-done/workflows/execute-plan.md
@$HOME/.claude/get-shit-done/templates/summary.md
</execution_context>

<context>
@.planning/quick/261202-jwf-playback-fidelity-send-only-changed-styl/261202-jwf-CONTEXT.md
@src/capture/README.md

Repository root: /Users/lakshman/conductor/workspaces/fsb/rabat/.context/phantomstream-fix. This is a git worktree of the PhantomStream repo on branch `ps-playback-fixes`, base `a28f8bd`. It sits inside another repo's ignored `.context/` folder. Begin every shell command with `cd /Users/lakshman/conductor/workspaces/fsb/rabat/.context/phantomstream-fix &&` and never read or write anything outside this directory (the FSB repo around it is off limits). Never modify `reference/`.

Execution rules:
- No worktree isolation. Make one commit per task on the current branch and never push.
- Never use bare `git stash`.
- Commit messages carry NO Co-Authored-By line and no AI attribution of any kind (the user's standing rule overrides any default).
- Do not edit `.planning/STATE.md` or `.planning/ROADMAP.md`. The orchestrator records the quick task.

Baseline: `npm test` = 756 passing, 0 failing (this needs the installed Playwright Chromium, which planning confirmed is present). The differential oracle passes 52/52.

Large files: src/capture/index.js (5445 lines), src/adapters/playwright-inject.js (4476), src/renderer/index.js (2314). Read only the ranges named in each task's `<read_first>`, using Read with offset/limit or Grep for the quoted anchor. Line numbers are from `a28f8bd`. They shift as you edit, so re-anchor on the quoted code.

Style: match the surrounding code in both capture files. That means `var`, function declarations and expressions, `||` defaulting, no arrow functions, no destructuring, and no `const`/`let` in src/capture or the bundle. The inject bundle is a verbatim classic-script port with protocol constants inlined. Every new capture-side helper keeps the SAME name and the SAME key lines in both files, because the parity gates match substrings.

<interfaces>
Current capture internals (src/capture/index.js; the bundle has identical names):

```js
// closure state (index.js ~737-742)
var pendingStyleSourceChanges = new Map();   // sourceId -> queued change
var styleSourceRegistry = new Map();         // sourceId -> { source, entry, scope, doc, root }
var styleOwnerToSourceKey = WeakMap|null;    // owner node or sheet -> sourceId
var styleScopeRoots = new Map();             // styleScopeKey(scope) -> { doc, root, scope }
var flushingMutations = false;

// StyleSource (sourceFromStyleSheetEntry ~1312-1373, cssText already sanitized once)
{ sourceId: 'document:0:style', scope: {kind:'document'}|{kind:'shadow',hostNid}|{kind:'frame',frameNid},
  ownerKind: 'style'|'link'|'adopted'|'constructable'|'fallback', order: number, href: string|null,
  media: string, disabled: boolean, cssText: string, fallback: {reason}|null, approxBytes: number }
// styleStrategy (buildStyleStrategy ~1203): { mode, sourceCount, fallbackCount, computedFallbackCount, approxCssBytes }
// sourceId = styleScopeKey(scope) + ':' + order + ':' + ownerKind   (makeStyleSourceId ~1182)

function styleScopeKey(scope)                      // 'document' | 'shadow:<hostNid>' | 'frame:<frameNid>'
function cloneStyleScope(scope)
function styleOwnerMedia(ownerNode, sheet)         // no side effects
function styleOwnerDisabled(ownerNode, sheet)      // no side effects
function styleOwnerHref(ownerNode, sheet, doc)     // SIDE EFFECT: counts blockedUrlSchemes; do not use in signatures
function styleSheetEntriesForScope(doc, root)      // -> [{ sheet, ownerNode, adopted }]
function collectCssomStyleSourcesForScope(doc, scope, options) // -> { sources, strategy }; registers scope + sources
function queueStyleSourceChange(action, source, scope, reason) // 'replace'|'upsert'|'remove'
function queueStyleScopeReplacement(scope, root, reason)       // re-collect, queue replace per source, remove leftovers
function markStyleOwnerDirty(owner, reason)        // owner = <style>/<link> element or CSSStyleSheet
function reconcileAdoptedStyleSheetsForScope(root, scope)
function reconcileAllKnownStyleScopes()            // called by flushMutations and the stop-path flush
function sendCssomFreshSnapshot(reason)            // safeSend(STREAM.SNAPSHOT, serializeDOM())
function wireByteLength(value)                     // UTF-8 bytes of JSON.stringify(value)
function replaceWithTruncatedPlaceholder(cloneEl, cloneToNid) // pattern for moving a cloneToNid entry
function buildNodeIdSidecar(root, cloneToNid, includeRoot)     // preorder nids of clone elements
function sanitizeForWire(kind, payload)            // masking + scrub chokepoint
```

Current renderer internals (src/renderer/index.js, inside createViewer):

```js
function srcsetHasBlockedCandidate(srcset, gateAsset)  // module level, ~94
function gateAsset(url, kind)                          // -> { allow }, kinds 'image'|'media'|'source'|'poster', ~378
function gateFragmentAssets(rootNode)                  // inert-fragment gate, ~421
function findStyleSourceElement(rootNode, sourceId)    // ~1166
function installOneStyleSource(targetDoc, rootNode, source) // ~1179: removes existing, APPENDS new (bug)
function installStyleSources(targetDoc, styleSources, scopeContext) // sorts by order, ~1206
function applyStyleSource(action, sourceId, scope, source) // ~1264: removes existing, then installOneStyleSource
import { sanitizeFragment, scrubCssText, parseSrcsetCandidates } from './sanitize.js'; // sanitizeFragment(root, counters, logger)
```

Protocol (src/protocol/messages.js): `BODY_NID = 'body'` at ~112 is the pattern for documenting a reserved wire value. constants.js exports `RELAY_PER_MESSAGE_LIMIT_BYTES = 1048576`, `SNAPSHOT_BUDGET_FRACTION = 0.8` and `SNAPSHOT_BUDGET_BYTES`.
</interfaces>

## Planning-time verified facts (run against `a28f8bd`; trust these)

- jsdom 29 has NO `document.adoptedStyleSheets` (it is `undefined`), so `reconcileAdoptedStyleSheetsForScope` never queues anything under jsdom. That is why the bug only shows in real browsers. Any jsdom test of the periodic reconcile must first run `Object.defineProperty(env.document, 'adoptedStyleSheets', { value: [], configurable: true, writable: true })` before `capture.start()`.
- Chromium repro through the inject bundle (styleMode cssom, 3 `<style>` sources, 10 rAF-separated `textContent` changes on `<main>`): **30 style-source ops** out of 40 total ops. After the fix this must be 0.
- jsdom `CSSStyleSheet.prototype.insertRule` changes `sheet.cssRules.length` and keeps the same sheet object. `patchCssStyleSheetMethods()` replaces the prototype method between start() and stop(). A test can grab the native method BEFORE start and `.call()` it to bypass the patch, which simulates the isolated-world blind spot.
- parse5 (jsdom) restructures ALL 11 CONTEXT fixtures (nested button followed by a sibling column, a>div>a, form>form, p>div, h2>h3, li>div>li, table>tr, tbody>td, div>tr, img with a child, select>option>span). It does so in both the full-document body parse and the `<template>` parse. Valid nested tables are stable.
- A prototype of the rename and restore rules exactly as specified in Task 3 round-tripped 16/16 cases in both contexts. The cases were the 11 fixtures, valid nested tables, a fragment-root p>div, a fragment-root tr>div, an exempt fragment-root td, and a top-level tr in body. The prototype is at `/tmp/jwf-probe/proto.mjs`. It is an optional, read-only reference outside the repo; do not copy the file into the repo and do not depend on it existing.
- In jsdom, `template.innerHTML = '<svg><clipPath id="c"></clipPath></svg>'` yields a child with namespace `http://www.w3.org/2000/svg` and localName `clipPath`. Without the wrapper the element is an HTML `clippath`.
- The inject bundle runs in jsdom: set `dom.window.__phantomStreamBridge = (message) => { sent.push(message); return { ok: true }; }`, then `dom.window.eval(getPlaywrightInjectSource(opts))`, then settle. It auto-starts capture and emits a SNAPSHOT, and `dom.window.__phantomStreamGetNodeId(el)` returns nids. The JSDOM must use `runScripts: 'outside-only'` (see tests/playwright-adapter.test.js ~200-232).
- Purity pins (tests/security-chokepoint-purity.test.js 122-165): diff.js has exactly 2 innerHTML assignment sinks, one matching `/tpl\.innerHTML\s*=\s*m\.html/` and one matching `/tpl\.innerHTML\s*=\s*p\.html\s*\|\|\s*''/`. index.js has exactly 2, both matching the p.html pattern. overlays.js has 4. Every other renderer module has 0.
- Existing parity pins that must stay verbatim in both capture files: `next.styleSources = next.styleSources.slice()`, `next.styleSources.pop()`, `if (Array.isArray(next.styleSources)) next.styleSources = []`, the BODY_NID set, and `bodyNid: BODY_NID,` exactly twice.
- tests/playwright-adapter.test.js pins `var PHANTOM_STREAM_CAPTURE_OPTIONS = {"styleMode":"cssom"};`, so keep `styleMode` first and add numeric keys only when they are valid.
- The D25 ledger predicate (`isCssomStyleSourceMutationBatch`) accepts any non-empty batch of document-scope STYLE_SOURCE ops. The cssom oracle scenario changes the style text, so one op is still emitted after dedupe.
- Targeted baseline: tests/capture-cssom-mode, renderer-cssom-mode, inject-value-parity and security-chokepoint-purity pass 18/18.

## Discretion decisions made in this plan (the owner can reject any of them)

- **Fingerprint input.** `styleSourceFingerprint(source)` hashes the source as collected, which is the same once-sanitized text the snapshot carries. It is computed BEFORE the re-sanitize inside `queueStyleSourceChange`, so an unchanged source never pays a second CSS scrub. Alternative: fingerprint the re-sanitized wire text.
- **Signature href.** The scope signature reads the raw `href` attribute or `sheet.href`, not `styleOwnerHref`, because that helper increments sanitize counters.
- **Seeding side effects.** Seeding also clears pending style-source changes (the snapshot supersedes them), records a signature for every known scope, and stamps the full-reconcile clock. The first safety-net pass therefore comes 2000 ms after a snapshot.
- **Healing scope.** Per emitted scope, healing compares `styleSources.length` with `styleStrategy.sourceCount`. It covers the document, each shadow root, and each frame, recursing into frame `shadowRoots[]` and `frames[]`. The reason is `'snapshot-style-pruned'`. A shadow root or frame dropped whole from the snapshot is not healed, because the viewer has no host for it.
- **Owner resolution.** An element owner resolves through `getRootNode()`. A sheet owner resolves through `ownerNode.getRootNode()`. A sheet with no ownerNode matches the first known scope whose `adoptedStyleSheets` contains it. Otherwise capture falls back to the fresh snapshot, as decided.
- **Constant placement.** `STYLE_FULL_RECONCILE_MS` is a capture-module constant (`var STYLE_FULL_RECONCILE_MS = 2000;`), not a protocol export. Alternative: export it from constants.js.
- **No new timer.** The 2000 ms safety net runs inside flushes ("at most once every 2000 ms").
- **Ordered insert.** For a new source, the renderer compares `data-ps-style-order` only among DIRECT children of the scope root. Elements without the attribute, such as string-level snapshot tags before the load-time re-install, are skipped.
- **Budget options.** Positive finite numbers are accepted as given (no flooring). The Playwright adapter forwards both numeric options through `captureOptions`, so the bundle option is reachable.
- **Parser-safe rules, refined (all verified by the prototype):**
  - Only HTML-namespace elements are renamed. Renaming an SVG or MathML element would restore it in the wrong namespace.
  - "Same tag" ancestors must also be HTML.
  - `rootContext` takes `'container'` (snapshot body, frame body and shadow container; the root itself is never renamed) or `'fragment'` (add-op and subtree root; the root may be renamed, and it is exempt from the stray-table-part rule).
  - A stray table part is renamed together with its table-part descendants.
  - The section, tr and colgroup child rules also apply to table parts that have no enclosing table, such as a fragment root.
- **Pass placement.** The pass runs after each site's LAST `sanitizeForWire` call, so masking always sees the original tag names. A renamed password input still carries its masked value.
- **Live-document URL gate.** In the two live-document parse paths (the snapshot load handler and the frame index), restore gates `src` and `srcset` of restored img, input, source and track through the viewer's asset gate before setting them (`filterUrl`). The string-layer gate never scans `<ps-node>`, so without this a restored `<img>` could fetch a blocked origin before the post-parse gate runs. Template paths are inert and are gated before importNode as today.
- **Foreign add ops.** The svg wrapper applies when the parent is in the SVG namespace and is not foreignObject, desc or title (the HTML integration points). The math wrapper applies when the parent is in the MathML namespace and is not mi, mo, mn, ms, mtext or annotation-xml. When the wrapper yields no element (an HTML breakout tag), the op reparses without it.
- **Innerhtml sinks.** The ADD parse moves into one helper, so diff.js keeps exactly 2 innerHTML sinks. The purity regex for the ADD sink is updated in the same commit.
- **Docs.** docs/SECURITY.md gets one "Parser-safe placeholders" paragraph, and its marker joins `requiredMarkers` in the same commit. `restoreParserSafePlaceholders` is NOT re-exported from the renderer barrel; tests import it from its file.
- **Not in this plan** (pre-existing; not in the locked decisions):
  - Truncation placeholders (`div[data-phantomstream-truncated]`) that budget passes create after the parser-safe pass.
  - Style-source diffs for shadow or frame scopes a snapshot dropped whole.
  - HTML elements placed directly inside SVG in snapshots.
  - Template contents.

## Source coverage audit

| Source item | Covered by |
|---|---|
| GOAL: playback fidelity (no CSS resend flood, styled after seek, correct structure and pairing) | Tasks 1, 2, 3 |
| Fix 1.1 fingerprint map: clear in beginStreamSession, re-seed from the emitted payload, skip unchanged, remove only known ids | Task 1 |
| Fix 1.2 cheap per-scope signature, explicit reasons always re-collect, 2000 ms STYLE_FULL_RECONCILE_MS safety net | Task 1 |
| Fix 1.3 heal pruned snapshots in the next flush | Task 1 |
| Fix 1.4 unregistered owner reconciles its scope via getRootNode, fresh snapshot only as fallback | Task 1 |
| Fix 1.5 renderer data-ps-style-order, in-place replace, ordered insert | Task 1 |
| Fix 2.1 messageLimitBytes / snapshotBudgetBytes options, validation, clamp | Task 2 |
| Fix 2.2 every budget site uses the instance values; imports and parity strings kept; wire unchanged by default | Task 2 |
| Fix 2.3 README option table with relay and FSB guidance, JSDoc, types | Task 2 |
| Fix 3.1 PARSER_SAFE_TAG / PARSER_SAFE_TAG_ATTR | Task 3 |
| Fix 3.2 capture pass (rules a-i, strip page ps-node tags, nid move) at all five serialization sites | Task 3 |
| Fix 3.3 shared restoreParserSafePlaceholders at every parse site before sanitizeFragment and pairing; no new innerHTML sink | Task 3 |
| Fix 3.4 SVG / MathML add-op wrapper | Task 3 |
| Inject bundle mirror plus parity gates for every new invariant | Tasks 1, 2, 3 |
| Tests: style sources, budgets, parser-safe (jsdom snapshots and add ops, Chromium e2e), SVG namespace | Tasks 1, 2, 3 |
| Whole suite, oracle ledger entry only on a real mismatch, `npm run package:check` | Tasks 1-3 (package:check in Task 3) |
| CHANGELOG 0.3.0 Fixed entries in plain language | Tasks 1, 2, 3 |
| Constraints: this worktree only, no worktree isolation, commit per task, no push | All tasks |
| REQ / RESEARCH | None for a quick task |
</context>

<tasks>

<task type="auto" tdd="true">
  <name>Task 1: Send only changed style sources (capture fingerprints, scope signature, healing, owner-scope fallback) and keep cascade order in the renderer</name>
  <files>src/capture/index.js, src/adapters/playwright-inject.js, src/renderer/index.js, tests/capture-cssom-mode.test.js, tests/renderer-cssom-mode.test.js, tests/playwright-cssom-mode.test.js, tests/inject-value-parity.test.js, src/capture/README.md, src/renderer/README.md, CHANGELOG.md</files>
  <read_first>
    - .planning/quick/261202-jwf-playback-fidelity-send-only-changed-styl/261202-jwf-CONTEXT.md lines 25-80 (Fix 1)
    - src/capture/index.js 42-61 (imports, `void RELAY_PER_MESSAGE_LIMIT_BYTES;`), 703-781 (closure state, beginStreamSession), 1167-1223 (scope helpers, buildStyleStrategy), 1243-1310 (owner href/media/disabled, styleSheetEntriesForScope), 1391-1581 (collect, queue, drain, replace, markStyleOwnerDirty, patch, reconcile, sendCssomFreshSnapshot), 4784-4815 (flushMutations), 5272-5293 (start)
    - src/adapters/playwright-inject.js 60-72 (module comment and void line), 644-665 (beginStreamSession), 1165-1465 (the same style block), 4344-4362 (start)
    - src/renderer/index.js 1162-1294 (style-source install, apply, remove)
    - tests/capture-cssom-mode.test.js (all 184 lines; reuse setupEnv, transport, settle, snapshot, mutations)
    - tests/renderer-cssom-mode.test.js 1-140 (setupEnv, manualTransport, glue, baseSnapshot) and 179-227 (dynamic replace/remove test shape)
    - tests/playwright-cssom-mode.test.js (all) and tests/inject-value-parity.test.js (all)
  </read_first>
  <behavior>
    - Capture (jsdom; head has `<style id="a">`, `<style id="b">`, `<style id="c">`; adoptedStyleSheets defined as [] before start). Five rounds of `<main>` textContent changes, each followed by settle, emit ZERO style-source ops. Then `b.textContent = '.b{color:rgb(9, 9, 9)}'` emits exactly one op: replace, sourceId `document:1:style`, cssText containing `rgb(9, 9, 9)`. No op for a or c.
    - Capture: grab `insertRule` and `deleteRule` from `env.window.CSSStyleSheet.prototype` BEFORE start. After start and settle, the native `insertRule.call(a.sheet, '.added{color:red}', 0)` plus a `<main>` change yields exactly one op for `document:0:style` whose cssText contains `.added`. Then native deleteRule(0) plus insertRule('.swapped{color:blue}', 0) keeps the count: a `<main>` change gives zero ops. After stubbing `Date.now` forward by 2500 ms, another `<main>` change gives exactly one op containing `.swapped`. Restore Date.now in `finally`.
    - Capture: removing `<style id="c">` from head yields exactly one op `{ action: 'remove', sourceId: 'document:2:style' }`.
    - Capture (default budget, no adoptedStyleSheets stub): head has 3 styles, each `':root{--p' + i + ':' + 'A'.repeat(400000) + '}'`. The snapshot ships fewer than `styleStrategy.sourceCount` (3) sources. After ONE settle, the STYLE_SOURCE sourceIds equal exactly the ids missing from the snapshot (from `document:0:style`, `document:1:style`, `document:2:style`), and no shipped id is re-sent.
    - Capture: after start, append a new `<style id="late">` to head and then set `late.textContent = '.late{color:red}'`. A STYLE_SOURCE op with `.late` in its cssText is emitted, and the transport still holds exactly ONE SNAPSHOT (no fresh snapshot).
    - Renderer (jsdom glue): a snapshot with document sources orders 0, 1, 2 (`document:0:style` .. `document:2:style`), followed by a replace of `document:1:style`, leaves the head's `[data-ps-style-source-id]` sequence as [0, 1, 2], with the new text in the middle element and `data-ps-style-order` on every element. A snapshot with sources 0 and 2, followed by a replace for new `document:1:style` (order 1), inserts it between them.
    - Chromium (new test in tests/playwright-cssom-mode.test.js, inject bundle): 3 styles plus `<main>`. Ten rAF-separated `<main>` textContent changes after the snapshot produce zero STYLE_SOURCE ops. Then `document.getElementById('b').sheet.insertRule('.b2{color:rgb(1, 1, 1)}', 0)` produces exactly one STYLE_SOURCE op, for style b's sourceId; wait 500 ms after it arrives before counting.
    - Parity: the Task 1 substrings and call counts listed in step 5 hold in both capture files.
  </behavior>
  <action>
1. **RED first.** Add the behavior tests above:
   - the capture cases to tests/capture-cssom-mode.test.js, reusing its helpers;
   - the two renderer cases to tests/renderer-cssom-mode.test.js, reusing glue, manualTransport and the snapshot builders;
   - the Chromium case as a new test in tests/playwright-cssom-mode.test.js, reusing its `waitForMessage`;
   - the parity block from step 5.
   Run the targeted files and confirm the new tests fail for the stated reason (repeated ops, missing heal, a second snapshot, wrong order). Fix any test bug before implementing.

2. **Capture, module (src/capture/index.js).** Each item per Fix 1:
   - **Constant.** After `void RELAY_PER_MESSAGE_LIMIT_BYTES;`, add the module-level `var STYLE_FULL_RECONCILE_MS = 2000;`. Give it a unit comment: the cadence of the CSSOM full style re-collect safety net, in ms (D 1.2).
   - **Closure state.** Next to `styleScopeRoots`, add:
     - `var styleSourceFingerprints = new Map();` (sourceId to the fingerprint the viewer holds)
     - `var styleScopeSignatures = new Map();` (scopeKey to signature)
     - `var styleSheetIdentities = typeof WeakMap === 'function' ? new WeakMap() : null;`
     - `var nextStyleSheetIdentity = 1;`
     - `var lastFullStyleReconcileAt = 0;`
     In beginStreamSession, clear both Maps, recreate the WeakMap and set the timestamp to 0 (D 1.1).
   - **Fingerprints.**
     - Add `function fnv1a32(text)`: 32-bit FNV-1a over UTF-16 code units, offset basis 0x811c9dc5, prime 0x01000193 via `Math.imul`, returning `(hash >>> 0).toString(16)`.
     - Add `function styleSourceFingerprint(source)`. It joins with `'|'`: ownerKind, order, href or '', media or '', disabled as 1/0, `cssText.length`, and `fnv1a32(cssText)`, where cssText is `String(source.cssText || '')`.
   - **`queueStyleSourceChange` (D 1.1).** After the existing sourceId guard:
     - For a non-remove action, compute `var fingerprint = styleSourceFingerprint(source);` and add the exact line `if (styleSourceFingerprints.get(sourceId) === fingerprint) return;`. Then keep the existing safeSource build and queueing, and call `styleSourceFingerprints.set(sourceId, fingerprint)`.
     - For 'remove', add the exact line `if (!styleSourceFingerprints.has(sourceId)) return;`, then `styleSourceFingerprints.delete(sourceId)` before queueing.
     The warn log and the flush scheduling stay as they are, so they now fire only for real changes.
   - **Signature (D 1.2).**
     - Add `function styleSheetIdentity(sheet)`. It returns 0 for a missing sheet or no WeakMap; otherwise it returns a stable per-sheet counter.
     - Add `function styleScopeSignature(doc, root)`. Over `styleSheetEntriesForScope(doc, root)`, join per entry with `';'`: identity, `cssRules.length` (-1 when absent or when reading it throws, in try/catch), disabled 1/0 via styleOwnerDisabled, media via styleOwnerMedia, and the RAW href (`ownerNode.getAttribute('href')` or `sheet.href` or ''). Never call styleOwnerHref here (it has counter side effects).
     - At the end of queueStyleScopeReplacement, after collection, store `styleScopeSignatures.set(scopeKey, styleScopeSignature(docForScope, rootForScope))`.
   - **Periodic reconcile.** Give `reconcileAdoptedStyleSheetsForScope(root, scope, forceFull)` a third parameter. Inside the existing `root.adoptedStyleSheets` gate, it returns early when `!forceFull` and the stored signature for `styleScopeKey(scope)` equals `styleScopeSignature(info.doc || root.ownerDocument || document, root)`, where info comes from styleScopeRoots. Otherwise it calls `queueStyleScopeReplacement(scope, root, 'adoptedStyleSheets')` as now.
     In `reconcileAllKnownStyleScopes()`, compute `var now = Date.now(); var forceFull = (now - lastFullStyleReconcileAt) >= STYLE_FULL_RECONCILE_MS; if (forceFull) lastFullStyleReconcileAt = now;` and pass forceFull. Explicit reasons (style-text-mutated, link-attr-mutated, cssom-rule-mutated) keep calling queueStyleScopeReplacement directly, so they always re-collect.
   - **Owner fallback (D 1.4).** Add `function resolveStyleScopeForOwner(owner)`:
     - If the node is `owner.nodeType ? owner : owner && owner.ownerNode`, call `node.getRootNode()` in try/catch and return the first styleScopeRoots value whose `root === rootNode` (else `doc === rootNode`).
     - With no node (a constructable sheet), return the first value whose `root.adoptedStyleSheets` contains the owner (Array.prototype.indexOf, in try/catch).
     - Else return null.
     In markStyleOwnerDirty's `!entry` branch: when it resolves, call `queueStyleScopeReplacement(info.scope, info.root, reason || 'cssom-style-source-stale')` and return. Only otherwise call `sendCssomFreshSnapshot('cssom-style-source-stale')`.
   - **Seed and heal (D 1.1, D 1.3).**
     - Add `function forEachEmittedStyleScope(payload, visit)`. It calls `visit(scope, styleSources, styleStrategy)` for the document payload (`{ kind: 'document' }`), each `shadowRoots[]` entry (`{ kind: 'shadow', hostNid: String(hostNid) }`) and each `frames[]` entry (`{ kind: 'frame', frameNid: String(frameNid) }`), recursing into each frame's own `shadowRoots` and `frames`. It skips entries without arrays.
     - Add `function seedStyleSourceFingerprints(payload)`. It returns unless cssom, then:
       1. clears styleSourceFingerprints and pendingStyleSourceChanges (the snapshot supersedes them);
       2. stores `styleSourceFingerprint(source)` for every emitted source that has a sourceId;
       3. clears styleScopeSignatures and stores a signature for every styleScopeRoots value;
       4. sets `lastFullStyleReconcileAt = Date.now()`.
     - Add `function healPrunedStyleScopes(payload)`. It returns unless cssom. For each emitted scope whose `styleStrategy` exists and whose `styleSources.length < styleStrategy.sourceCount`, it calls `queueStyleScopeReplacement(scope, null, 'snapshot-style-pruned')`. queueStyleScopeReplacement already resolves the root from styleScopeRoots.
     - In start(), right after `safeSend(STREAM.SNAPSHOT, snapshot);`, call `seedStyleSourceFingerprints(snapshot); healPrunedStyleScopes(snapshot);`.
     - In sendCssomFreshSnapshot, replace `safeSend(STREAM.SNAPSHOT, serializeDOM());` with `var snapshot = serializeDOM(); safeSend(STREAM.SNAPSHOT, snapshot); seedStyleSourceFingerprints(snapshot); healPrunedStyleScopes(snapshot);`.
     The heal queue schedules a rAF flush, so the missing sources go out in the next frame.

3. **Bundle (src/adapters/playwright-inject.js).** Mirror step 2 verbatim at the matching sites:
   - the constant after the bundle's `void RELAY_PER_MESSAGE_LIMIT_BYTES;`;
   - the state and beginStreamSession resets;
   - every new function, under the same name and signature;
   - the queueStyleSourceChange lines;
   - the reconcile changes;
   - markStyleOwnerDirty;
   - the bundle's start() (~4356) and sendCssomFreshSnapshot (~1463).
   Keep the bundle's existing differences (it has no media tracker) untouched.

4. **Renderer (src/renderer/index.js, D 1.5).** In installOneStyleSource, keep the existing lookup and element build, then:
   - stamp `el.setAttribute('data-ps-style-order', String(typeof s.order === 'number' ? s.order : 0))`;
   - if `existing && existing.parentNode`, insert `el` before `existing` and then remove `existing` (in place);
   - otherwise insert `el` before the first DIRECT child of `rootNode` that has `data-ps-style-source-id` and a numeric `data-ps-style-order` greater than the new order, or `rootNode.appendChild(el)` when there is none. Skip children without a parsable order.
   Keep the post-insert `el.disabled = true` handling. In applyStyleSource, delete the pre-removal of `existing` so installOneStyleSource performs the in-place replace. removeStyleSource is unchanged.

5. **Parity gates (tests/inject-value-parity.test.js).** Add a new test block with a header comment naming quick task 261202-jwf Fix 1:
   - REQUIRED substrings in BOTH files: `var STYLE_FULL_RECONCILE_MS = 2000;`, `function styleSourceFingerprint(source)`, `function forEachEmittedStyleScope(payload, visit)`, `function seedStyleSourceFingerprints(payload)`, `function healPrunedStyleScopes(payload)`, `function styleScopeSignature(doc, root)`, `function resolveStyleScopeForOwner(owner)`, `if (styleSourceFingerprints.get(sourceId) === fingerprint) return;` and `if (!styleSourceFingerprints.has(sourceId)) return;`.
   - Count tripwires: `seedStyleSourceFingerprints(` and `healPrunedStyleScopes(` each occur exactly 3 times per file (the definition plus start and sendCssomFreshSnapshot). Count them on COMMENT-STRIPPED source, so a comment that names a call can never break the count. Add a local `stripComments(source)` helper to this test file (the block-then-line regex from tests/security-chokepoint-purity.test.js); Tasks 2 and 3 reuse it. Keep namespace-URL string constants on their own lines, because the line-comment regex also cuts at `//` inside strings. Reuse the existing countOccurrences helper on the stripped text.

6. **Docs.**
   - src/capture/README.md, "Phase 9 CSSOM style mode", in the paragraph starting "Live stylesheet changes stream as": describe the per-session fingerprints seeded from each emitted snapshot after pruning; that only changed sources are sent; that a remove goes out only for a held source; the cheap per-scope signature (sheet identity, cssRules.length, disabled, media, href) that catches page `insertRule` calls the hooks cannot see in an extension's isolated world; the full re-check at most every 2000 ms; healing of pruned snapshot sources in the next flush; and the unregistered-owner scope reconcile with the fresh snapshot only as a fallback. Keep the `cssom-hook-unavailable` and `cssom-style-source-stale` sentences.
   - src/renderer/README.md, "Phase 9 CSSOM reconstruction": add that installed nodes also carry `data-ps-style-order`, that replace keeps the node's position, and that a new source is inserted before the first higher-order source in its root, so cascade order holds.
   - CHANGELOG.md, `## 0.3.0` -> `### Fixed`: add one plain-language bullet in the existing style, with a bold lead sentence such as "**Send only the stylesheets that changed.**". Cover the per-frame resend (most of a real recording), change detection that still catches rules added by the page's own scripts, sources a snapshot had to drop being sent right after it, no fresh snapshot for a new stylesheet, and the viewer keeping stylesheet order. Do not touch the Quality line yet.

7. Run the verify command until green. If the differential oracle reports an undeclared divergence, read it. A real per-message mismatch gets a ledger entry in the existing format (never weaken an existing entry). Then commit with the message `fix(cssom): send only style sources that changed and keep their cascade order`, with no attribution line.
  </action>
  <verify>
    <automated>cd /Users/lakshman/conductor/workspaces/fsb/rabat/.context/phantomstream-fix && node --test tests/capture-cssom-mode.test.js tests/renderer-cssom-mode.test.js tests/playwright-cssom-mode.test.js tests/inject-value-parity.test.js tests/security-chokepoint-purity.test.js tests/differential/oracle.test.js && npm test</automated>
  </verify>
  <done>
- All Task 1 behavior tests pass, the Chromium bundle test shows zero repeated style-source ops, and parity gates pass in both files.
- `npm test` is fully green: the 756 baseline plus the new tests, and the oracle has no stale or undeclared entries.
- One commit, `fix(cssom): send only style sources that changed and keep their cascade order`, with no Co-Authored-By or AI attribution line (check with `git log -1 --format=%B`).
  </done>
</task>

<task type="auto" tdd="true">
  <name>Task 2: Recording-sized budgets with createCapture messageLimitBytes and snapshotBudgetBytes options</name>
  <files>src/capture/index.js, src/adapters/playwright-inject.js, src/adapters/playwright.js, tests/capture-budget-options.test.js, tests/inject-value-parity.test.js, src/capture/README.md, CHANGELOG.md</files>
  <read_first>
    - .planning/quick/261202-jwf-playback-fidelity-send-only-changed-styl/261202-jwf-CONTEXT.md lines 82-103 (Fix 2)
    - src/capture/index.js 42-61 (imports and comment), 466-536 (CaptureOptions typedef), 561-583 (factory option parsing), 2780-2960 (pruneSnapshotSidecarsForBudget, fitSnapshotPayloadForBudget including the hard reset), 3974-4016 (serializeDOM truncation passes), 4338-4355 (sendSubtreeResponse cap), 4735-4779 (boundMutationDiffForBudget, sendMutationDiffs). Grep both capture files for `SNAPSHOT_BUDGET_BYTES` and `RELAY_PER_MESSAGE_LIMIT_BYTES` to list every site.
    - src/adapters/playwright-inject.js 1-25 (inlined constants), 464-486 (factory head), 2497-2660, 3369-3410, 3665-3680, 4032-4078
    - src/adapters/playwright.js 35-60 (buildPlaywrightInjectSource, normalizeCaptureOptions)
    - tests/playwright-adapter.test.js 170-232 (options pins, jsdom bundle harness, settleWindow)
    - tests/capture-cssom-mode.test.js 1-75 (helpers to copy into the new file)
  </read_first>
  <behavior>
    - Defaults are unchanged. With `createCapture({ transport, styleMode: 'cssom' })` on a page with 3 styles of about 400 KB each, the snapshot wire is at most RELAY_PER_MESSAGE_LIMIT_BYTES and ships fewer than 3 styleSources (the Task 1 heal behavior is not asserted here).
    - Custom budgets keep everything. `{ styleMode: 'cssom', messageLimitBytes: 8388608, snapshotBudgetBytes: 4194304 }` on the same page ships all 3 styleSources, `truncated` is false, and the wire is at most 4194304.
    - Invalid values are ignored. Each of 0, -1, NaN, Infinity, '4194304', null and {}, passed for both options, behaves like the defaults: pruned, and the wire is at most 1 MiB.
    - Clamp. `{ messageLimitBytes: 2097152, snapshotBudgetBytes: 16777216 }` on a page with 6 styles of about 500 KB each gives a snapshot whose html is non-empty, with between 1 and 5 styleSources, and wire at most 2097152. Without the clamp, the hard reset would empty html.
    - Diff budget. After start on a small page, appending a `<div>` whose text is about 1.5 MB gives, by default, an ADD op that is bounded (its html carries `data-phantomstream-truncated`). With `{ messageLimitBytes: 8388608 }` the ADD op carries the full text.
    - Adapter forwarding. `getPlaywrightInjectSource({ captureOptions: { styleMode: 'cssom', messageLimitBytes: 8388608, snapshotBudgetBytes: 4194304 } })` contains `var PHANTOM_STREAM_CAPTURE_OPTIONS = {"styleMode":"cssom","messageLimitBytes":8388608,"snapshotBudgetBytes":4194304};`. `{ messageLimitBytes: -1 }` yields `{}`. The existing `{"styleMode":"cssom"}` pins still hold.
    - Bundle behavior (jsdom, `runScripts: 'outside-only'`). Evaluating the bundle built with those captureOptions on the 3 x 400 KB page emits a SNAPSHOT with all 3 styleSources.
    - Parity: the Task 2 substrings, the inlined fraction, and zero comment-stripped comparisons against the module constants hold in both capture files.
  </behavior>
  <action>
1. **RED first.** Create tests/capture-budget-options.test.js. Copy the setupEnv, transport, logger and settle helpers from tests/capture-cssom-mode.test.js, and settleWindow from tests/playwright-adapter.test.js. Add the behavior cases above and the parity block from step 5. Confirm they fail.

2. **Capture, module.** In createCapture option parsing (next to `styleMode`/`fetchStylesheet`), per D 2.1:
   - Add `function positiveFiniteOption(value)`, which returns value when `typeof value === 'number' && isFinite(value) && value > 0`, else null.
   - Then add:
     - `var messageLimitBytes = positiveFiniteOption(cfg.messageLimitBytes) || RELAY_PER_MESSAGE_LIMIT_BYTES;`
     - `var snapshotBudgetBytes = positiveFiniteOption(cfg.snapshotBudgetBytes) || Math.floor(messageLimitBytes * SNAPSHOT_BUDGET_FRACTION);`
     - `snapshotBudgetBytes = Math.min(snapshotBudgetBytes, messageLimitBytes);`
   - Import SNAPSHOT_BUDGET_FRACTION from '../protocol/constants.js'. Keep the RELAY_PER_MESSAGE_LIMIT_BYTES and SNAPSHOT_BUDGET_BYTES imports and the `void` line.
   - Update the module comment at lines 56-59: the imports are the DEFAULTS, and createCapture options override them per instance for local recorders.
   - Then, per D 2.2, replace EVERY comparison against SNAPSHOT_BUDGET_BYTES with snapshotBudgetBytes, and every comparison against RELAY_PER_MESSAGE_LIMIT_BYTES with messageLimitBytes, inside createCapture. The sites are:
     - the serializeDOM truncation passes (3977, 4004, 4006);
     - pruneSnapshotSidecarsForBudget (2793);
     - fitSnapshotPayloadForBudget, every loop and if, including the hard reset at 2935;
     - boundMutationDiffForBudget (4737, 4743);
     - sendMutationDiffs (4762, 4769);
     - the sendSubtreeResponse cap (4346).
     Update the comment at 3974 accordingly. Keep `next.styleSources.pop()` and the other pinned strings verbatim.
   - Add `@property {number} [messageLimitBytes]` and `@property {number} [snapshotBudgetBytes]` to the CaptureOptions typedef. Each gets a short description, the default, the positive-finite rule, the clamp, and the relay guidance.

3. **Bundle.** Add `var SNAPSHOT_BUDGET_FRACTION = 0.8;` as a NEW line next to the inlined constants (leave the existing SNAPSHOT_BUDGET_BYTES line untouched). Mirror positiveFiniteOption, the three option lines and every comparison replacement verbatim at the bundle's matching sites (grep the bundle for both constant names).
   In src/adapters/playwright.js, change normalizeCaptureOptions to build an object:
   - `styleMode: 'cssom'` first, when requested;
   - then `messageLimitBytes` and `snapshotBudgetBytes`, only when each is a positive finite number.
   Defaults stay `{}`.

4. **Docs (D 2.3).**
   - src/capture/README.md option table: add a `messageLimitBytes` row (default `RELAY_PER_MESSAGE_LIMIT_BYTES`, 1 MiB) and a `snapshotBudgetBytes` row (default `floor(messageLimitBytes * 0.8)`, clamped to messageLimitBytes). Cover: positive finite numbers only, anything else ignored; which passes they govern (snapshot truncation and sidecar pruning against snapshotBudgetBytes; the snapshot hard reset, single mutation diffs, chunking and subtree responses against messageLimitBytes). Add the guidance: relay users keep the defaults, because the relay drops messages over 1 MiB; local recorders such as FSB pass larger values (FSB uses 4 MiB / 8 MiB); and the Playwright adapter forwards both through `captureOptions`.
   - CHANGELOG.md `### Fixed`: one bullet saying snapshots of large pages no longer lose stylesheets to the relay-sized budget when recording locally, naming the two options and that the defaults are unchanged.

5. **Parity gates.** In tests/inject-value-parity.test.js, add a Fix 2 block:
   - REQUIRED substrings in both files: `function positiveFiniteOption(value)`, `Math.floor(messageLimitBytes * SNAPSHOT_BUDGET_FRACTION)` and `snapshotBudgetBytes = Math.min(snapshotBudgetBytes, messageLimitBytes)`.
   - The bundle includes `'var SNAPSHOT_BUDGET_FRACTION = ' + SNAPSHOT_BUDGET_FRACTION + ';'`, imported from the protocol constants.
   - After stripping comments (the block-then-line regex used in tests/security-chokepoint-purity.test.js), neither file matches `/[<>]=?\s*(?:SNAPSHOT_BUDGET_BYTES|RELAY_PER_MESSAGE_LIMIT_BYTES)\b/`.

6. Run the verify command until green; the oracle must stay unchanged with no options passed. Commit with the message `feat(capture): snapshotBudgetBytes and messageLimitBytes options for local recorders`, with no attribution line.
  </action>
  <verify>
    <automated>cd /Users/lakshman/conductor/workspaces/fsb/rabat/.context/phantomstream-fix && node --test tests/capture-budget-options.test.js tests/capture-cssom-mode.test.js tests/playwright-adapter.test.js tests/inject-value-parity.test.js tests/differential/oracle.test.js && npm test && npm run types</automated>
  </verify>
  <done>
- All Task 2 behavior tests pass, and the comment-stripped scan finds no comparison against the module constants in either capture file.
- The differential oracle is unchanged (no options means an unchanged wire), `npm test` is green, and `npm run types` succeeds.
- One commit, `feat(capture): snapshotBudgetBytes and messageLimitBytes options for local recorders`, with no attribution line.
  </done>
</task>

<task type="auto" tdd="true">
  <name>Task 3: Parser-safe serialization (protocol constants, capture rename pass at every site, renderer restore at every parse site, SVG/MathML add-op wrapper)</name>
  <files>src/protocol/messages.js, src/capture/index.js, src/adapters/playwright-inject.js, src/renderer/parser-safe.js, src/renderer/index.js, src/renderer/diff.js, tests/parser-safe.test.js, tests/playwright-parser-safe.test.js, tests/security-chokepoint-purity.test.js, tests/inject-value-parity.test.js, src/capture/README.md, src/renderer/README.md, docs/SECURITY.md, CHANGELOG.md, tests/differential/divergence-ledger.js (only if the oracle flags a real mismatch)</files>
  <read_first>
    - .planning/quick/261202-jwf-playback-fidelity-send-only-changed-styl/261202-jwf-CONTEXT.md lines 105-187 (Fix 3)
    - src/protocol/messages.js 86-113 (NID_ATTR, BODY_NID docs pattern)
    - src/capture/index.js 943-1005 (prepareShadowClone, serializeOpenShadowRoot), 1674-1700 (serializeFrameDocument up to the sidecar), 2675-2700 (createTruncatedPlaceholder, replaceWithTruncatedPlaceholder: put the pass after these), 3177-3202 (serialization inventory comment), 3893-3941 (serializeDOM swaps up to `var html = clone.innerHTML;`), 4199-4281 (processAddedNode wire clone)
    - src/adapters/playwright-inject.js 1-25 (inlined constants), 851-880, 1532-1560, 2400-2420, 3300-3340, 3572-3610
    - src/renderer/index.js 37-44 (imports), 94-110 (srcsetHasBlockedCandidate), 375-386 (gateAsset), 577-602 (load handler), 1296-1336 (installOneShadowRoot), 1355-1385 (indexFrameDocument), 1648-1684 (handleSubtreeResponse)
    - src/renderer/diff.js 39-89 (imports, installShadowRootDirect), 124-176 (applyMutations hooks), 230-292 (ADD branch)
    - tests/security-chokepoint-purity.test.js 122-165 and 216-262 (sink pins, SECURITY.md markers)
    - tests/renderer-loopback.test.js 33-288 (setupEnv, settle, createLoopbackTransport, wireLoopback, waitForStreaming, glueMirror, viewerIframe)
    - tests/playwright-player.test.js 1-60 and 150-330 (record and play page pattern, serve(), createPlayer usage, inspect helpers)
    - tests/playwright-adapter.test.js 200-232 (bundle in jsdom)
    - Optional reference: /tmp/jwf-probe/proto.mjs (verified prototype of the rules; outside the repo)
  </read_first>
  <behavior>
    - restoreParserSafePlaceholders unit tests (jsdom), each a separate test:
      - Allowlisted placeholders restore with their attributes (minus data-ps-tag), children and position.
      - Nested placeholders restore.
      - `data-ps-tag` values `script`, `iframe`, `object`, `embed`, `style`, `link`, `meta`, `base`, `html`, `head`, `body` and `frameset` stay `ps-node`.
      - A `ps-node` without data-ps-tag is untouched.
      - The return value is the count restored.
      - With `filterUrl`, a placeholder img whose src and srcset point at a blocked host never has those values set: wrap `window.Element.prototype.setAttribute` to record calls during the restore. Other attributes still copy.
    - Snapshot round trip. Build each CONTEXT fixture with DOM APIs inside the jsdom body: a nested button followed by a sibling column, nested a, form in form, p>div, h2>h3, li>div>li, table>tr without tbody, td directly in tbody, div>tr, a void element with children, and select with rich content. Then:
      1. Run createCapture start() and take the SNAPSHOT.
      2. Parse `buildSnapshotHtml(payload)` with `new JSDOM(...)`.
      3. Call `restoreParserSafePlaceholders(mirror.body)`.
      4. Assert the mirror body's preorder signature (namespace, localName and parent index per element) equals the live body's.
      5. Assert `payload.nodeIds.length` equals the mirror element count, and `payload.nodeIds[i] === capture.getNodeId(liveElements[i])` for every i.
      Also assert the html contains `<ps-node data-ps-tag="button"` (the pass ran) and that a page-owned `<ps-node data-ps-tag="script">` built in the fixture reaches the wire WITHOUT data-ps-tag.
    - Add-op round trip. Start capture on a benign page, then append each fixture under a container and settle. For every ADD op, parse via `template.innerHTML = op.html`, restore `template.content`, and assert the single root's subtree signature equals the live added subtree, with `op.nodeIds` equal to the live nids in preorder. Include a fragment-root `<p>` holding a `<div>`, and a fragment-root `<tr>` holding a `<div>` and a `<td>`.
    - Masking. A live `<input type="password" value="secret">` with an appended text child yields snapshot html that never contains `secret` and does contain `data-ps-tag="input"`.
    - Loopback wiring (jsdom, renderer-loopback harness). The source pane holds `div#layout > nav, main#main > div#primary > button#outer > div.card > (span, button#inner, span), aside#sidebar`, built with DOM APIs.
      - After glue, the mirror has `#inner` as a BUTTON whose parent chain reaches BUTTON `#outer`, and `#sidebar.parentElement` is `#main`.
      - Setting `data-probe` on the live `#inner` and `#sidebar` lands on exactly those mirror elements.
      - Appending a second nested-button card after streaming (an add op) mirrors with the same structure.
      - The warn logger records no `identity sidecar mismatch`.
    - SVG add op. A snapshot html of `<svg><defs id="d"></defs><g id="g"></g></svg>` with matching nodeIds, after glue:
      - an ADD op under the `defs` nid with `<clipPath id="c"><rect width="1" height="1"></rect></clipPath>` gives a mirror child with the SVG namespace and localName `clipPath`;
      - an ADD op under `g` with `<div>x</div>` (breakout) still lands as an HTML div under g instead of being dropped.
    - Bundle round trip. A jsdom page with the nested-button-plus-sidebar fixture, built before evaluating the bundle, emits a snapshot whose parsed and restored structure equals the live structure. The nids come from `__phantomStreamGetNodeId`.
    - Static wiring pins:
      - Comment-stripped index.js contains `restoreParserSafePlaceholders(` exactly 4 times, and diff.js exactly 2.
      - Each restore call's first argument (`scrubDoc.body`, `tpl.content`, `frameDoc.body`) appears in the next `sanitizeFragment(` call after it in that file.
      - parser-safe.js has zero innerHTML assignments.
    - Chromium e2e (tests/playwright-parser-safe.test.js):
      - A record page serves src modules like tests/playwright-player.test.js. It builds the layout fixture plus a nested `<a>` (an `a` inside a div inside an `a`) with DOM APIs, records with createCapture and createRecorder, appends a second nested-button card under `#primary` after the snapshot (an add op), and stores a ground-truth structure signature of `#layout`.
      - A play page replays with createPlayer, seeks to the end and computes the same signature from the mirror iframe. The signatures are equal: `#inner`'s parent chain reaches BUTTON `#outer`, `#sidebar` is a child of `main`, and the nested `a` is an A inside an A.
      - The player's logger collected no `identity sidecar mismatch` warn.
  </behavior>
  <action>
1. **RED first.** Create tests/parser-safe.test.js and tests/playwright-parser-safe.test.js with the behavior cases, update the purity pin (step 6) and add the parity block (step 7). Shared helpers inside parser-safe.test.js:
   - `elementSignature(root, includeRoot)`, which returns per element `namespaceURI + '|' + localName + '@' + parentIndex`;
   - DOM-API fixture builders.
   Confirm the round-trip, wiring and Chromium tests fail before the implementation (planning verified that parse5 restructures every fixture).

2. **Protocol (src/protocol/messages.js, D 3.1).** After BODY_NID, add `export const PARSER_SAFE_TAG = 'ps-node';` and `export const PARSER_SAFE_TAG_ATTR = 'data-ps-tag';`. Write a JSDoc block in the BODY_NID style covering:
   - capture renames elements whose nesting HTML text cannot express;
   - the attribute holds the lowercase original tag;
   - viewers restore only an allowlist, right after parse and before scrub and pairing;
   - viewers older than 0.3.0 render generic elements, with structure and nid pairing intact.

3. **Capture pass (module, D 3.2).**
   Module-level lookup maps, using the existing `var X = { tag: true }` style:
   - SAME_TAG: button, a, form, nobr.
   - BLOCK_CLOSERS: the exact CONTEXT list for rule b.
   - HEADINGS: h1-h6.
   - SPECIAL: the HTML special category, i.e. address, applet, area, article, aside, base, basefont, bgsound, blockquote, body, br, button, caption, center, col, colgroup, dd, details, dir, div, dl, dt, embed, fieldset, figcaption, figure, footer, form, frame, frameset, h1-h6, head, header, hgroup, hr, html, iframe, img, input, keygen, li, link, listing, main, marquee, menu, meta, nav, noembed, noframes, noscript, object, ol, p, param, plaintext, pre, script, search, section, select, source, style, summary, table, tbody, td, template, textarea, tfoot, th, thead, title, tr, track, ul, wbr and xmp.
   - SELECT_CONTENT: option, optgroup, hr, script, template.
   - TEXT_ONLY: textarea, xmp, plaintext.
   - VOID: img, input, br, hr, wbr, area, col, source, track.
   - TABLE_PARTS: caption, colgroup, col, thead, tbody, tfoot, tr, td, th.
   - TABLE_CHILDREN: caption, colgroup, thead, tbody, tfoot, script, template, style.
   - SHELL: html, head, body, frameset.
   - Valid parents: caption, colgroup, thead, tbody and tfoot need table; tr needs thead, tbody or tfoot; td and th need tr; col needs colgroup.

   Add the inner function `function neutralizeParserHostileNesting(root, cloneToNid, options)` after replaceWithTruncatedPlaceholder. It returns the root to serialize.

   Scope:
   - For `rootContext: 'container'`, the root is never renamed and is the boundary. Its children have no in-scope parent.
   - For `'fragment'`, the root is part of the evaluated set and has no parent.
   - All walks stop at the boundary. Only elements with namespaceURI `http://www.w3.org/1999/xhtml` are renamed or count as "same tag" ancestors.

   Steps:
   1. Remove `PARSER_SAFE_TAG_ATTR` from every evaluated element whose localName is `PARSER_SAFE_TAG` (page-owned placeholders).
   2. Collect a rename set from the ORIGINAL structure, in one preorder pass with rules a-i exactly as in CONTEXT, plus these specifics:
      - (a) any same-tag HTML ancestor.
      - (b) every HTML `p` ancestor of a BLOCK_CLOSERS element.
      - (c) the parent element is a heading.
      - (d) walk up from the parent. An `li` (or `dd`/`dt` for dd/dt) means rename. A SPECIAL element other than address, div or p, or an SVG foreignObject, desc or title, or a MathML mi, mo, mn, ms, mtext or annotation-xml, means stop.
      - (e) option or optgroup with an `option` parent; optgroup with an `optgroup` parent; select with any element descendant outside SELECT_CONTENT.
      - (f) a TEXT_ONLY element with `firstElementChild`.
      - (g) a VOID element with `firstChild`.
      - (i) a SHELL element that is not the root.
   3. Tables (h):
      - A table is bad when any of these holds:
        - a child element is outside TABLE_CHILDREN and is not an input whose type, lowercased, is hidden;
        - there is a non-whitespace text child (whitespace means space, tab, LF, FF, CR);
        - a colgroup has children other than col or template;
        - a section has children other than tr, script or template, or has non-whitespace text;
        - a tr has children other than td, th, script or template, or has non-whitespace text.
      - Evaluate the colgroup, section and tr child rules for EVERY table part, not only parts under a table. A violation renames the nearest enclosing table, or, when the part has no enclosing table, the topmost table part of its chain.
      - A part whose in-scope parent is not valid for it is stray. The fragment root is exempt.
      - A bad table, a stray part, or a chain top found above is renamed together with all its TABLE_PARTS descendants. Do not descend into nested `table` elements.
   4. Rename each collected element:
      - create `ownerDocument.createElement(PARSER_SAFE_TAG)`;
      - copy every attribute (setAttribute in try/catch, falling back to `setAttributeNode(attr.cloneNode(true))`);
      - set `PARSER_SAFE_TAG_ATTR` to the lowercase localName;
      - move every child node;
      - `parentNode.replaceChild(placeholder, el)` when there is a parent, otherwise the placeholder becomes the returned root;
      - move the cloneToNid entry (set the placeholder, delete the original).
      Element order and count are unchanged, so buildNodeIdSidecar stays aligned.

   Import PARSER_SAFE_TAG and PARSER_SAFE_TAG_ATTR from '../protocol/messages.js'.

   Call sites, each right after the site's LAST sanitizeForWire and before html and nodeIds are built:
   - serializeDOM: `neutralizeParserHostileNesting(clone, cloneToNid, { rootContext: 'container' });` after the asset-unavailable swap loop and before `collectStylesheetsFrom(document)` / `var html = clone.innerHTML;`.
   - serializeOpenShadowRoot: `neutralizeParserHostileNesting(container, cloneToNid, { rootContext: 'container' });` after the subtree drop check.
   - serializeFrameDocument: `neutralizeParserHostileNesting(bodyClone, cloneToNid, { rootContext: 'container' });` after the subtree drop check.
   - processAddedNode: `wireClone = neutralizeParserHostileNesting(wireClone, cloneToNid, { rootContext: 'fragment' });` after the subtree drop check and before `buildNodeIdSidecar(wireClone, cloneToNid, true)`. This also covers subtree-fetch responses, which reuse processAddedNode.

   Append one note to the serialization-path inventory comment, keeping the five path names verbatim: markup paths also run neutralizeParserHostileNesting after sanitizeForWire, as a structural rename, never a scrub.

4. **Bundle.** Inline `var PARSER_SAFE_TAG = "ps-node";` and `var PARSER_SAFE_TAG_ATTR = "data-ps-tag";` next to `var BODY_NID = "body";`. Mirror the lookup maps, the function and the four call sites verbatim.

5. **Renderer (D 3.3, D 3.4).**
   - Create src/renderer/parser-safe.js, an ESM module with no DOM access at import, with a header comment. It imports the two protocol constants. It defines the RESTORABLE map (exactly the CONTEXT allowlist: button, a, form, nobr, p, h1-h6, li, dd, dt, option, optgroup, select, textarea, xmp, plaintext, img, input, br, hr, wbr, area, col, source, track, table, tbody, thead, tfoot, tr, td, th, caption and colgroup) and the URL-filtered map (img, input, source, track).
   - Export `restoreParserSafePlaceholders(root, options)`:
     1. Return 0 for a root without querySelectorAll.
     2. Take the doc as `root.ownerDocument || root`.
     3. Collect one static `querySelectorAll(PARSER_SAFE_TAG + '[' + PARSER_SAFE_TAG_ATTR + ']')`.
     4. For each placeholder, read the trimmed, lowercased tag and skip it unless it is in RESTORABLE.
     5. Run `doc.createElement(tag)` and copy every attribute except PARSER_SAFE_TAG_ATTR, with the same try/catch fallback as capture. For `src`/`srcset` on URL-filtered tags, when `options.filterUrl` is a function, set the value it returns, or skip the attribute when it returns null.
     6. Move the children, `parentNode.replaceChild`, and count.
     7. Return the count.
     No innerHTML, no allow-scripts and no chrome or FSB tokens.
   - In index.js, import it and define `function restoreUrlFilter(tag, attr, value)` next to gateAsset:
     - srcset: null when `srcsetHasBlockedCandidate(value, gateAsset)`, else value;
     - src: kind 'source' for source, 'media' for track, otherwise 'image'; return the value when `gateAsset(value, kind).allow`, else null.
   - Insert the restore immediately BEFORE the existing sanitizeFragment call at each site:
     - load handler: `restoreParserSafePlaceholders(scrubDoc.body, { filterUrl: restoreUrlFilter });`
     - installOneShadowRoot: `restoreParserSafePlaceholders(tpl.content);`
     - indexFrameDocument (the parse-adjacent step of installOneFrame/installFrames, also run by the frame load handler; repeating the restore is harmless): `restoreParserSafePlaceholders(frameDoc.body, { filterUrl: restoreUrlFilter });`, after removeIndexedSubtree
     - handleSubtreeResponse: `restoreParserSafePlaceholders(tpl.content);`, before `firstElementChild` is read
   - In diff.js, import it.
     - Add the module-level `function foreignParseContextTag(parent)`. It returns 'svg' for an SVG-namespace parent whose localName is not foreignObject, desc or title; 'math' for a MathML-namespace parent whose localName is not mi, mo, mn, ms, mtext or annotation-xml; else ''.
     - In installShadowRootDirect, add `restoreParserSafePlaceholders(tpl.content);` before its sanitizeFragment.
     - Inside applyMutations, add the inner `function parseAddOpNode(html, wrapTag)`:
       1. create the template;
       2. its single sink is `tpl.innerHTML = wrapTag ? '<' + wrapTag + '>' + html + '</' + wrapTag + '>' : html;`;
       3. restore `tpl.content`, then sanitizeFragment, then gateFragmentAssets;
       4. return `(wrapTag ? tpl.content.firstElementChild : tpl.content)`'s firstElementChild, or null.
     - In the ADD branch, replace the inline parse with `var wrapTag = foreignParseContextTag(parent); var newNode = parseAddOpNode(m.html, wrapTag); if (!newNode && wrapTag) newNode = parseAddOpNode(m.html, '');`. Keep the existing no-element warn and stale-miss path, importNode, insertion, indexing and the shadow and frame handling unchanged, and update the sink comments.

6. **Purity pin (tests/security-chokepoint-purity.test.js).** Keep the expected counts (diff.js 2, index.js 2). Replace the `/tpl\.innerHTML\s*=\s*m\.html/` assertion with two assertions:
   - `/tpl\.innerHTML\s*=\s*wrapTag\s*\?/` matches comment-stripped diff.js;
   - `/parseAddOpNode\(m\.html\b/` matches it.
   Add a comment saying why: the ADD sink moved into parseAddOpNode with a static svg/math wrapper (quick task 261202-jwf), and it is still the only add-op sink.
   Add `'Parser-safe placeholders'` to `requiredMarkers`.

7. **Parity (tests/inject-value-parity.test.js).** Add a Fix 3 block:
   - REQUIRED in both files: `function neutralizeParserHostileNesting(root, cloneToNid, options)`, plus the four exact call-site strings from step 3.
   - `neutralizeParserHostileNesting(` occurs exactly 5 times per file, counted on comment-stripped source with the Task 1 `stripComments` helper.
   - The bundle inlines `'var PARSER_SAFE_TAG = ' + JSON.stringify(PARSER_SAFE_TAG) + ';'` and the same form for PARSER_SAFE_TAG_ATTR, imported from the protocol module.

8. **Docs.**
   - src/capture/README.md: add a "Parser-safe serialization" subsection under the Phase 8 fidelity surfaces. Cover why (script-built nesting the parser rewrites, which moved columns and misaligned nid pairing), the placeholder contract, the rule families, the five sites and their after-sanitize placement, and that older viewers show generic elements.
   - src/renderer/README.md: add `parser-safe.js  restoreParserSafePlaceholders(root, options)` to the module split, plus a short subsection. It covers: restore at every parse site before sanitizeFragment and pairing; the allowlist and never-restored tags; the URL gate in live documents; and the SVG/MathML add-op wrapper with the breakout fallback (which also improves old recordings).
   - docs/SECURITY.md section 3 "Sanitization Policy": add a paragraph starting "Parser-safe placeholders". It states the allowlist, the never-restored tags, that restore runs before the post-parse scrub, the live-document URL gate, and that capture strips data-ps-tag from page-owned placeholders.
   - CHANGELOG.md:
     - Add a third `### Fixed` bullet on structure that HTML text cannot express. Mention a button inside a button, a link inside a link, a div inside a paragraph and a row without a tbody; that the viewer restores the original tags; that SVG and MathML add operations keep their namespace; and that viewers older than this release show such elements as generic elements.
     - Extend the 0.3.0 intro sentence to mention playback fidelity fixes found replaying a real recording.
     - Update the `### Quality` line with the final suite total and new-test count from the last run, and the oracle count.

9. Run the oracle. If it flags an undeclared per-message divergence caused by placeholders, add `D29-parser-safe-placeholders` to tests/differential/divergence-ledger.js in the existing format: one appliesTo predicate, where the extracted html carries `<ps-node data-ps-tag="` and the reference does not, with affectedScenarios limited to the flagged scenarios. If you add it, mention it in the capture README section. Run the verify command until green, then commit with the message `fix(capture,renderer): parser-safe serialization for nesting HTML text cannot express`, with no attribution line.
  </action>
  <verify>
    <automated>cd /Users/lakshman/conductor/workspaces/fsb/rabat/.context/phantomstream-fix && node --test tests/parser-safe.test.js tests/playwright-parser-safe.test.js tests/security-chokepoint-purity.test.js tests/renderer-purity.test.js tests/renderer-diff.test.js tests/renderer-loopback.test.js tests/renderer-subtree-fetch.test.js tests/inject-value-parity.test.js tests/differential/oracle.test.js && npm run package:check</automated>
  </verify>
  <done>
- Every Task 3 behavior test passes in jsdom and Chromium, through both the module and the inject bundle.
- diff.js and index.js still have exactly 2 innerHTML sinks each, and parser-safe.js has 0.
- `npm run package:check`, which runs the full `npm test` first and then types, publint, attw, pack and smoke, is green.
- CHANGELOG has three new Fixed bullets plus updated intro and Quality lines.
- One commit, `fix(capture,renderer): parser-safe serialization for nesting HTML text cannot express`, with no attribution line.
  </done>
</task>

</tasks>

<threat_model>
## Trust Boundaries

| Boundary | Description |
|----------|-------------|
| mirrored page DOM -> capture clone | Untrusted, script-built structure and attributes (including page-owned `ps-node`/`data-ps-tag`) enter serialization |
| capture -> wire/recording | Serialized html, style sources and sidecars leave the page; masking must already be applied |
| wire -> viewer parse/restore | Attacker-influenced html is parsed into the sandboxed mirror; restore creates real elements from wire placeholders |
| host config -> capture budgets | Hosts may raise per-message sizes beyond what a relay accepts |

## STRIDE Threat Register

| Threat ID | Category | Component | Disposition | Mitigation Plan |
|-----------|----------|-----------|-------------|-----------------|
| T-jwf-01 | Elevation of privilege | restoreParserSafePlaceholders | mitigate | RESTORABLE allowlist only. script, iframe, object, embed, style, link, meta, base, html, head, body and frameset stay inert `ps-node`. Restore runs BEFORE sanitizeFragment at every site, so restored elements get the on*/URL-scheme scrub. Unit test with hostile data-ps-tag values. |
| T-jwf-02 | Spoofing | capture clone of page-owned `<ps-node data-ps-tag>` | mitigate | neutralizeParserHostileNesting strips PARSER_SAFE_TAG_ATTR from every page-owned placeholder in each clone before renaming. Test asserts the attribute never reaches the wire. |
| T-jwf-03 | Information disclosure (viewer SSRF) | restore in the live snapshot/frame documents | mitigate | The string-layer gate never scans `<ps-node>`. restoreUrlFilter therefore gates src/srcset on restored img, input, source and track through gateAsset/srcsetHasBlockedCandidate BEFORE setAttribute, and drops blocked values. Template paths are inert and gated before importNode. A setAttribute-spy test proves blocked values are never set. |
| T-jwf-04 | Information disclosure (masking bypass) | rename pass placement | mitigate | The pass runs after the LAST sanitizeForWire at each site, so masking sees original tags. A test asserts that a password input with child nodes is renamed and still masked. |
| T-jwf-05 | Tampering | renderer innerHTML sinks | mitigate | No new sink. The ADD sink moves into parseAddOpNode with only a static `<svg>`/`<math>` wrapper. Purity counts stay at diff.js 2 / index.js 2 / parser-safe.js 0, and the pin is updated in the same commit. |
| T-jwf-06 | Denial of service | style fingerprinting and re-collect | mitigate | Re-collect happens only on explicit dirty reasons, signature changes, healing, or at most every STYLE_FULL_RECONCILE_MS (2000 ms). Unchanged sources skip the second CSS scrub. Single diffs stay bounded by messageLimitBytes. |
| T-jwf-07 | Denial of service | messageLimitBytes above the relay cap | accept | The relay's 1 MiB cap is unchanged and authoritative (oversized frames drop there). The README tells relay users to keep the defaults; larger values are for local recorders. |
| T-jwf-08 | Tampering (stale mirror) | 32-bit FNV-1a fingerprint collision | accept | The fingerprint also covers length, ownerKind, order, href, media and disabled, so a collision is negligible, and the next snapshot re-seeds exactly. |
| T-jwf-SC | Tampering | package installs | accept | No new dependencies and no install tasks. The package legitimacy gate does not apply. |
</threat_model>

<verification>
- After each task, its targeted `node --test` files pass, then `npm test` is fully green (756 baseline plus new tests), and the differential oracle has no undeclared or stale entries.
- After Task 3, `npm run package:check` is green (full suite, generated types, publint, attw, pack dry run, package smoke).
- `git log --oneline a28f8bd..HEAD` shows exactly three commits, and `git log a28f8bd..HEAD --format=%B | grep -ci 'co-authored-by'` prints 0.
- `git status --short` shows nothing outside `.planning/quick/261202-jwf-playback-fidelity-send-only-changed-styl/`, and nothing was pushed (`git status -sb` shows no new upstream sync).
</verification>

<success_criteria>
- Chromium plus the inject bundle: 10 DOM-mutating frames on an unchanged CSSOM page produce 0 style-source ops (30 before); one insertRule produces exactly 1.
- Pruned snapshot sources arrive in the next flush, unregistered owners never trigger a fresh snapshot when a scope matches, and the mirror keeps stylesheet order.
- With `{ messageLimitBytes: 8 MiB, snapshotBudgetBytes: 4 MiB }`, a 1.2 MB-of-CSS page snapshot keeps every style source. With no options the oracle is unchanged.
- All 11 CONTEXT parser-hostile fixtures round-trip with equal tag trees and aligned nodeIds for snapshots and add ops, in jsdom and Chromium, and SVG add ops keep their namespace.
- Every new capture invariant is pinned in tests/inject-value-parity.test.js for both the module and the bundle.
- Three atomic, unpushed commits with no attribution lines.
</success_criteria>

<output>
Create `.planning/quick/261202-jwf-playback-fidelity-send-only-changed-styl/261202-jwf-SUMMARY.md` when done. Record the three commit hashes, the final test totals, whether a D29 ledger entry was needed, and any deviations from this plan.
</output>
