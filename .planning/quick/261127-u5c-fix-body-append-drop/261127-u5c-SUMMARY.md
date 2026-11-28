---
phase: quick-261127-u5c-fix-body-append-drop
plan: 01
status: complete
subsystem: capture, renderer, protocol, differential-oracle
tags: [mutation-observer, node-identity, body-nid, differential-oracle, inject-bundle]

# Dependency graph
requires:
  - phase: 07 (node identity)
    provides: WeakMap identity mirror plus nodeIds sidecars that this fix extends with a reserved body id
provides:
  - "BODY_NID = 'body' reserved main-body identity exported from src/protocol/messages.js"
  - "Capture streams direct <body> children (add ops on BODY_NID) and <body> attr changes except style (attr ops on BODY_NID)"
  - "Main snapshots carry bodyNid: BODY_NID; the viewer indexes the mirror <body> under it"
  - "Inject bundle parity for Playwright, CDP, and bookmarklet sessions"
  - "Differential ledger D28 (documented mapping for the snapshot key, scenario-pinned mismatch for body-level ops)"
affects: [capture, renderer, playwright-inject, differential-oracle, docs]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Reserved non-numeric structural nid outside the nid counter (no sidecar renumbering)"
    - "Normalizer absorbs a new snapshot key only for its exact reserved value"

key-files:
  created:
    - tests/differential/scenarios/body-level-mutations.js
  modified:
    - src/protocol/messages.js
    - src/capture/index.js
    - src/adapters/playwright-inject.js
    - src/renderer/index.js
    - tests/capture-identity.test.js
    - tests/inject-value-parity.test.js
    - tests/semantic-addressing.test.js
    - tests/renderer-loopback.test.js
    - tests/differential/normalize.js
    - tests/differential/divergence-ledger.js
    - tests/differential/oracle.test.js
    - tests/differential/scenarios/basic-mutations.js
    - src/capture/README.md
    - src/renderer/README.md
    - docs/ARCHITECTURE.md
    - CHANGELOG.md

key-decisions:
  - "BODY_NID = 'body' (lowercase, non-numeric, consumes no counter value, so nodeIds numbering is byte-identical)"
  - "capture.getNodeId(document.body) stays null; body is never inserted into elementToNid/nidToElement"
  - "Body style attr ops are skipped at capture: the snapshot shell bodyStyle owns the mirror body's style"
  - "Bare text directly under <body> keeps the reference drop (a text op would flatten the mirror body)"
  - "Renderer indexes the mirror body under bodyNid only when that nid is not already paired (sidecar stays authoritative)"
  - "requestSubtree(BODY_NID) returns null before any lookup"

patterns-established:
  - "Reserved structural identity: a protocol constant plus a mutationTargetNid resolver used only for add-op parents and attr-op targets"

requirements-completed: [QUICK-261127-u5c]

# Metrics
duration: 20min
completed: 2026-11-27
---

# Quick Task 261127-u5c: Fix body append drop Summary

**Elements appended directly to `<body>` (toasts, modals, portals) and `<body>` attribute changes now reach the mirror via a reserved `BODY_NID = 'body'` identity, with nid numbering unchanged, body style left on the snapshot shell, and the oracle declaring the fix as ledger D28.**

## Performance

- **Duration:** about 20 min
- **Started:** 2026-11-28T06:07:21Z (UTC)
- **Completed:** 2026-11-28T06:27:46Z (UTC)
- **Tasks:** 3 of 3 (4 commits: Task 3 is split into a test commit and a docs commit, as planned)
- **Files modified:** 17 (1 created, 16 modified), exactly the plan's `files_modified` list

## Accomplishments

- Capture: `mutationTargetNid(target)` maps the main `document.body` to `BODY_NID` for the add-op parent and the attr-op target only. The `beforeNid`, rm, E2 text-childlist, and characterData lookups are unchanged. Body `style` ops are skipped. Every main snapshot (both the `budgetInput` and `snapshotPayload` literals) carries `bodyNid: BODY_NID`, and that key survives every budget pass via `Object.assign`.
- Inject bundle: mirrors the module byte for byte (inline `var BODY_NID = "body";`, the same resolver, call sites, style skip, and payload keys), enforced by a new parity needle test.
- Renderer: `resetIdentityIndex(targetDoc, nodeIds, bodyNid)` indexes the mirror `<body>` after sidecar pairing unless that nid is already paired. `requestSubtree(BODY_NID)` returns null and sends nothing. Older payloads without `bodyNid` index exactly as before, and a body-level op against them soft-fails as one stale miss.
- Oracle: `normalizeReservedBodyNidPair` absorbs the new SNAPSHOT key only when the reference lacks it and the extracted value is exactly `BODY_NID` (`D28-body-nid-snapshot-key`, documented mapping). The new `body-level-mutations` scenario keeps `D28-body-level-mutations` (mismatch) real and pinned. An empty-ledger test and a tamper test (`bodyNid: '1'`) prove both halves are exact and load-bearing.
- Docs: capture README identity paragraph plus entry E5, renderer README identity note, `requestSubtree` note, and entry R13 (range now R1-R13), an ARCHITECTURE sentence, and a CHANGELOG `## Unreleased` / `### Fixed` bullet. No version bump (package.json stays 0.2.1).

## Recorded decisions (as the plan's output section requires)

- **BODY_NID value:** `'body'`. It is non-numeric (the capture counter only yields `String(n)` for n >= 1) and consumes no counter value, so the first snapshot nid is still `'1'` and `BODY_NID` never appears in `nodeIds` (asserted).
- **getNodeId(document.body):** still returns `null`. `BODY_NID` is a structural anchor for body-level diffs, not an addressable element. Body is never inserted into `elementToNid`/`nidToElement`, so getNodeId, rm ops, subtree requests, shadow hosts, and characterData/E2 text ops keep their exact behavior. Capture still answers a `'body'` subtree request content-free `untracked`.
- **Nid-parser audit:** no code in `src/` or `tests/` parses nids numerically. The only `parseInt` hits are viewport width in `src/renderer/snapshot.js` and IPv6 hextets in `src/renderer/asset-policy.js`; there is no `Number(nid)` and no digit regex on nids. `src/protocol/remote-control.js` has no nid field at all (coordinate-only), so `BODY_NID` cannot become a remote-control target, and no code change was needed there. No relay or adapter code validates snapshot payload keys, so the new key passes through untouched.

## Task Commits

1. **Task 1: Reserve BODY_NID and stream body-level adds and attrs from capture and the inject bundle**: `2fe384a` fix(capture): stream body-level appends and body attribute changes via a reserved BODY_NID
2. **Task 2: Index the mirror body under the snapshot bodyNid in the renderer**: `628c29a` fix(renderer): index the mirror body under the snapshot bodyNid
3. **Task 3: Declare body-level mutations as ledger D28 in the oracle and document BODY_NID**:
   - `2664ff6` test(differential): declare body-level mutations as ledger D28
   - `8fd00d1` docs: document the reserved body identity (BODY_NID)

No commit carries a Co-Authored-By or AI attribution line (`git log --format=%B 7ea4681..HEAD | grep -ci co-authored-by` gives 0). The docs artifacts (this SUMMARY, STATE.md, PLAN.md) are left uncommitted for the orchestrator.

## Test Counts

| Checkpoint | `npm test` | Oracle (`tests/differential/oracle.test.js`) |
|---|---|---|
| Baseline (7ea4681) | 712 / 712 | 48 / 48 |
| After Task 1 (2fe384a) | 716 / 716 (+3 capture identity, +1 parity) | 48 / 48, zero ledger consultations outside pinned scenarios |
| After Task 2 (628c29a) | 719 / 719 (+2 semantic addressing, +1 loopback) | 48 / 48 |
| After Task 3 (2664ff6, 8fd00d1) | 723 / 723 (+4 oracle) | 52 / 52, D28-body-level-mutations matched and not stale |

`npm run types` exits 0. The generated `dist/types/protocol/messages.d.ts` exports `BODY_NID: "body"` and `bodyNid?: string` on `SnapshotPayload` (dist is gitignored). `git diff --stat 7ea4681 -- reference/` prints nothing.

## TDD Evidence

- Task 1 RED went in two steps. First the new tests failed at link time (`BODY_NID` not exported). After the protocol constant was added, the 4 new tests failed on behavior: `payload.bodyNid` was undefined, there were 0 add ops for the body toast, 0 attr ops for the body class, and the parity needles were missing. That is exactly the root-cause drop. GREEN came after the capture and bundle change.
- Task 2 RED: the indexing test failed because `resolveNode(BODY_NID)` was null, and the loopback test failed because the toast never appeared in the mirror (the "old viewer plus new capture" shape). The "tolerates snapshots without bodyNid" test passes before the fix by design (it pins backward compatibility and the collision guard). It is proven load-bearing below.
- Mutation checks, each reverted immediately:
  - Removing the renderer `!nidToNode.has(...)` collision guard fails "sidecar pairing stays authoritative for nid 1".
  - Removing the `requestSubtree` BODY_NID refusal fails "the body is a structural anchor" (a request id was returned).
  - Removing the capture body style skip fails the loopback style assertion: the mirror body style would become `overflow: hidden;` instead of the full computed shell style.

## Files Created/Modified

- `src/protocol/messages.js`: `BODY_NID` constant with JSDoc; DIFF_OP.ADD and AddDiffOp parentNid text; `SnapshotPayload.bodyNid`; `FramePayload.htmlNid`/`bodyNid`
- `src/capture/index.js`: `BODY_NID` import, `mutationTargetNid`, add-parent and attr-target call sites, body style skip, `bodyNid` on both snapshot literals, getNodeId comment
- `src/adapters/playwright-inject.js`: byte-for-byte mirror of the capture change with the inline constant
- `src/renderer/index.js`: `BODY_NID` import, `resetIdentityIndex` body indexing, load-listener call, `requestSubtree` refusal, ViewerHandle `requestSubtree` doc
- `tests/capture-identity.test.js`: 3 tests (snapshot bodyNid and numbering, body child add/insertBefore/rm, body attrs with the style/onclick/bare-text drops)
- `tests/inject-value-parity.test.js`: BODY_NID parity test (5 needles, a two-occurrence count, inline constant)
- `tests/semantic-addressing.test.js`: 2 viewer-only tests (body indexing plus ops, legacy tolerance plus nid collision)
- `tests/renderer-loopback.test.js`: end-to-end toast/banner/class/style test (zero stale misses, zero CONTROL.START)
- `tests/differential/normalize.js`: `normalizeReservedBodyNidPair` in the SNAPSHOT branch only
- `tests/differential/divergence-ledger.js`: `D28-body-nid-snapshot-key` (documented mapping, 14 scenarios) and `D28-body-level-mutations` (mismatch), plus the DIVERGENCES JSDoc
- `tests/differential/oracle.test.js`: scenario import, MATRIX entry, flipped-chain branch, empty-ledger and tamper tests, header comment
- `tests/differential/scenarios/body-level-mutations.js` (new): the one scenario that mutates `<body>`
- `tests/differential/scenarios/basic-mutations.js`: group-2 note now points at D28
- `src/capture/README.md`, `src/renderer/README.md`, `docs/ARCHITECTURE.md`, `CHANGELOG.md`: documentation

## Deviations from Plan

### Minor additions (no behavior change)

**1. [Rule 2 - Docs] ViewerHandle `requestSubtree` JSDoc names the BODY_NID null case**
- **Found during:** Task 2
- **Issue:** The public handle typedef (which feeds the generated `.d.ts` hosts read) listed the null cases without the new BODY_NID refusal.
- **Fix:** Extended the existing typedef sentence. Doc only.
- **Files modified:** src/renderer/index.js
- **Commit:** 628c29a

**2. [Rule 2 - Docs] skipElement note in capture README E5 and renderer README R13**
- **Found during:** Task 3
- **Issue:** The plan put the "host UI directly under `<body>` now streams, exclude it with `skipElement`" note only in the CHANGELOG. Before this fix, a same-page host that mounted UI directly under the body without the predicate was silently protected by the drop. That matters to readers of the capture and renderer READMEs too.
- **Fix:** One sentence in E5 and one clause in R13 pointing at the existing recursion-guard predicate.
- **Files modified:** src/capture/README.md, src/renderer/README.md
- **Commit:** 8fd00d1

**3. getNodeId comment mirrored into the inject bundle**
- Step 4 asked to mirror step 3 "byte for byte", and step 3 includes the getNodeId comment, so the bundle carries the same one-line comment. No logic change.

Otherwise the plan was executed as written.

### Execution notes

- Pre-commit checks: toplevel, not detached, and not on a protected branch were verified before every commit. The `worktree-agent-*` branch allow-list from the generic executor protocol does not apply, because the orchestrator assigned branch `record-playback` in this worktree.
- STATE.md and ROADMAP.md were not touched, per the orchestrator constraints (the orchestrator owns tracking and the docs commit).

## Known Stubs

None.

## Threat Flags

| Flag | File | Description |
|------|------|-------------|
| threat_flag: tampering (observation, not new in kind) | src/renderer/index.js | Once the mirror body is indexed, a non-conforming stream could address `rm` or `text` ops to BODY_NID and detach or flatten the sandboxed mirror body. Conforming capture never emits either (body is outside elementToNid, and text ops use getTrackedNodeId). A non-conforming stream can already do the equivalent to any top-level nid such as '1', so this is no new capability and needs no code change. `src/renderer/diff.js` was left untouched, as the plan requires. |

## Self-Check: PASSED

- FOUND: tests/differential/scenarios/body-level-mutations.js
- FOUND: .planning/quick/261127-u5c-fix-body-append-drop/261127-u5c-SUMMARY.md
- FOUND commits: 2fe384a, 628c29a, 2664ff6, 8fd00d1
- `npm test` 723/723, oracle 52/52, `npm run types` exit 0, `reference/` untouched, 0 attribution lines
