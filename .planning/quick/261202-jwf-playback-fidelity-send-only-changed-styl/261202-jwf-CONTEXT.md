# Quick task 261202-jwf — playback fidelity fixes (ships in 0.3.0)

These decisions are locked. They come from a forensic analysis of a real FSB
recording of a logged-in x.com session, made with the 0.3.0 capture and replayed
through the 0.3.0 player. 0.3.0 has never been published (npm has only 0.1.0 and
0.2.1), so these fixes ship inside 0.3.0 and the version stays 0.3.0.

## Evidence

- In 62.3 MiB of recording, 53.4 MiB (86%) was `style-source` diff ops. Of 1,196
  ops, almost all were exact repeats. One 526 KB stylesheet was sent 41 times with
  the same text.
- Of 18 snapshots, 10 lost about 615 KB of CSS each to the relay budget.
  `styleStrategy.sourceCount` was 14, but only 8 `styleSources` were shipped.
  After a seek the mirror was unstyled until the next resend, 50 s later.
- X's "Who to follow" renders a `<button>` inside a `<button>`. After the HTML
  reparse, the sidebar column was hoisted out of `<main>`, and the layout showed
  the sidebar left of the nav.
- YouTube's nested `<a>` changes the element count on reparse (50 add ops drifted).
  Pairing in `resetIdentityIndex` and `indexSubtree` is by preorder position, so
  later ops hit the wrong nodes.
- Add ops whose parent is an SVG element (`<clipPath>`, `<linearGradient>`) are
  parsed in an HTML `<template>` context, so they lose the SVG namespace.

## Fix 1: send only style sources that changed (capture + renderer)

**Root cause.** On every rAF flush, `flushMutations` calls
`reconcileAllKnownStyleScopes()`, which calls
`reconcileAdoptedStyleSheetsForScope()`. `document.adoptedStyleSheets` is `[]`,
which is truthy, so `queueStyleScopeReplacement()` re-serializes every sheet and
queues a full `replace` for each one, with no comparison.

**Must keep change detection.** The capture runs in an extension's ISOLATED
world. `patchCssStyleSheetMethods()` patches the isolated world's
`CSSStyleSheet.prototype`, so it never sees the page's main-world `insertRule`.
React Native Web, Emotion and similar libraries use `insertRule`. The brute-force
reconcile is the only thing catching those rules today.

**Decisions:**

1. Keep a per-session map of `sourceId` → fingerprint of the last source the
   viewer holds. The fingerprint covers `ownerKind`, `order`, `href`, `media`,
   `disabled`, plus the length and a fast 32-bit hash (FNV-1a or similar) of the
   sanitized `cssText`.
   - Clear the map in `beginStreamSession`.
   - Re-seed it on every snapshot with exactly the style sources the EMITTED
     payload carries, after budget pruning: the document `styleSources`, plus
     every `shadowRoots[].styleSources` and `frames[].styleSources`.
   - `queueStyleSourceChange('replace'|'upsert')` skips a source whose
     fingerprint equals the stored one. Otherwise it queues the change and
     stores the new fingerprint.
   - `'remove'` is queued only for a `sourceId` in the map, and deletes it.
2. Avoid per-frame serialization. Keep a cheap per-scope signature: for each
   entry from `styleSheetEntriesForScope`, its sheet identity (a WeakMap counter),
   `cssRules.length` (-1 when it throws), `disabled`, `media` and `href`.
   - On the periodic reconcile (reason `'adoptedStyleSheets'`), skip the scope
     when the signature is unchanged.
   - Explicit dirty reasons always re-collect: `style-text-mutated`,
     `link-attr-mutated`, `cssom-rule-mutated`.
   - Safety net: force a full re-collect at most once every 2000 ms
     (`STYLE_FULL_RECONCILE_MS`). It is still deduplicated by fingerprint, so it
     sends nothing unless something changed. This catches rule edits that keep
     the same count.
3. Heal pruned snapshots. After emitting a snapshot whose `styleSources`, or any
   shadow or frame `styleSources`, are fewer than the collected sources, queue a
   reconcile of those scopes at once. The missing sources then go out as
   style-source diffs in the next frame, both live and in recordings. Single
   diffs are still bounded by `messageLimitBytes`, see Fix 2.
4. `markStyleOwnerDirty` with an unregistered owner currently calls
   `sendCssomFreshSnapshot`, a full re-snapshot. Instead, resolve the owner's
   scope through `owner.getRootNode()` against `styleScopeRoots` and call
   `queueStyleScopeReplacement` for that scope. Fall back to the fresh snapshot
   only when no scope matches.
5. Renderer: `applyStyleSource` must keep cascade order. Today it removes the old
   element and APPENDS the new one at the end of `<head>`. That reorders sheets
   once only changed sources are sent.
   - Stamp `data-ps-style-order` in `installOneStyleSource`.
   - On replace, insert the new element where the old one was.
   - On a new source, insert before the first `[data-ps-style-source-id]` in the
     same root with a greater order, or append when there is none.

## Fix 2: a recording-sized snapshot budget (capture)

1. Add `createCapture` options `messageLimitBytes`, default
   `RELAY_PER_MESSAGE_LIMIT_BYTES`, and `snapshotBudgetBytes`, default
   `floor(messageLimitBytes * SNAPSHOT_BUDGET_FRACTION)`. Both must be positive
   finite numbers; ignore anything else. Clamp `snapshotBudgetBytes` to at most
   `messageLimitBytes`.
2. Replace every use of `SNAPSHOT_BUDGET_BYTES` and `RELAY_PER_MESSAGE_LIMIT_BYTES`
   inside `createCapture` with the instance values:
   - the `serializeDOM` truncation passes;
   - `pruneSnapshotSidecarsForBudget`;
   - `fitSnapshotPayloadForBudget`, including its hard reset;
   - `boundMutationDiffForBudget`, `sendMutationDiffs` and the subtree response
     cap.

   Keep the module-level imports, since they are the defaults. Keep the literal
   `next.styleSources.pop()` and the other strings that
   `tests/inject-value-parity.test.js` pins. With no options passed, the wire is
   unchanged and the differential oracle stays green.
3. Document both options in `src/capture/README.md`, in the option table, with
   guidance: relay users keep the defaults; local recorders such as FSB pass
   larger values (FSB will use 4 MiB / 8 MiB). Update the JSDoc and types.

## Fix 3: parser-safe serialization (capture + renderer + protocol)

A DOM built by scripts can hold nesting that HTML text cannot express. Both
renderer parse paths (the srcdoc snapshot, and `template.innerHTML` for add
ops, shadow roots and subtree responses) rewrite it.

1. Protocol: export `PARSER_SAFE_TAG = 'ps-node'` and
   `PARSER_SAFE_TAG_ATTR = 'data-ps-tag'` from `src/protocol/messages.js`.
2. Capture: add a single DFS pass over a detached clone,
   `neutralizeParserHostileNesting(root, cloneToNid, { rootContext })`.
   - It collects the elements to rename from the ORIGINAL clone structure, then
     renames them. Renaming means: create `ps-node`, copy every attribute, set
     `data-ps-tag=<lowercase original tag>`, move all child nodes, `replaceWith`,
     and move the `cloneToNid` entry to the placeholder. That keeps preorder and
     sidecar alignment.
   - First strip `data-ps-tag` from any page-owned `ps-node` in the clone.
   - Rules (renaming too much is harmless):
     a. Every `button`, `a`, `form` or `nobr` with an ancestor of the same tag
        (rename all inner ones, not only the nearest).
     b. Every `p` that is an ancestor of a block-closing element: address,
        article, aside, blockquote, center, details, dialog, dir, div, dl,
        fieldset, figcaption, figure, footer, header, hgroup, main, menu, nav,
        ol, p, search, section, summary, ul, h1–h6, pre, listing, form,
        plaintext, xmp, table, hr, li, dd, dt. Rename ALL such `p` ancestors.
     c. `h1`–`h6` whose parent element is a heading.
     d. `li` (or `dd`/`dt`) whose walk up the parents reaches an `li` (or
        `dd`/`dt`) before any "special" element other than address, div or p.
        Non-special elements, such as span or custom elements, do not stop the
        walk.
     e. `option`/`optgroup` whose parent is an `option`; `optgroup` whose parent
        is an `optgroup`; a `select` with any element descendant other than
        option, optgroup, hr, script or template.
     f. A `textarea`, `xmp` or `plaintext` with element children.
     g. A void element (img, input, br, hr, wbr, area, col, source, track) that
        has child nodes.
     h. Tables. A table whose structure the parser would change is renamed
        together with all its table-part descendants (tbody, thead, tfoot, tr,
        td, th, caption, colgroup, col), stopping at nested tables. The parser
        changes a table when:
        - an element child of `table` is not caption, colgroup, thead, tbody,
          tfoot, script, template, style or `input[type=hidden]` (this includes
          a bare `tr`, which gets an implied tbody);
        - a `colgroup` has element children other than col or template;
        - a section element has children other than tr, script or template;
        - a `tr` has children other than td, th, script or template;
        - there is non-whitespace text directly in table, section, tr or
          colgroup.

        Also rename stray table parts whose parent is invalid for them. The
        fragment root of add ops and subtree responses is EXEMPT here, because
        the `<template>` parse context accepts table parts at the root.
     i. `html`, `head`, `body` or `frameset` elements inside the clone.
   - Apply the pass at every serialization site, before the html string and the
     nodeIds sidecar are built:
     - the `serializeDOM` body clone, after the block and asset placeholder swaps;
     - the added-node wire clone (its `cloneToNid` is built at ~4202);
     - shadow-root payload clones (`collectShadowRootPayloads`);
     - frame body clones (`serializeFrameDocument`);
     - subtree-fetch response clones.
3. Renderer: add `restoreParserSafePlaceholders(root)`, shared, for example in a
   new `src/renderer/parser-safe.js`.
   - For each `ps-node[data-ps-tag]` in document order (one static
     querySelectorAll), when the tag is on a RESTORABLE allowlist:
     `doc.createElement(tag)` with the root's ownerDocument, copy the attributes
     except `data-ps-tag`, move the children, then `replaceWith`.
   - The allowlist is button, a, form, nobr, p, h1–h6, li, dd, dt, option,
     optgroup, select, textarea, xmp, plaintext, img, input, br, hr, wbr, area,
     col, source, track, table, tbody, thead, tfoot, tr, td, th, caption and
     colgroup.
   - Never script, iframe, object, embed, style, link, meta, base, html, head,
     body or frameset. Those stay generic `ps-node` elements.
   - Call it right after EVERY parse and BEFORE `sanitizeFragment` and identity
     pairing. The sites are: the snapshot `load` handler (before
     `sanitizeFragment(scrubDoc.body…)`), `installOneShadowRoot`,
     `installOneFrame`/`installFrames`, `handleSubtreeResponse`, the shadow-root
     replacement in `diff.js` (~84), and the ADD op in `diff.js` (~248, restore
     before reading `firstElementChild`).
   - Never add a new innerHTML sink. The purity scans pin the sanctioned ones.
4. Renderer, SVG and MathML add ops. In the `diff.js` ADD op, when the resolved
   parent is in the SVG namespace and not `foreignObject`, parse
   `'<svg>' + m.html + '</svg>'` and take the svg's element children. Do the same
   for a MathML parent with `<math>`. This also improves old recordings.

## Inject bundle and tests

- Mirror every capture-side change into the hand-maintained
  `src/adapters/playwright-inject.js`: the options, the fingerprints, the
  signature, healing, the owner-scope fallback, budget variables and the
  parser-safe pass. Add parity substrings to `tests/inject-value-parity.test.js`
  for each new invariant.
- Add tests:
  - Style sources: only changed ones are sent, insertRule-driven changes are
    detected through the count signature, removals work, the cascade order holds
    after a middle-source replace, pruned snapshots heal within one flush, and an
    unregistered owner reconciles its scope without a fresh snapshot.
  - Budgets: defaults are unchanged; custom budgets keep all style sources on a
    large page.
  - Parser-safe: build each hostile structure with DOM APIs (nested button
    followed by a sibling column, nested a, form in form, p>div, h2>h3,
    li>div>li, table>tr without tbody, td directly in tbody, div>tr, void element
    with children, select with rich content). Capture it, parse the html as the
    renderer does (jsdom's parse5 is spec-compliant), restore, and assert that
    the tag tree and parent links equal the live DOM and that nid pairing lines
    up. Cover snapshots and add ops, and add a Chromium (Playwright) end-to-end
    check that a nested-button page replays with correct structure.
  - SVG add op keeps the SVG namespace.
- Run the WHOLE suite (`npm test`, 756 tests before this task, all passing with
  Chromium installed). If the differential oracle flags a real per-message
  mismatch, add a ledger entry in `tests/differential/divergence-ledger.js`
  following the existing format.
- `npm run package:check` must pass, since publish.yml runs it.
- CHANGELOG: add these fixes to the unreleased 0.3.0 entry, under a Fixed
  section, in plain language.

## Constraints

- Work only in this PhantomStream worktree. Never touch the FSB repo around it.
- No git worktree isolation for agents. Commit atomically per task on the current
  branch (`ps-playback-fixes`). Do not push.
