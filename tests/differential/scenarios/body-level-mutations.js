// tests/differential/scenarios/body-level-mutations.js -- focused scenario for
// mutations that target the main <body> itself (ledger entry D28, capture
// README entry E5, quick task 261127-u5c). This is the ONE scenario that
// mutates <body> directly: every other scenario deliberately avoids it,
// because the reference drops body-level mutations entirely. <body> never
// carries a nid in the reference, so its add-op parent and attr-target lookups
// fail and the record produces no op, no stale miss, and no resync. The
// extracted core addresses the main body as BODY_NID instead: direct body
// children emit add ops with parentNid BODY_NID, and body attribute changes
// other than style emit attr ops on BODY_NID. This scenario is what keeps D28
// real, declared, and pinned -- stale-entry detection at the end of
// oracle.test.js fails if D28 ever stops matching.

export const name = 'body-level-mutations';

/**
 * Drive body-level mutations against one capture side.
 * @param {{ window: Window, document: Document }} side  harness side handle
 * @param {(win: Window) => Promise<void>} settle        deterministic flush cadence
 */
export async function run(side, settle) {
  const { document } = side;

  // One settle per group is enough: neither side stamps live attributes for
  // these adds (the reference drops them before its processAddedNode, and
  // extracted identity lives in a WeakMap), so no echo flush can follow.

  // Group 1: a toast appended directly to <body>. Reference: dropped.
  // Extracted: one add op with parentNid BODY_NID and beforeNid null.
  const toast = document.createElement('div');
  toast.setAttribute('id', 'body-toast');
  toast.setAttribute('role', 'status');
  toast.textContent = 'Saved';
  document.body.appendChild(toast);
  await settle(side.window);

  // Group 2: a banner inserted before the first body element. Extracted: one
  // add op with parentNid BODY_NID whose beforeNid is the heading's nid.
  const banner = document.createElement('div');
  banner.setAttribute('id', 'body-banner');
  banner.textContent = 'Cookie banner';
  document.body.insertBefore(banner, document.getElementById('main-heading'));
  await settle(side.window);

  // Group 3: a class change on <body> itself. Extracted: one attr op on
  // BODY_NID.
  document.body.classList.add('modal-open');
  await settle(side.window);

  // Group 4: a style change on <body>. Both sides emit nothing: the
  // snapshot's computed shell bodyStyle owns the mirror body's style, so the
  // extracted core never streams body style.
  document.body.setAttribute('style', 'overflow: hidden;');
  await settle(side.window);
}
