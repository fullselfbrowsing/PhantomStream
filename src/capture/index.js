// PhantomStream capture core: DOM snapshot + MutationObserver diff streaming.
//
// Single-file extraction of the FSB reference implementation
// (reference/extension/dom-stream.js, shipped as FSB milestone v0.9.9.1).
// Behavior is ported verbatim (parity-only, decision D-11) with exactly two
// kinds of seams applied:
//
//   1. Transport seam (D-07): every chrome.runtime.sendMessage call becomes
//      transport.send(type, payload) on the host-injected Transport. Transport
//      errors are routed to the injected logger and NEVER propagate into the
//      capture path.
//   2. Options seams (D-08): the window.FSB namespace reads become injected
//      options — logger (console-backed default), overlayProvider (overlay
//      side-channel state, replaces FSB.actionGlowOverlay / FSB.highlightManager /
//      FSB.overlayState reads), skipElement (the "skip our own UI" predicate,
//      replaces isFsbOverlay).
//
// Lifecycle divergence (D-06, USER OVERRIDE — divergence-ledger entry D1):
// resume() re-arms observers and continues the SAME streamSessionId /
// snapshotId without re-serializing; the reference re-snapshots on resume.
// Mutations occurring while paused are missed by design (host contract).
//
// This module runs in any injection context (extension content script,
// addInitScript, bookmarklet, embedded SDK): window/document and friends are
// ambient globals dereferenced only inside createCapture and the functions it
// builds — never at module top level — so importing this file in bare Node is
// side-effect free.
//
// The 5-module split (serializer/differ/side-channels/session) is deliberately
// deferred beyond Phase 1 (D-10); parity against the reference, proven by the
// differential oracle, is the exit bar. Phase 8 replaces the inherited
// html.length truncation quirk with UTF-8 wire-byte budgeting for relay
// safety. Phase 3 SEC-01 DIVERGENCE: the
// sanitizeForWire chokepoint (a named inner function of createCapture) now
// strips on* handlers, dangerous URL schemes, srcdoc attributes and
// object/embed subtrees, and value-scrubs CSS on every serialization path --
// the reference stripped on* only on the html/body shells and passed
// javascript: URLs straight through. All strips are counted + logged (never
// silent), and ONLY detached clones / wire values are touched: the live
// observed page keeps its attributes and handlers.

import {
  RELAY_PER_MESSAGE_LIMIT_BYTES,
  SNAPSHOT_BUDGET_BYTES,
  SNAPSHOT_BUDGET_FRACTION,
  TRUNCATION_VIEWPORT_MULTIPLIER,
  SCROLL_THROTTLE_MS,
  MEDIA_SYNC_THROTTLE_MS,
  OVERLAY_THROTTLE_MS,
  MUTATION_STALE_THRESHOLD_MS,
  WATCHDOG_TICK_MS,
  INLINE_STYLE_MAX_BYTES,
  ASSET_DATA_URI_MAX_BYTES,
} from '../protocol/constants.js';
import {
  STREAM,
  CONTROL,
  DIFF_OP,
  BODY_NID,
  PARSER_SAFE_TAG,
  PARSER_SAFE_TAG_ATTR,
  createStreamSessionId,
} from '../protocol/messages.js';

// RELAY_PER_MESSAGE_LIMIT_BYTES is the relay's hard per-message cap;
// SNAPSHOT_BUDGET_BYTES is the 80% truncation budget derived from it
// (replaces the reference's inline Math.floor(limit * 0.8) computation).
// Both are imported, never redefined, so capture and relay stay in sync.
// They are the DEFAULTS: createCapture's messageLimitBytes and
// snapshotBudgetBytes options override them per instance for local recorders
// that never pass through a relay (quick task 261202-jwf), and every budget
// pass compares against those instance values.
void RELAY_PER_MESSAGE_LIMIT_BYTES;
void SNAPSHOT_BUDGET_BYTES;

// Cadence of the CSSOM full style re-collect safety net, in ms (quick task
// 261202-jwf, D 1.2). The per-flush reconcile skips a scope whose cheap
// signature is unchanged; at most once per this interval it re-collects every
// known scope anyway, which catches a rule edit that keeps cssRules.length.
// Fingerprints still dedupe the result, so an unchanged sheet sends nothing.
var STYLE_FULL_RECONCILE_MS = 2000; // 2 s

// Parser-safe serialization tag sets (quick task 261202-jwf, D 3.2). They
// mirror the HTML tree-construction rules that rewrite script-built nesting
// when serialized markup is parsed again; neutralizeParserHostileNesting reads
// them. Only HTML-namespace elements are renamed or count as matches.
var PARSER_SAFE_HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
var PARSER_SAFE_SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
var PARSER_SAFE_MATHML_NAMESPACE = 'http://www.w3.org/1998/Math/MathML';
// (a) an element of one of these tags inside a same-tag ancestor
var PARSER_SAFE_SAME_TAG = { button: true, a: true, form: true, nobr: true };
// (b) a start tag that closes an open <p>
var PARSER_SAFE_BLOCK_CLOSERS = {
  address: true, article: true, aside: true, blockquote: true, center: true,
  details: true, dialog: true, dir: true, div: true, dl: true, fieldset: true,
  figcaption: true, figure: true, footer: true, header: true, hgroup: true,
  main: true, menu: true, nav: true, ol: true, p: true, search: true,
  section: true, summary: true, ul: true, h1: true, h2: true, h3: true,
  h4: true, h5: true, h6: true, pre: true, listing: true, form: true,
  plaintext: true, xmp: true, table: true, hr: true, li: true, dd: true, dt: true
};
// (c) headings
var PARSER_SAFE_HEADINGS = { h1: true, h2: true, h3: true, h4: true, h5: true, h6: true };
// (d) the HTML "special" category, which stops the li/dd/dt scope walk
var PARSER_SAFE_SPECIAL = {
  address: true, applet: true, area: true, article: true, aside: true,
  base: true, basefont: true, bgsound: true, blockquote: true, body: true,
  br: true, button: true, caption: true, center: true, col: true,
  colgroup: true, dd: true, details: true, dir: true, div: true, dl: true,
  dt: true, embed: true, fieldset: true, figcaption: true, figure: true,
  footer: true, form: true, frame: true, frameset: true, h1: true, h2: true,
  h3: true, h4: true, h5: true, h6: true, head: true, header: true,
  hgroup: true, hr: true, html: true, iframe: true, img: true, input: true,
  keygen: true, li: true, link: true, listing: true, main: true,
  marquee: true, menu: true, meta: true, nav: true, noembed: true,
  noframes: true, noscript: true, object: true, ol: true, p: true,
  param: true, plaintext: true, pre: true, script: true, search: true,
  section: true, select: true, source: true, style: true, summary: true,
  table: true, tbody: true, td: true, template: true, textarea: true,
  tfoot: true, th: true, thead: true, title: true, tr: true, track: true,
  ul: true, wbr: true, xmp: true
};
var PARSER_SAFE_LIST_WALK_EXEMPT = { address: true, div: true, p: true };
var PARSER_SAFE_LI = { li: true };
var PARSER_SAFE_DD_DT = { dd: true, dt: true };
var PARSER_SAFE_SVG_INTEGRATION_POINTS = { foreignObject: true, desc: true, title: true };
var PARSER_SAFE_MATHML_INTEGRATION_POINTS = { mi: true, mo: true, mn: true, ms: true, mtext: true, 'annotation-xml': true };
// (e) the only element content a <select> keeps through a parse
var PARSER_SAFE_SELECT_CONTENT = { option: true, optgroup: true, hr: true, script: true, template: true };
// (f) elements whose content parses as text
var PARSER_SAFE_TEXT_ONLY = { textarea: true, xmp: true, plaintext: true };
// (g) void elements, which cannot hold child nodes in markup
var PARSER_SAFE_VOID = { img: true, input: true, br: true, hr: true, wbr: true, area: true, col: true, source: true, track: true };
// (h) table structure
var PARSER_SAFE_TABLE_PARTS = { caption: true, colgroup: true, col: true, thead: true, tbody: true, tfoot: true, tr: true, td: true, th: true };
var PARSER_SAFE_TABLE_CHILDREN = { caption: true, colgroup: true, thead: true, tbody: true, tfoot: true, script: true, template: true, style: true };
var PARSER_SAFE_VALID_PARENTS = {
  caption: { table: true },
  colgroup: { table: true },
  thead: { table: true },
  tbody: { table: true },
  tfoot: { table: true },
  tr: { thead: true, tbody: true, tfoot: true },
  td: { tr: true },
  th: { tr: true },
  col: { colgroup: true }
};
var PARSER_SAFE_PART_CHILDREN = {
  thead: { tr: true, script: true, template: true },
  tbody: { tr: true, script: true, template: true },
  tfoot: { tr: true, script: true, template: true },
  tr: { td: true, th: true, script: true, template: true },
  colgroup: { col: true, template: true }
};
// (i) document shell elements
var PARSER_SAFE_SHELL = { html: true, head: true, body: true, frameset: true };

// Attributes that need URL absolutification
var URL_ATTRS = ['src', 'href', 'action', 'poster', 'data'];

// Default computed style values to skip (reduces payload size)
// Keys are kebab-case to match getComputedStyle property iteration
var STYLE_DEFAULTS = {
  'display': 'block',
  'position': 'static',
  'opacity': '1',
  'visibility': 'visible',
  'overflow': 'visible',
  'transform': 'none',
  'box-shadow': 'none',
  'z-index': 'auto',
  'float': 'none',
  'clear': 'none',
  'cursor': 'auto',
  'pointer-events': 'auto',
  'text-decoration': 'none solid rgb(0, 0, 0)',
  'text-align': 'start',
  'vertical-align': 'baseline',
  'font-style': 'normal',
  'font-variant': 'normal',
  'text-transform': 'none',
  'white-space': 'normal',
  'word-break': 'normal',
  'overflow-wrap': 'normal',
  'list-style-type': 'disc',
  'border-collapse': 'separate',
  'resize': 'none'
};

// Curated list of ~85 CSS properties that matter for visual fidelity.
// Replaces iterating all 300+ computed properties which crushed performance
// on heavy pages (YouTube DOM fetch took 45s). Per D-04.
var CURATED_PROPS = [
  // Layout & Box Model
  'display', 'position', 'top', 'right', 'bottom', 'left',
  'float', 'clear', 'box-sizing',
  'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height',
  'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  // Flexbox
  'flex-direction', 'flex-wrap', 'justify-content', 'align-items', 'align-self',
  'align-content', 'flex-grow', 'flex-shrink', 'flex-basis', 'order', 'gap',
  // Grid
  'grid-template-columns', 'grid-template-rows', 'grid-column', 'grid-row',
  'grid-auto-flow', 'grid-gap', 'column-gap', 'row-gap',
  // Visual
  'background-color', 'background-image', 'background-position', 'background-size',
  'background-repeat', 'color', 'opacity', 'visibility',
  'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
  'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
  'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
  'border-radius',
  'border-top-left-radius', 'border-top-right-radius',
  'border-bottom-left-radius', 'border-bottom-right-radius',
  'box-shadow', 'outline', 'outline-color', 'outline-style', 'outline-width',
  // Typography
  'font-family', 'font-size', 'font-weight', 'font-style', 'font-variant',
  'line-height', 'letter-spacing', 'word-spacing', 'text-align', 'text-decoration',
  'text-transform', 'text-indent', 'text-overflow', 'white-space', 'word-break',
  'overflow-wrap',
  // Overflow & Clipping
  'overflow', 'overflow-x', 'overflow-y', 'clip', 'clip-path',
  // Transform & Transition
  'transform', 'transform-origin', 'transition', 'animation',
  // Table
  'border-collapse', 'border-spacing', 'table-layout',
  // List
  'list-style-type', 'list-style-position',
  // Misc
  'z-index', 'cursor', 'pointer-events', 'user-select',
  'vertical-align', 'resize', 'object-fit', 'object-position',
  'content', 'direction', 'unicode-bidi'
];

var SHELL_PROPS = [
  'background-color', 'background-image', 'background-position', 'background-size',
  'background-repeat', 'color', 'font-family', 'font-size', 'font-weight',
  'font-style', 'font-variant', 'line-height', 'letter-spacing', 'word-spacing',
  'text-align', 'text-transform', 'direction', 'unicode-bidi',
  'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'overflow', 'overflow-x', 'overflow-y', 'box-sizing'
];

// =========================================================================
// SEC-01 sanitization pure helpers (module scope; absolutifyUrl shape:
// string in, string out, early-return guards, exception-to-identity).
// Blocklist policy per the Phase 3 CONTEXT locked decision: fidelity-first,
// allowlist explicitly rejected -- benign content passes byte-identical.
// =========================================================================

/**
 * Remove every character with code <= 0x20 (C0 controls + space) from a
 * string. Browsers' URL parsers strip tab/LF/CR anywhere in a URL and trim
 * leading/trailing C0-or-space, so an obfuscated "jav\tascript:" normalizes
 * to a live javascript: URL at navigation time; stripping the FULL <= 0x20
 * range before scheme-matching is strictly more aggressive than the parser,
 * closing the whitespace-obfuscation class (threat T-03-02).
 * @param {string} value
 * @returns {string}
 */
function stripLowChars(value) {
  var out = '';
  for (var i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x20) out += value.charAt(i);
  }
  return out;
}

/**
 * True when a URL-ish attribute value carries a script-capable scheme:
 * javascript:, vbscript:, or data:text/html. The check runs AFTER stripping
 * chars <= 0x20 (see stripLowChars) and is case-insensitive. data:image/*
 * values are allowed (canvas swaps and inline images depend on them); the
 * scheme list is centralized HERE -- one place to add schemes.
 * @param {string} value
 * @returns {boolean}
 */
function hasDangerousScheme(value) {
  if (!value || typeof value !== 'string') return false;
  var compact = stripLowChars(value).toLowerCase();
  return compact.indexOf('javascript:') === 0
    || compact.indexOf('vbscript:') === 0
    || compact.indexOf('data:text/html') === 0;
}

/**
 * Count UTF-8 bytes of a string (module-scope twin of the createCapture-inner
 * utf8ByteLength; both exist because classifyAssetRef is a pure module-level
 * export and the inner degrade hooks reuse it). Surrogate pairs count as 4
 * bytes; lone surrogates as 3.
 * @param {string} text
 * @returns {number}
 */
function assetUtf8ByteLength(text) {
  var str = String(text == null ? '' : text);
  var bytes = 0;
  for (var i = 0; i < str.length; i++) {
    var code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < str.length) {
      var next = str.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Classify an asset URL by FETCHABILITY (Phase 12 ASST-04). This is a control
 * distinct from hasDangerousScheme (injection): a URL can be injection-safe yet
 * non-shareable as a mirrored reference. Two non-shareable classes degrade to a
 * dimensioned placeholder at capture so a dead/blob reference never reaches the
 * wire and one giant inline image cannot blow the per-message cap:
 *   - `blob:`/origin-local object URLs (always non-shareable -- they are
 *     origin-local and dead at the cross-origin viewer);
 *   - `data:` URIs whose UTF-8 byte length exceeds `capBytes`.
 * Everything else (http/https, small inline `data:`, relative URLs that
 * absolutify) is shareable and passes through untouched -- benign small `data:`
 * icons stay byte-identical (Pitfall 5: no over-degrade).
 * @param {string} url            the (resolved or raw) asset reference
 * @param {number} capBytes       byte cap for inline `data:` (ASSET_DATA_URI_MAX_BYTES)
 * @returns {{ok: true}|{ok: false, reason: 'blob'|'oversized-data'}}
 */
export function classifyAssetRef(url, capBytes) {
  if (!url || typeof url !== 'string') return { ok: true };
  // Match the whitespace-obfuscation discipline of hasDangerousScheme: a
  // "blo\tb:" or " data:" form normalizes at parse time, so strip <= 0x20
  // before scheme-matching.
  var compact = stripLowChars(url).toLowerCase();
  if (compact.indexOf('blob:') === 0) {
    return { ok: false, reason: 'blob' };
  }
  if (compact.indexOf('data:') === 0) {
    var cap = capBytes || 0;
    if (assetUtf8ByteLength(url) > cap) {
      return { ok: false, reason: 'oversized-data' };
    }
  }
  return { ok: true };
}

/**
 * Pure predicate (Phase 12 ASST-03): true only when a resolved `currentSrc`
 * is present AND differs from the resolved plain `src`, i.e. a responsive
 * `srcset`/`<picture>` actually negotiated a non-default variant worth pinning.
 * Empty `currentSrc` (jsdom returns "") never enriches; an equal value never
 * enriches (plain `<img src>` stays byte-identical on the wire).
 * @param {string} resolvedCurrentSrc  absolutified currentSrc
 * @param {string} resolvedSrc         absolutified src
 * @returns {boolean}
 */
export function currentSrcDiffers(resolvedCurrentSrc, resolvedSrc) {
  if (!resolvedCurrentSrc || typeof resolvedCurrentSrc !== 'string') return false;
  if (resolvedCurrentSrc === '') return false;
  return resolvedCurrentSrc !== (resolvedSrc || '');
}

/**
 * Minimal srcset candidate parser for the URL+descriptor forms this project
 * emits. Unlike split(','), it keeps commas inside data:image URLs attached
 * to the URL token, so a benign data candidate cannot turn into a bogus
 * relative fetch candidate when one hostile sibling forces a rebuild.
 * @param {string} srcset
 * @returns {{url: string, descriptor: string}[]}
 */
function parseSrcsetCandidates(srcset) {
  var raw = String(srcset == null ? '' : srcset);
  var out = [];
  var i = 0;
  while (i < raw.length) {
    while (i < raw.length && /[\s,]/.test(raw.charAt(i))) i++;
    var urlStart = i;
    var isData = raw.slice(i, i + 5).toLowerCase() === 'data:';
    while (i < raw.length
        && !/\s/.test(raw.charAt(i))
        && (isData || raw.charAt(i) !== ',')) {
      i++;
    }
    var url = raw.slice(urlStart, i);
    while (i < raw.length && /\s/.test(raw.charAt(i))) i++;
    var descriptorStart = i;
    while (i < raw.length && raw.charAt(i) !== ',') i++;
    var descriptor = raw.slice(descriptorStart, i).trim();
    if (url) out.push({ url: url, descriptor: descriptor });
    if (raw.charAt(i) === ',') i++;
  }
  return out;
}

function formatSrcsetCandidate(candidate) {
  return candidate.descriptor ? candidate.url + ' ' + candidate.descriptor : candidate.url;
}

/**
 * Neutralize dangerous-scheme candidate URLs inside a srcset value
 * (comma-separated URL + descriptor entries). Returns the ORIGINAL string
 * untouched when no candidate is dangerous, so benign srcset values stay
 * byte-identical (separator re-joining only happens on the hostile path).
 * @param {string} srcset
 * @returns {string}
 */
function scrubSrcset(srcset) {
  if (!srcset) return srcset;
  try {
    var entries = parseSrcsetCandidates(srcset);
    var kept = [];
    var changed = false;
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].url && hasDangerousScheme(entries[i].url)) {
        changed = true;
        continue;
      }
      kept.push(formatSrcsetCandidate(entries[i]));
    }
    return changed ? kept.join(', ') : srcset;
  } catch (e) {
    return srcset;
  }
}

/**
 * Targeted CSS value scrub (CONTEXT decision: value scrub, not a CSS
 * parser). Applied to head <style> text, style attribute values, and (plan
 * 03-01 Task 2) style attr-op values. Four passes, each leaving benign CSS
 * byte-identical and each idempotent (re-scrubbing scrubbed output is a
 * no-op):
 *   1. url() whose EXPLICIT scheme is not http/https/data:image* has its
 *      contents replaced with about:blank. NO-scheme url() values
 *      (relative paths, fragments, query-only) are ALLOWED: they resolve
 *      against the document base -- which is never a dangerous scheme --
 *      and rewriting them would break relative-asset fidelity (CONTEXT
 *      fidelity-first decision).
 *   2. expression( occurrences are removed (legacy IE script-in-CSS).
 *   3. -moz-binding declarations are removed (legacy XBL script binding).
 *   4. CSS import statements survive ONLY with an explicit http(s) target
 *      (an import pulls a whole stylesheet -- script-equivalent blast
 *      radius -- so the conservative rule wins over relative fidelity);
 *      and the literal sequence "</style" is rewritten to "<\/style"
 *      (CSS string-escape, preserving evaluated string values) so captured
 *      CSS can never break out of the viewer's style tag.
 *   5. Markup-breakout strip: any remaining tag-like sequence
 *      (< + optional / + letter ... up to > or end) is REMOVED, iterated to
 *      a fixpoint. This closes the namespace-confusion mXSS class (threat
 *      T-03-03, Pitfall 4): a MathML/SVG-confused parse can leave hostile
 *      markup (e.g. "</math><img onerror=...>") as RAW TEXT inside a style
 *      element, where a context-shifted re-parse materializes it as real
 *      elements. '<' is not valid anywhere in CSS syntax outside quoted
 *      strings and the legacy CDO token "<!--" (preserved -- '!' is not a
 *      tag start), so benign CSS passes byte-identical; content strings
 *      that embed literal markup are a deliberately accepted fidelity loss.
 * @param {string} css
 * @returns {string}
 */
function scrubCssText(css) {
  if (!css || typeof css !== 'string') return css;
  try {
    var out = css;
    // Pass 1: url() scheme scrub (quoted forms may contain parens; the
    // unquoted form ends at the first close-paren like the CSS tokenizer).
    out = out.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'][^)]*))?\s*\)/gi,
      function (match, dq, sq, bare) {
        var inner = dq !== undefined ? dq : (sq !== undefined ? sq : (bare || ''));
        var compact = stripLowChars(inner);
        var schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.\-]*):/.exec(compact);
        if (!schemeMatch) return match; // no explicit scheme: allowed (base-relative)
        var scheme = schemeMatch[1].toLowerCase();
        if (scheme === 'http' || scheme === 'https') return match;
        if (scheme === 'data' && /^data:image\//i.test(compact)) return match;
        return 'url(about:blank)';
      });
    // Pass 2: expression( removal.
    out = out.replace(/expression\s*\(/gi, '');
    // Pass 3: -moz-binding declaration removal (up to the next ; or }).
    out = out.replace(/-moz-binding[^;}]*/gi, '');
    // Pass 4a: @import scheme gate (statement removed unless explicit http(s)).
    out = out.replace(/@import\b[^;]*(;|$)/gi, function (stmt) {
      return /^@import\s+(?:url\(\s*)?['"]?\s*https?:/i.test(stmt) ? stmt : '';
    });
    // Pass 4b: </style breakout neutralization (string-escape rewrite runs
    // BEFORE the markup strip so evaluated string values are preserved for
    // the canonical breakout; the escaped "<\/style" no longer matches the
    // tag-like pattern below).
    out = out.replace(/<\/style/gi, '<\\/style');
    // Pass 5: markup-breakout strip, iterated to a fixpoint so adversarial
    // nesting ("<i<img x>mg ...") cannot reassemble a tag across passes.
    var tagLike = /<\/?[a-zA-Z][^>]*(?:>|$)/g;
    for (;;) {
      var next = out.replace(tagLike, '');
      if (next === out) break;
      out = next;
    }
    return out;
  } catch (e) {
    return css;
  }
}

/**
 * rrweb-compatible default text mask (SEC-03, 03-RESEARCH Pattern 5 / Code
 * Examples; cited from rrweb-snapshot snapshot.ts:
 * textContent.replace(/[\S]/g, '*')). Every non-whitespace character becomes
 * '*'; whitespace and string length are preserved so masked text keeps its
 * layout shape. Idempotent: masking masked output is a no-op.
 * @param {string} text
 * @returns {string}
 */
function defaultMaskText(text) {
  return String(text).replace(/[\S]/g, '*');
}

/**
 * The host-injected message sink. `send` mirrors the fire-and-forget
 * semantics of the reference's messaging call: the capture core never awaits
 * delivery and never lets a transport failure propagate into the capture
 * path (errors are routed to the injected logger instead — D-07).
 *
 * The implementation is injected rather than imported so this module works
 * in any runtime and injection context (same pattern as the LZCodec seam in
 * src/protocol/envelope.js).
 *
 * @typedef {Object} Transport
 * @property {(type: string, payload: Object) => void} send
 *   Deliver one wire message. `type` is a STREAM.* protocol type; `payload`
 *   is the message payload (snapshot object, mutation batch, etc.).
 * @property {() => void} [flush]
 *   Optional: drain any host-side buffering. Defaults to a no-op; invoked
 *   once at the end of stop().
 */

/**
 * @typedef {Object} CaptureLogger
 * @property {(...args: *) => void} info
 * @property {(...args: *) => void} warn
 * @property {(...args: *) => void} error
 */

/**
 * Overlay side-channel state returned by an overlayProvider. `glow` and
 * `progress` are the reference built-ins; every OTHER own enumerable key is
 * forwarded on the wire as a custom overlay kind (Phase 2 VIEW-04 pass-
 * through -- see broadcastOverlayState and README entry E1). The identity
 * keys `streamSessionId` / `snapshotId` are reserved: the capture core
 * stamps them after the provider keys, so a provider can never overwrite
 * stream identity.
 * @typedef {Object} OverlayState
 * @property {Object|null} [glow]      Action-highlight rect/state, or null
 * @property {Object|null} [progress]  Progress-card state, or null
 */

/**
 * @typedef {Object} CaptureOptions
 * @property {Transport} transport
 *   Required. Factory throws Error('transport-send-required') when
 *   transport.send is not a function (factory-time validation may throw;
 *   the capture path after start never does).
 * @property {CaptureLogger} [logger]
 *   Optional. Defaults to a console-backed logger.
 * @property {(() => OverlayState|null)} [overlayProvider]
 *   Optional. Called by the overlay broadcaster to read host overlay state.
 *   ALL own enumerable provider keys are forwarded as overlay kinds (custom
 *   kinds included); glow/progress default null when omitted; the identity
 *   keys (streamSessionId / snapshotId) are reserved and never overwritten.
 *   Default null: overlay messages carry { glow: null, progress: null },
 *   preserving the reference's wire shape when no overlay system is present.
 * @property {(el: Element) => boolean} [skipElement]
 *   Optional. Predicate marking elements the host wants excluded from
 *   capture (its own UI). Default returns false (nothing skipped).
 *   Applied ancestor-inclusively (closest()-like, reference parity): an
 *   element is excluded when the predicate matches it OR any of its
 *   ancestors, and skipped subtrees receive NO node-id assignment during
 *   serialization -- a root-only predicate (e.g. el.id === 'my-overlay')
 *   therefore excludes its whole subtree from both snapshots and diffs.
 * @property {string} [blockSelector]
 *   Optional (SEC-03). CSS selector: matching elements are replaced on the
 *   wire by a dimension-preserving placeholder carrying ONLY rr_width /
 *   rr_height (px, from the live rect) and the nid -- no attributes, no
 *   children, no text; mutations anywhere inside a blocked subtree emit
 *   nothing. Invalid selectors THROW Error('invalid-mask-selector') at
 *   factory time (fail closed and loud -- a silently dropped mask selector
 *   would be a privacy leak).
 * @property {string} [maskTextSelector]
 *   Optional (SEC-03). CSS selector: text of matching elements AND their
 *   descendants is masked (default mask: '*' per non-whitespace character,
 *   whitespace and length preserved -- rrweb-compatible). Same factory-time
 *   validation as blockSelector.
 * @property {boolean} [maskInputs]
 *   Optional (SEC-03), default false. When true, ALL input/textarea/select
 *   values are masked. Independent of this option, input[type=password]
 *   values are ALWAYS masked (non-configurable rrweb-parity default).
 * @property {(text: string, element: Element) => string} [maskTextFn]
 *   Optional (SEC-03). Custom text mask (rrweb signature). A THROWING fn
 *   falls back to the default asterisk mask -- raw text never leaks.
 * @property {(text: string, element: Element) => string} [maskInputFn]
 *   Optional (SEC-03). Custom input-value mask (rrweb signature). Same
 *   fail-closed containment as maskTextFn.
 * @property {string} [maskMediaSelector]
 *   Optional (MSEC-03). CSS selector: matching <video>/<audio>/asset elements
 *   omit their URL from the wire and degrade to the dimension-only block
 *   placeholder (the blockSelector placeholder path), AND emit NO STREAM.MEDIA
 *   state (the media-tracker skip predicates also gate on this selector). The
 *   privacy control for "mirror nothing about this media -- not its URL, not
 *   its playback timeline." Invalid selectors THROW Error('invalid-mask-
 *   selector') at factory time, exactly like blockSelector/maskTextSelector.
 * @property {boolean} [maskAssetUrls]
 *   Optional (MSEC-03), default false. When true, strip a documented token/PII
 *   query-param denylist (AWS SigV4/SigV2, GCP signed-URL, Azure SAS, and a
 *   generic token/secret/auth set -- case-insensitive, exact-name OR denied
 *   prefix) from asset/media URLs before the wire. Functional params (w, h, q,
 *   format, v, id, t, ...) survive. A URL with no denylisted param is emitted
 *   BYTE-IDENTICAL (the original string, never URL.toString() normalization),
 *   so off-by-default keeps the wire byte-identical (the differential oracle is
 *   unaffected). See TOKEN_PARAM_DENYLIST + docs/SECURITY.md for the exact list.
 * @property {(url: string, ctx: {attr: string, tag: string, nid: string, kind: ('image'|'media')}) => (string|null)} [maskAssetUrlFn]
 *   Optional (MSEC-03). Custom asset/media URL redactor; takes precedence over
 *   maskAssetUrls. A returned string replaces the URL on the wire; null BLOCKS
 *   the URL (the attribute is removed -> the viewer never fetches it); a THROW
 *   FAILS CLOSED -> block (logged, treated as null -- never raised, never the
 *   raw URL). Stricter than maskTextFn: a thrown text mask falls back to the
 *   asterisk default, but a thrown URL redactor blocks (a half-redacted URL
 *   that the viewer then fetches is worse than no URL).
 * @property {number} [messageLimitBytes]
 *   Optional (quick task 261202-jwf), default RELAY_PER_MESSAGE_LIMIT_BYTES
 *   (1 MiB). The largest wire message this capture emits, in UTF-8 bytes of
 *   the JSON payload: it governs the snapshot hard reset, single mutation
 *   diffs, mutation chunking and subtree responses. Only a positive finite
 *   number is accepted; any other value falls back to the default. Relay
 *   users keep the default, because the relay drops messages over 1 MiB;
 *   local recorders that never pass through a relay (FSB records with 8 MiB)
 *   may raise it.
 * @property {number} [snapshotBudgetBytes]
 *   Optional (quick task 261202-jwf), default
 *   floor(messageLimitBytes * SNAPSHOT_BUDGET_FRACTION). The budget the
 *   snapshot truncation passes and sidecar pruning aim for, in UTF-8 wire
 *   bytes. Only a positive finite number is accepted; any other value falls
 *   back to the default. Clamped to at most messageLimitBytes. Relay users
 *   keep the default; local recorders may raise it (FSB records with 4 MiB)
 *   so large pages keep every stylesheet.
 */

/**
 * @typedef {Object} CaptureHandle
 * @property {() => void} start   Fresh session: mint ids, snapshot, observe.
 * @property {() => void} stop    Stop observers (final flush included).
 * @property {() => void} pause   Stop observers, keep the session alive.
 * @property {() => void} resume  Re-arm observers; same session, no snapshot.
 * @property {(element: Element) => string|null} getNodeId
 *   getNodeId(element) -> string|null
 *   Return the active PhantomStream nid for a tracked live element, or null
 *   for untracked, skipped, disconnected, or inactive-session nodes.
 */

/**
 * Create a capture instance bound to the ambient window/document.
 *
 * All reference module state lives in this closure, so multiple captures can
 * coexist in one process (each against its own globals). No DOM access
 * happens at module import time; the ambient globals are dereferenced when
 * the factory and its functions run.
 *
 * @param {CaptureOptions} config
 * @returns {CaptureHandle}
 */
export function createCapture(config) {
  var cfg = config || {};
  var transport = cfg.transport;
  // Factory-time validation is the one place allowed to throw (D-07);
  // everything after start() routes errors to the logger instead.
  if (!transport || typeof transport.send !== 'function') {
    throw new Error('transport-send-required');
  }
  var logger = cfg.logger || {
    info: function () { console.info.apply(console, arguments); },
    warn: function () { console.warn.apply(console, arguments); },
    error: function () { console.error.apply(console, arguments); }
  };
  var overlayProvider = cfg.overlayProvider || null;
  var hostSkipElement = (typeof cfg.skipElement === 'function')
    ? cfg.skipElement
    : null;
  var skipElement = hostSkipElement || function () { return false; };
  var styleMode = cfg.styleMode === 'cssom' ? 'cssom' : 'computed';
  var fetchStylesheet = typeof cfg.fetchStylesheet === 'function'
    ? cfg.fetchStylesheet
    : null;

  // Per-instance budgets (quick task 261202-jwf, D 2.1). Only positive finite
  // numbers are accepted; anything else falls back to the relay-sized
  // defaults, so with no options the wire is unchanged. The snapshot budget
  // never exceeds the message limit, or the hard reset in
  // fitSnapshotPayloadForBudget would empty an over-budget snapshot instead
  // of pruning it.
  function positiveFiniteOption(value) {
    return typeof value === 'number' && isFinite(value) && value > 0 ? value : null;
  }
  var messageLimitBytes = positiveFiniteOption(cfg.messageLimitBytes) || RELAY_PER_MESSAGE_LIMIT_BYTES;
  var snapshotBudgetBytes = positiveFiniteOption(cfg.snapshotBudgetBytes) || Math.floor(messageLimitBytes * SNAPSHOT_BUDGET_FRACTION);
  snapshotBudgetBytes = Math.min(snapshotBudgetBytes, messageLimitBytes);

  // SEC-03 privacy-masking config (plan 03-03, rrweb-compatible vocabulary
  // per 03-RESEARCH Pattern 5). Every option defaults OFF: with no masking
  // config the wire is byte-identical to the unmasked output. The one
  // non-configurable rule: input[type=password] values are ALWAYS masked
  // regardless of these options. Selectors are compiled (validated) ONCE here
  // at factory time -- an invalid selector THROWS Error('invalid-mask-
  // selector') from compileMaskSelector (factory-time validation is the one
  // allowed throwing site, the transport-send-required precedent above;
  // silent masking failure would be a privacy leak, so misconfiguration
  // fails closed and LOUD). Runtime matcher errors are contained
  // per-element instead (Pitfall 6: capture never wedges).
  var maskInputs = cfg.maskInputs === true;
  var maskTextFn = (typeof cfg.maskTextFn === 'function') ? cfg.maskTextFn : null;
  var maskInputFn = (typeof cfg.maskInputFn === 'function') ? cfg.maskInputFn : null;
  var blockSelector = compileMaskSelector(cfg.blockSelector);
  var maskTextSelector = compileMaskSelector(cfg.maskTextSelector);
  // MSEC-03 asset/media URL masking (plan 15-01). Same off-by-default + one-
  // allowed-throw-site discipline as the SEC-03 family above: maskMediaSelector
  // is compiled (validated) here so an invalid selector fails closed and LOUD;
  // maskAssetUrls/maskAssetUrlFn default OFF so the wire stays byte-identical
  // (the differential oracle is unaffected). maskAssetUrlFn fails closed at
  // RUNTIME to BLOCK (see maskAssetUrlForWire), the safeMaskText precedent
  // adapted for URLs (a half-redacted URL the viewer fetches is worse than none).
  var maskMediaSelector = compileMaskSelector(cfg.maskMediaSelector);
  var maskAssetUrls = cfg.maskAssetUrls === true;
  var maskAssetUrlFn = (typeof cfg.maskAssetUrlFn === 'function') ? cfg.maskAssetUrlFn : null;

  /**
   * Ancestor-inclusive form of the skipElement seam (reference parity:
   * isFsbOverlay in reference/extension/dom-stream.js 266-276 used
   * closest('[data-fsb-overlay]'), so descendants of a skipped element were
   * excluded WITHOUT node-id assignment). Returns true when the host
   * predicate matches el or any of its ancestor elements, so a root-only
   * host predicate (e.g. el.id === 'my-overlay') excludes the whole subtree
   * exactly like the reference. With no host predicate this returns false
   * without walking -- wire-identical to the default seam.
   *
   * @param {Element} el
   * @returns {boolean}
   */
  function skipElementWithAncestors(el) {
    if (!hostSkipElement) return false;
    var node = el;
    while (node) {
      try {
        if (hostSkipElement(node)) return true;
      } catch (err) {
        // Host predicate errors are contained like the transport and
        // overlayProvider seams (D-07): route to the logger and treat the
        // element as not-skipped. The capture path never throws after the
        // factory, and one bad predicate call must never lose a whole
        // mutation batch.
        logger.error('[DOM Stream] skipElement predicate failed', err);
        return false;
      }
      node = node.parentElement;
    }
    return false;
  }

  /**
   * Exception-contained direct (non-ancestor) form of the skipElement seam,
   * used where the serializer mirrors the reference's own-element check.
   * Same containment contract as skipElementWithAncestors: predicate errors
   * go to the injected logger and the element is treated as not-skipped.
   *
   * @param {Element} el
   * @returns {boolean}
   */
  function safeSkipElement(el) {
    try {
      return skipElement(el);
    } catch (err) {
      logger.error('[DOM Stream] skipElement predicate failed', err);
      return false;
    }
  }

  /**
   * Deliver one message through the injected transport. Mirrors the
   * reference's send pattern (synchronous try/catch plus a rejection
   * handler on any returned promise) with errors routed to the logger;
   * transport failures never propagate into the capture path (D-07).
   * @param {string} type
   * @param {Object} payload
   */
  function safeSend(type, payload) {
    try {
      var result = transport.send(type, payload);
      if (result && typeof result.catch === 'function') {
        result.catch(function (err) {
          logger.error('[DOM Stream] transport send failed', err);
        });
      }
    } catch (err) {
      logger.error('[DOM Stream] transport send failed', err);
    }
  }

  /**
   * Optional host flush hook (typeof-guarded no-op default). Invoked once at
   * the end of stop() so buffering hosts get a deterministic drain point;
   * with the default no-op this is wire-invisible.
   */
  function safeFlush() {
    try {
      if (typeof transport.flush === 'function') {
        var result = transport.flush();
        if (result && typeof result.catch === 'function') {
          result.catch(function (err) {
            logger.error('[DOM Stream] transport flush failed', err);
          });
        }
      }
    } catch (err) {
      logger.error('[DOM Stream] transport flush failed', err);
    }
  }

  // --- Module state (reference lines 13-34, now per-factory closure state) ---
  var streaming = false;
  var mutationObserver = null;
  var batchTimer = null;
  var pendingMutations = [];
  var nextNodeId = 1;
  var elementToNid = new WeakMap();
  var nidToElement = new Map();
  var scrollHandler = null;
  var lastScrollSend = 0;
  var dialogRelayActive = false;
  var lastOverlayBroadcast = 0;
  var streamSessionId = '';
  var currentSnapshotId = 0;
  var lastDrainTs = 0;
  var staleFlushCount = 0;
  var watchdogTimer = null;
  var observedShadowRoots = new WeakSet();
  var observedFrameDocuments = new Map();
  var frameDocumentToNid = new WeakMap();
  var frameLoadListeners = new Map();
  var valueCaptureActive = false;
  var valueListenerRoots = new WeakSet();
  var valueListenerRecords = [];
  // Media tracker bookkeeping (STREAM.MEDIA). Mirrors the value-tracker's
  // root-set/records pair (above): media events do NOT bubble, so listeners
  // are PER-ELEMENT and must be explicitly torn down. mediaTracked maps a live
  // <video>/<audio> to its bound listener handlers + per-element lastMediaSend
  // throttle stamp; mediaTrackedRecords is the iteration order for teardown.
  var mediaTrackingActive = false;
  var mediaTracked = new Map();
  var mediaTrackedRecords = [];
  var nativeAttachShadow = null;
  var attachShadowProto = null;
  var pendingStyleSourceChanges = new Map();
  var styleSourceRegistry = new Map();
  var styleOwnerToSourceKey = typeof WeakMap === 'function' ? new WeakMap() : null;
  var styleScopeRoots = new Map();
  // CSSOM dedupe state (quick task 261202-jwf, D 1.1 / D 1.2), per session:
  // styleSourceFingerprints maps sourceId -> fingerprint of the source the
  // viewer holds, seeded from every emitted snapshot; styleScopeSignatures maps
  // styleScopeKey -> cheap scope signature; styleSheetIdentities gives each
  // CSSStyleSheet a stable counter for those signatures.
  var styleSourceFingerprints = new Map();
  var styleScopeSignatures = new Map();
  var styleSheetIdentities = typeof WeakMap === 'function' ? new WeakMap() : null;
  var nextStyleSheetIdentity = 1;
  var lastFullStyleReconcileAt = 0;
  var nativeCssStyleSheetMethods = null;
  var flushingMutations = false;

  // SEC-01 sanitization strip counters (closure state, staleFlushCount
  // pattern). Lifecycle is PER-SESSION (03-RESEARCH.md Pitfall 3): reset in
  // beginStreamSession only, never per snapshot or per flush, so strip
  // totals accumulate across one whole stream session. The masked* pair is
  // incremented by the SEC-03 masking pass (plan 03-03) through the same
  // chokepoint.
  var sanitizeCounters = {
    strippedHandlers: 0,  // on* handler attributes removed
    blockedUrlSchemes: 0, // javascript:/vbscript:/data:text/html values neutralized
    blockedSubtrees: 0,   // object/embed subtrees dropped + srcdoc attrs dropped
    cssScrubs: 0,         // CSS values rewritten by scrubCssText
    maskedTextNodes: 0,   // (plan 03-03) maskTextSelector-matched text masked
    maskedInputs: 0,      // (plan 03-03) masked input values
    maskedAssetUrls: 0    // (plan 15-01) asset/media URLs stripped/redacted/blocked
  };

  function beginStreamSession() {
    // Entropy is supplied here so the protocol helper stays pure; the wire
    // format ('stream_<ts36>_<rand>') matches the reference byte-for-byte.
    streamSessionId = createStreamSessionId(
      Date.now(),
      Math.random().toString(36).slice(2, 8)
    );
    currentSnapshotId = Date.now();
    // SEC-01: per-session counter reset (the ONLY reset site -- see the
    // declaration comment for the lifecycle rationale).
    sanitizeCounters.strippedHandlers = 0;
    sanitizeCounters.blockedUrlSchemes = 0;
    sanitizeCounters.blockedSubtrees = 0;
    sanitizeCounters.cssScrubs = 0;
    sanitizeCounters.maskedTextNodes = 0;
    sanitizeCounters.maskedInputs = 0;
    sanitizeCounters.maskedAssetUrls = 0;
    pendingStyleSourceChanges.clear();
    styleSourceRegistry.clear();
    styleScopeRoots.clear();
    styleOwnerToSourceKey = typeof WeakMap === 'function' ? new WeakMap() : null;
    styleSourceFingerprints.clear();
    styleScopeSignatures.clear();
    styleSheetIdentities = typeof WeakMap === 'function' ? new WeakMap() : null;
    lastFullStyleReconcileAt = 0;
  }

  function getCurrentStreamMetadata() {
    return {
      streamSessionId: streamSessionId || '',
      snapshotId: currentSnapshotId || 0
    };
  }

  function attachStreamMetadata(payload) {
    return Object.assign({}, payload || {}, getCurrentStreamMetadata());
  }

  function ensureNodeId(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return null;
    var existing = elementToNid.get(element);
    if (existing) return existing;
    var nid = String(nextNodeId++);
    elementToNid.set(element, nid);
    nidToElement.set(nid, element);
    return nid;
  }

  function reserveNodeId() {
    nextNodeId++;
  }

  function getTrackedNodeId(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return null;
    var nid = elementToNid.get(element);
    if (!nid) return null;
    if (nidToElement.get(nid) !== element) return null;
    return nid;
  }

  // Resolve the nid a childList add op uses as its parent, or an attributes
  // op uses as its target (quick task 261127-u5c). The MAIN document <body>
  // never receives a counter nid (the snapshot sidecar starts below it), so
  // it resolves to the reserved BODY_NID; every other node resolves exactly
  // as getTrackedNodeId does. Main document only: same-origin frame bodies
  // are different elements that already carry counter nids from
  // serializeFrameDocument. The body is deliberately kept out of
  // elementToNid/nidToElement, so getNodeId, rm ops, subtree requests, and
  // shadow hosts never see it. Used only for the add-op parent and the
  // attr-op target: text ops keep getTrackedNodeId because a text op applies
  // as textContent = text and would flatten the whole mirror body.
  function mutationTargetNid(target) {
    if (target && target === document.body) return BODY_NID;
    return getTrackedNodeId(target);
  }

  function clearNodeMirror() {
    elementToNid = new WeakMap();
    nidToElement.clear();
  }

  function forgetSubtreeIdentity(root) {
    if (!root || root.nodeType !== Node.ELEMENT_NODE) return;
    var nodes = [root];
    if (root.querySelectorAll) {
      var descendants = root.querySelectorAll('*');
      for (var i = 0; i < descendants.length; i++) nodes.push(descendants[i]);
    }
    for (var n = 0; n < nodes.length; n++) {
      var nid = elementToNid.get(nodes[n]);
      if (nid) {
        elementToNid.delete(nodes[n]);
        if (nidToElement.get(nid) === nodes[n]) nidToElement.delete(nid);
      }
    }
  }

  function assignNodeId(original, clone, cloneToNid) {
    var nid = ensureNodeId(original);
    if (nid && clone && clone.nodeType === Node.ELEMENT_NODE && cloneToNid) {
      cloneToNid.set(clone, nid);
    }
    return nid;
  }

  function cloneElementsWithNodeIds(root, cloneToNid) {
    var out = [];
    if (!root || !cloneToNid) return out;
    var walker = root.ownerDocument.createTreeWalker(
      root,
      NodeFilter.SHOW_ELEMENT,
      null
    );
    var el;
    while ((el = walker.nextNode())) {
      if (cloneToNid.has(el)) out.push(el);
    }
    return out;
  }

  function buildNodeIdSidecar(root, cloneToNid, includeRoot) {
    var nodeIds = [];
    if (!root || !cloneToNid) return nodeIds;
    if (includeRoot && root.nodeType === Node.ELEMENT_NODE && cloneToNid.has(root)) {
      nodeIds.push(cloneToNid.get(root));
    }
    var walker = root.ownerDocument.createTreeWalker(
      root,
      NodeFilter.SHOW_ELEMENT,
      null
    );
    var el;
    while ((el = walker.nextNode())) {
      if (cloneToNid.has(el)) nodeIds.push(cloneToNid.get(el));
    }
    return nodeIds;
  }

  function mutationObserverOptions() {
    return {
      childList: true,
      attributes: true,
      characterData: true,
      subtree: true,
      attributeOldValue: true
    };
  }

  function isOpenShadowRoot(root) {
    return !!(root
      && root.nodeType === Node.DOCUMENT_FRAGMENT_NODE
      && root.host
      && root.mode === 'open');
  }

  function elementsUnderRoot(root) {
    var elements = [];
    if (!root) return elements;
    if (root.nodeType === Node.ELEMENT_NODE) elements.push(root);
    if (root.querySelectorAll) {
      var descendants = root.querySelectorAll('*');
      for (var i = 0; i < descendants.length; i++) elements.push(descendants[i]);
    }
    return elements;
  }

  function getMutationShadowHost(target) {
    if (!target || typeof target.getRootNode !== 'function') return null;
    var root = target.getRootNode();
    if (!isOpenShadowRoot(root)) return null;
    return root.host || null;
  }

  function shadowSlotAssignment(root) {
    if (!root || !root.querySelectorAll) return 'none';
    var slots = root.querySelectorAll('slot');
    var hasDefault = false;
    var hasNamed = false;
    for (var i = 0; i < slots.length; i++) {
      if (slots[i].getAttribute('name')) hasNamed = true;
      else hasDefault = true;
    }
    if (hasNamed) return 'named';
    if (hasDefault) return 'default';
    return 'none';
  }

  function prepareShadowClone(root, container, cloneToNid) {
    var liveDescendants = root && root.querySelectorAll ? root.querySelectorAll('*') : [];
    var cloneDescendants = container.querySelectorAll('*');
    var baseDoc = root && root.ownerDocument ? root.ownerDocument : document;
    for (var i = 0; i < liveDescendants.length; i++) {
      var live = liveDescendants[i];
      var clone = cloneDescendants[i];
      if (!clone) continue;
      if (wireDroppedWithAncestors(live) || skipElementWithAncestors(live)) {
        if (clone.parentNode) clone.parentNode.removeChild(clone);
        continue;
      }
      if (blockedWithAncestors(live.parentElement)) continue;
      var nid = ensureNodeId(live);
      if (nid) cloneToNid.set(clone, nid);
      for (var a = 0; a < URL_ATTRS.length; a++) {
        var val = clone.getAttribute(URL_ATTRS[a]);
        if (val) clone.setAttribute(URL_ATTRS[a], absolutifyUrl(val, baseDoc));
      }
      var srcset = clone.getAttribute('srcset');
      if (srcset) clone.setAttribute('srcset', absolutifySrcset(srcset, baseDoc));
      if (styleMode !== 'cssom') captureComputedStyles(live, clone);
    }
  }

  function serializeOpenShadowRoot(host, hostNid) {
    if (!host || !host.shadowRoot || !hostNid) return null;
    var root = host.shadowRoot;
    if (!isOpenShadowRoot(root)) return null;

    var ownerDoc = host.ownerDocument || document;
    var container = ownerDoc.createElement('div');
    for (var child = root.firstChild; child; child = child.nextSibling) {
      container.appendChild(child.cloneNode(true));
    }

    var cloneToNid = new Map();
    prepareShadowClone(root, container, cloneToNid);
    var subtreeResult = sanitizeForWire('subtree', {
      root: container,
      liveRoot: root,
      cloneToNid: cloneToNid
    });
    if (subtreeResult && subtreeResult.drop) return null;
    neutralizeParserHostileNesting(container, cloneToNid, { rootContext: 'container' });

    var shadowPayload = {
      hostNid: String(hostNid),
      mode: 'open',
      html: container.innerHTML || '',
      nodeIds: buildNodeIdSidecar(container, cloneToNid, false),
      slotAssignment: shadowSlotAssignment(root)
    };
    if (styleMode === 'cssom') {
      var shadowCssom = collectCssomStyleSourcesForScope(
        ownerDoc,
        { kind: 'shadow', hostNid: String(hostNid) },
        { root: root }
      );
      shadowPayload.styleSources = shadowCssom.sources;
      shadowPayload.styleStrategy = shadowCssom.strategy;
    }
    return shadowPayload;
  }

  function collectShadowRootPayloads(root, hostNodeIds, excludedHostNodeIds) {
    var payloads = [];
    var allowed = null;
    if (Array.isArray(hostNodeIds)) {
      allowed = new Set();
      for (var h = 0; h < hostNodeIds.length; h++) allowed.add(String(hostNodeIds[h]));
    }
    var excluded = null;
    if (excludedHostNodeIds && typeof excludedHostNodeIds.has === 'function') {
      excluded = excludedHostNodeIds;
    }

    function visit(treeRoot) {
      var elements = elementsUnderRoot(treeRoot);
      for (var i = 0; i < elements.length; i++) {
        var el = elements[i];
        if (!el || !el.shadowRoot || !isOpenShadowRoot(el.shadowRoot)) continue;
        var hostNid = getTrackedNodeId(el) || ensureNodeId(el);
        if (!hostNid) continue;
        if (allowed && !allowed.has(String(hostNid))) continue;
        if (excluded && excluded.has(String(hostNid))) continue;
        var payload = serializeOpenShadowRoot(el, hostNid);
        if (payload) payloads.push(payload);
        if (allowed && payload && Array.isArray(payload.nodeIds)) {
          for (var n = 0; n < payload.nodeIds.length; n++) {
            allowed.add(String(payload.nodeIds[n]));
          }
        }
        visit(el.shadowRoot);
      }
    }

    visit(root);
    return payloads;
  }

  function observeOpenShadowRoot(root) {
    if (!mutationObserver || !isOpenShadowRoot(root)) return;
    if (observedShadowRoots.has(root)) return;
    try {
      mutationObserver.observe(root, mutationObserverOptions());
      observedShadowRoots.add(root);
      addValueListenerRoot(root);
    } catch (err) {
      logger.error('[DOM Stream] shadow root observe failed', err);
      return;
    }
    observeOpenShadowRoots(root);
  }

  function observeOpenShadowRoots(root) {
    var elements = elementsUnderRoot(root);
    for (var i = 0; i < elements.length; i++) {
      if (elements[i].shadowRoot && isOpenShadowRoot(elements[i].shadowRoot)) {
        observeOpenShadowRoot(elements[i].shadowRoot);
      }
    }
  }

  function safeFrameSrc(src, baseDoc) {
    if (!src) return '';
    try {
      var baseHref = baseDoc && baseDoc.location ? baseDoc.location.href : location.href;
      return new URL(src, baseHref).href;
    } catch (err) {
      return '';
    }
  }

  function safeFrameOrigin(src, baseDoc) {
    if (!src) return '';
    try {
      var baseHref = baseDoc && baseDoc.location ? baseDoc.location.href : location.href;
      return new URL(src, baseHref).origin;
    } catch (err) {
      return '';
    }
  }

  function classifyFrame(iframe) {
    var doc = null;
    try {
      doc = iframe && iframe.contentDocument;
    } catch (err) {
      logger.warn('[DOM Stream] iframe contentDocument unavailable', {
        reason: 'cross-origin-or-inaccessible'
      });
    }
    if (doc && doc.documentElement && doc.body) {
      return { kind: 'same-origin', document: doc };
    }
    var src = iframe && iframe.getAttribute ? iframe.getAttribute('src') || '' : '';
    var baseDoc = iframe && iframe.ownerDocument ? iframe.ownerDocument : document;
    return {
      kind: 'cross-origin',
      label: 'Cross-origin iframe',
      src: safeFrameSrc(src, baseDoc),
      origin: safeFrameOrigin(src, baseDoc)
    };
  }

  function appendStyleDeclaration(clone, declaration) {
    if (!clone || !declaration) return;
    var existing = clone.getAttribute('style') || '';
    var suffix = declaration.charAt(declaration.length - 1) === ';'
      ? declaration
      : declaration + ';';
    clone.setAttribute('style', existing ? existing + ';' + suffix : suffix);
  }

  function prepareIframeWireShell(live, clone) {
    if (!clone || clone.nodeType !== Node.ELEMENT_NODE) return;
    clone.removeAttribute('src');
    clone.removeAttribute('srcdoc');
    captureComputedStyles(live, clone);
    appendStyleDeclaration(clone, 'pointer-events:none');
    sanitizeForWire('element', { orig: live, clone: clone });
  }

  function prepareIframeWireShellsForClone(liveRoot, wireRoot) {
    var liveElements = elementsUnderRoot(liveRoot);
    var cloneElements = elementsUnderRoot(wireRoot);
    for (var i = 0; i < liveElements.length && i < cloneElements.length; i++) {
      var live = liveElements[i];
      var clone = cloneElements[i];
      var tag = clone && clone.tagName ? String(clone.tagName).toLowerCase() : '';
      if (tag === 'iframe') prepareIframeWireShell(live, clone);
    }
  }

  function collectStylesheetsFrom(doc) {
    var stylesheets = [];
    if (!doc || !doc.querySelectorAll) return stylesheets;
    var links = doc.querySelectorAll('head link[rel="stylesheet"]');
    for (var s = 0; s < links.length; s++) {
      var href = links[s].getAttribute('href');
      if (!href) continue;
      var sheetHref = absolutifyUrl(href, doc);
      if (hasDangerousScheme(sheetHref)) {
        sanitizeCounters.blockedUrlSchemes++;
      } else {
        stylesheets.push(sheetHref);
      }
    }
    return stylesheets;
  }

  function collectInlineStylesFrom(doc) {
    var inlineStyles = [];
    if (!doc || !doc.querySelectorAll) return inlineStyles;
    var styleTags = doc.querySelectorAll('head style');
    for (var st = 0; st < styleTags.length; st++) {
      var cssText = styleTags[st].textContent;
      if (cssText && cssText.length < INLINE_STYLE_MAX_BYTES) {
        inlineStyles.push(sanitizeForWire('css', { css: cssText }).css);
      }
    }
    return inlineStyles;
  }

  function cloneStyleScope(scope) {
    var s = scope || {};
    var out = { kind: s.kind || 'document' };
    if (s.hostNid !== undefined && s.hostNid !== null) out.hostNid = String(s.hostNid);
    if (s.frameNid !== undefined && s.frameNid !== null) out.frameNid = String(s.frameNid);
    return out;
  }

  function styleScopeKey(scope) {
    var s = scope || {};
    if (s.kind === 'shadow') return 'shadow:' + String(s.hostNid || '');
    if (s.kind === 'frame') return 'frame:' + String(s.frameNid || '');
    return 'document';
  }

  function makeStyleSourceId(scope, order, ownerKind, ownerNid) {
    var prefix = styleScopeKey(scope);
    var suffix = ownerNid !== undefined && ownerNid !== null && String(ownerNid) !== ''
      ? ':' + String(ownerNid)
      : '';
    return prefix + ':' + String(order || 0) + ':' + String(ownerKind || 'style') + suffix;
  }

  function cssRulesToText(ruleList) {
    var rules = [];
    if (!ruleList) return '';
    for (var i = 0; i < ruleList.length; i++) {
      if (ruleList[i] && ruleList[i].cssText) rules.push(String(ruleList[i].cssText));
    }
    return rules.join('\n');
  }

  function sanitizeCssTextForSource(cssText) {
    return sanitizeForWire('css', { css: String(cssText || '') }).css;
  }

  function buildStyleStrategy(mode, sources) {
    var list = Array.isArray(sources) ? sources : [];
    var fallbackCount = 0;
    var computedFallbackCount = 0;
    var approxCssBytes = 0;
    for (var i = 0; i < list.length; i++) {
      var source = list[i] || {};
      if (source.fallback) fallbackCount++;
      if (source.fallback && source.fallback.reason === 'computed-fallback') {
        computedFallbackCount++;
      }
      approxCssBytes += source.approxBytes || wireByteLength(source.cssText || '');
    }
    return {
      mode: mode || 'computed',
      sourceCount: list.length,
      fallbackCount: fallbackCount,
      computedFallbackCount: computedFallbackCount,
      approxCssBytes: approxCssBytes
    };
  }

  // 32-bit FNV-1a over UTF-16 code units (quick task 261202-jwf, D 1.1). Not a
  // security hash: it only tells whether the viewer already holds a source.
  function fnv1a32(text) {
    var str = String(text || '');
    var hash = 0x811c9dc5; // FNV-1a 32-bit offset basis
    for (var i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193); // FNV-1a 32-bit prime
    }
    return (hash >>> 0).toString(16);
  }

  // Fingerprint of a style source as the viewer holds it: ownerKind, order,
  // href, media, disabled, plus the length and FNV-1a hash of its cssText.
  // Callers pass the source as collected (the same once-sanitized text a
  // snapshot carries), so an unchanged source never pays a second CSS scrub.
  function styleSourceFingerprint(source) {
    var s = source || {};
    var cssText = String(s.cssText || '');
    return [
      s.ownerKind || '',
      s.order,
      s.href || '',
      s.media || '',
      s.disabled ? 1 : 0,
      cssText.length,
      fnv1a32(cssText)
    ].join('|');
  }

  function safeStylesheetHref(href, doc) {
    if (!href) return '';
    var resolved = absolutifyUrl(String(href), doc);
    if (!resolved || hasDangerousScheme(resolved)) {
      if (resolved) sanitizeCounters.blockedUrlSchemes++;
      return '';
    }
    return resolved;
  }

  function ownerKindForStyleNode(node, adopted) {
    if (adopted) return 'adopted';
    var tag = node && node.tagName ? String(node.tagName).toLowerCase() : '';
    if (tag === 'link') return 'link';
    if (tag === 'style') return 'style';
    return adopted ? 'adopted' : 'constructable';
  }

  function styleOwnerHref(ownerNode, sheet, doc) {
    var href = '';
    if (ownerNode && typeof ownerNode.getAttribute === 'function') {
      href = ownerNode.getAttribute('href') || '';
    }
    if (!href && sheet && sheet.href) href = sheet.href;
    return safeStylesheetHref(href, doc);
  }

  function styleOwnerMedia(ownerNode, sheet) {
    if (ownerNode && typeof ownerNode.getAttribute === 'function') {
      return String(ownerNode.getAttribute('media') || '');
    }
    try {
      if (sheet && sheet.media && sheet.media.mediaText) return String(sheet.media.mediaText || '');
    } catch (err) { /* media is best-effort metadata */ }
    return '';
  }

  function styleOwnerDisabled(ownerNode, sheet) {
    if (ownerNode && typeof ownerNode.disabled === 'boolean') return ownerNode.disabled;
    if (sheet && typeof sheet.disabled === 'boolean') return sheet.disabled;
    return false;
  }

  function fallbackCssForScope(root) {
    var css = [];
    var elements = elementsUnderRoot(root && root.body ? root.body : root);
    for (var i = 0; i < elements.length; i++) {
      var styleText = collectComputedStyleText(elements[i], CURATED_PROPS);
      if (!styleText) continue;
      css.push('*{');
      css.push(styleText);
      css.push('}');
      break;
    }
    return css.join('');
  }

  function styleSheetEntriesForScope(doc, root) {
    var entries = [];
    var seen = typeof WeakSet === 'function' ? new WeakSet() : null;
    var queryRoot = root && root.querySelectorAll ? root : doc;
    var nodes = [];
    if (queryRoot && queryRoot.querySelectorAll) {
      nodes = queryRoot.querySelectorAll('link[rel="stylesheet"], style');
    }
    for (var n = 0; n < nodes.length; n++) {
      var node = nodes[n];
      var sheet = node.sheet || null;
      if (sheet && seen) seen.add(sheet);
      entries.push({ sheet: sheet, ownerNode: node, adopted: false });
    }
    var adopted = [];
    try {
      adopted = root && root.adoptedStyleSheets ? root.adoptedStyleSheets : [];
    } catch (err) {
      adopted = [];
    }
    for (var a = 0; a < adopted.length; a++) {
      var adoptedSheet = adopted[a];
      if (!adoptedSheet) continue;
      if (seen && seen.has(adoptedSheet)) continue;
      if (seen) seen.add(adoptedSheet);
      entries.push({ sheet: adoptedSheet, ownerNode: null, adopted: true });
    }
    return entries;
  }

  function styleSheetIdentity(sheet) {
    if (!sheet || !styleSheetIdentities) return 0;
    var identity = styleSheetIdentities.get(sheet);
    if (!identity) {
      identity = nextStyleSheetIdentity++;
      styleSheetIdentities.set(sheet, identity);
    }
    return identity;
  }

  // Cheap per-scope signature (quick task 261202-jwf, D 1.2): per stylesheet
  // entry, its sheet identity, cssRules.length (-1 when unreadable), disabled,
  // media and RAW href. It never serializes rules, so the per-flush reconcile
  // costs no CSS text. It reads the raw href attribute instead of calling
  // styleOwnerHref, which counts blocked URL schemes as a side effect.
  function styleScopeSignature(doc, root) {
    var entries = styleSheetEntriesForScope(doc, root);
    var parts = [];
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i] || {};
      var sheet = entry.sheet || null;
      var ownerNode = entry.ownerNode || null;
      var ruleCount = -1;
      try {
        ruleCount = sheet && sheet.cssRules ? sheet.cssRules.length : -1;
      } catch (err) {
        ruleCount = -1; // cross-origin sheets throw on cssRules
      }
      var rawHref = '';
      if (ownerNode && typeof ownerNode.getAttribute === 'function') {
        rawHref = ownerNode.getAttribute('href') || '';
      }
      if (!rawHref && sheet && sheet.href) rawHref = String(sheet.href);
      parts.push([
        styleSheetIdentity(sheet),
        ruleCount,
        styleOwnerDisabled(ownerNode, sheet) ? 1 : 0,
        styleOwnerMedia(ownerNode, sheet),
        rawHref
      ].join(','));
    }
    return parts.join(';');
  }

  function sourceFromStyleSheetEntry(entry, scope, order, doc, root) {
    var e = entry || {};
    var ownerKind = ownerKindForStyleNode(e.ownerNode, e.adopted);
    var href = styleOwnerHref(e.ownerNode, e.sheet, doc);
    var cssText = '';
    var fallback = null;
    var sourceId = makeStyleSourceId(scope, order, ownerKind, '');
    var media = styleOwnerMedia(e.ownerNode, e.sheet);
    var disabled = styleOwnerDisabled(e.ownerNode, e.sheet);

    try {
      if (e.sheet && e.sheet.cssRules) {
        cssText = cssRulesToText(e.sheet.cssRules);
      } else if (e.ownerNode && String(e.ownerNode.tagName || '').toLowerCase() === 'style') {
        cssText = String(e.ownerNode.textContent || '');
      }
    } catch (err) {
      fallback = { reason: 'cssRules-blocked' };
    }

    if (cssText) {
      cssText = sanitizeCssTextForSource(cssText);
    } else if (fallback && href) {
      fallback = { reason: 'href-relinked' };
    } else if (fallback && fetchStylesheet) {
      try {
        var fetched = fetchStylesheet({ href: href || '', scope: cloneStyleScope(scope), ownerKind: ownerKind });
        var fetchedCss = typeof fetched === 'string'
          ? fetched
          : (fetched && typeof fetched.css === 'string' ? fetched.css : '');
        if (fetchedCss) {
          cssText = sanitizeCssTextForSource(fetchedCss);
          fallback = { reason: 'adapter-fetch' };
        }
      } catch (err2) {
        logger.warn('[DOM Stream] cssom fetch failed', {
          reason: 'adapter-fetch-failed',
          ownerKind: ownerKind
        });
      }
    }

    if (!cssText && !href) {
      cssText = sanitizeCssTextForSource(fallbackCssForScope(root));
      ownerKind = 'fallback';
      fallback = { reason: 'computed-fallback' };
      sourceId = makeStyleSourceId(scope, order, ownerKind, '');
    }

    return {
      sourceId: sourceId,
      scope: cloneStyleScope(scope),
      ownerKind: ownerKind,
      order: order,
      href: href || null,
      media: media,
      disabled: disabled,
      cssText: cssText || '',
      fallback: fallback,
      approxBytes: wireByteLength(cssText || '')
    };
  }

  function registerStyleSource(source, entry, doc, root) {
    if (!source || !source.sourceId) return;
    var key = String(source.sourceId);
    styleSourceRegistry.set(key, {
      source: source,
      entry: entry || null,
      scope: cloneStyleScope(source.scope),
      doc: doc || document,
      root: root || doc || document
    });
    if (styleOwnerToSourceKey) {
      if (entry && entry.ownerNode) styleOwnerToSourceKey.set(entry.ownerNode, key);
      if (entry && entry.sheet) styleOwnerToSourceKey.set(entry.sheet, key);
    }
  }

  function collectCssomStyleSourcesForScope(doc, scope, options) {
    var opts = options || {};
    var root = opts.root || doc;
    var sources = [];
    if (styleMode !== 'cssom' || !doc) {
      return { sources: sources, strategy: buildStyleStrategy('computed', sources) };
    }
    var entries = styleSheetEntriesForScope(doc, root);
    for (var i = 0; i < entries.length; i++) {
      var source = sourceFromStyleSheetEntry(entries[i], scope, i, doc, root);
      sources.push(source);
      registerStyleSource(source, entries[i], doc, root);
    }
    if (!sources.length) {
      var fallback = {
        sourceId: makeStyleSourceId(scope, 0, 'fallback', ''),
        scope: cloneStyleScope(scope),
        ownerKind: 'fallback',
        order: 0,
        href: null,
        media: '',
        disabled: false,
        cssText: sanitizeCssTextForSource(fallbackCssForScope(root)),
        fallback: { reason: 'computed-fallback' },
        approxBytes: 0
      };
      fallback.approxBytes = wireByteLength(fallback.cssText || '');
      sources.push(fallback);
      registerStyleSource(fallback, null, doc, root);
    }
    styleScopeRoots.set(styleScopeKey(scope), { doc: doc, root: root, scope: cloneStyleScope(scope) });
    return { sources: sources, strategy: buildStyleStrategy('cssom', sources) };
  }

  function scheduleMutationFlush() {
    if (batchTimer) cancelAnimationFrame(batchTimer);
    batchTimer = requestAnimationFrame(flushMutations);
  }

  function queueStyleSourceChange(action, source, scope, reason) {
    if (styleMode !== 'cssom') return;
    var sourceId = source && source.sourceId ? String(source.sourceId) : '';
    if (!sourceId) return;
    var safeSource = null;
    if (action !== 'remove') {
      // Quick task 261202-jwf (D 1.1): skip a source the viewer already
      // holds. The fingerprint is taken before the re-sanitize below.
      var fingerprint = styleSourceFingerprint(source);
      if (styleSourceFingerprints.get(sourceId) === fingerprint) return;
      safeSource = Object.assign({}, source, {
        sourceId: sourceId,
        scope: cloneStyleScope(scope || source.scope),
        cssText: sanitizeCssTextForSource(source.cssText || '')
      });
      safeSource.approxBytes = wireByteLength(safeSource.cssText || '');
      styleSourceFingerprints.set(sourceId, fingerprint);
    } else {
      // A remove is only meaningful for a source the viewer holds.
      if (!styleSourceFingerprints.has(sourceId)) return;
      styleSourceFingerprints.delete(sourceId);
    }
    pendingStyleSourceChanges.set(sourceId, {
      op: DIFF_OP.STYLE_SOURCE,
      action: action === 'remove' ? 'remove' : (action === 'upsert' ? 'upsert' : 'replace'),
      sourceId: sourceId,
      scope: cloneStyleScope(scope || (source && source.scope) || {}),
      source: safeSource,
      reason: reason || 'cssom-style-source-stale'
    });
    logger.warn('[DOM Stream] cssom style source queued', {
      action: action || 'replace',
      sourceId: sourceId,
      reason: reason || 'cssom-style-source-stale'
    });
    if (!flushingMutations) scheduleMutationFlush();
  }

  function drainPendingStyleSourceDiffs() {
    var diffs = [];
    pendingStyleSourceChanges.forEach(function(entry) {
      var diff = {
        op: DIFF_OP.STYLE_SOURCE,
        action: entry.action,
        sourceId: entry.sourceId,
        scope: cloneStyleScope(entry.scope)
      };
      if (entry.action !== 'remove' && entry.source) diff.source = entry.source;
      diffs.push(diff);
    });
    pendingStyleSourceChanges.clear();
    return diffs;
  }

  function queueStyleScopeReplacement(scope, root, reason) {
    if (styleMode !== 'cssom') return;
    var scopeKey = styleScopeKey(scope);
    var info = styleScopeRoots.get(scopeKey) || {};
    var docForScope = info.doc || (root && root.ownerDocument) || document;
    var rootForScope = root || info.root || docForScope;
    var before = {};
    styleSourceRegistry.forEach(function(entry, key) {
      if (styleScopeKey(entry.scope) === scopeKey) before[key] = true;
    });
    var collected = collectCssomStyleSourcesForScope(docForScope, scope, { root: rootForScope });
    for (var i = 0; i < collected.sources.length; i++) {
      var source = collected.sources[i];
      delete before[source.sourceId];
      queueStyleSourceChange('replace', source, source.scope, reason || 'cssom-style-source-stale');
    }
    Object.keys(before).forEach(function(sourceId) {
      var entry = styleSourceRegistry.get(sourceId);
      styleSourceRegistry.delete(sourceId);
      queueStyleSourceChange('remove', {
        sourceId: sourceId,
        scope: entry ? entry.scope : cloneStyleScope(scope)
      }, entry ? entry.scope : scope, reason || 'cssom-style-source-stale');
    });
    styleScopeSignatures.set(scopeKey, styleScopeSignature(docForScope, rootForScope));
  }

  // Quick task 261202-jwf (D 1.4): find the known style scope an owner lives
  // in. An element (or a sheet's ownerNode) resolves through getRootNode(); a
  // constructable sheet matches the first scope whose adoptedStyleSheets holds
  // it. Returns a styleScopeRoots value, or null when no known scope matches.
  function resolveStyleScopeForOwner(owner) {
    if (!owner) return null;
    var match = null;
    var node = owner.nodeType ? owner : owner.ownerNode;
    if (node) {
      var rootNode = null;
      try {
        rootNode = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
      } catch (err) {
        rootNode = null;
      }
      if (!rootNode) return null;
      styleScopeRoots.forEach(function(info) {
        if (!match && info && info.root === rootNode) match = info;
      });
      if (!match) {
        styleScopeRoots.forEach(function(info) {
          if (!match && info && info.doc === rootNode) match = info;
        });
      }
      return match;
    }
    styleScopeRoots.forEach(function(info) {
      if (match || !info || !info.root) return;
      try {
        var adopted = info.root.adoptedStyleSheets;
        if (adopted && Array.prototype.indexOf.call(adopted, owner) !== -1) match = info;
      } catch (err) { /* adoptedStyleSheets unreadable in this scope */ }
    });
    return match;
  }

  function markStyleOwnerDirty(owner, reason) {
    if (styleMode !== 'cssom') return;
    var key = owner && styleOwnerToSourceKey ? styleOwnerToSourceKey.get(owner) : '';
    var entry = key ? styleSourceRegistry.get(key) : null;
    if (!entry) {
      // An owner added after the snapshot is not registered yet: reconcile
      // the scope it lives in, and fall back to a fresh snapshot only when no
      // known scope matches (quick task 261202-jwf, D 1.4).
      var info = resolveStyleScopeForOwner(owner);
      if (info) {
        queueStyleScopeReplacement(info.scope, info.root, reason || 'cssom-style-source-stale');
        return;
      }
      sendCssomFreshSnapshot('cssom-style-source-stale');
      return;
    }
    queueStyleScopeReplacement(entry.scope, entry.root, reason || 'cssom-style-source-stale');
  }

  function patchCssStyleSheetMethods() {
    if (styleMode !== 'cssom' || nativeCssStyleSheetMethods) return;
    var proto = window && window.CSSStyleSheet && window.CSSStyleSheet.prototype;
    if (!proto) return;
    nativeCssStyleSheetMethods = {};
    ['insertRule', 'deleteRule', 'replace', 'replaceSync'].forEach(function(name) {
      if (typeof proto[name] !== 'function') return;
      nativeCssStyleSheetMethods[name] = proto[name];
      try {
        proto[name] = function patchedCssStyleSheetMethod() {
          var result = nativeCssStyleSheetMethods[name].apply(this, arguments);
          var sheet = this;
          if (name === 'replace' && result && typeof result.then === 'function') {
            result.then(function() {
              markStyleOwnerDirty(sheet, 'cssom-rule-mutated');
            }, function() {
              logger.warn('[DOM Stream] cssom hook unavailable', { reason: 'cssom-hook-unavailable' });
              sendCssomFreshSnapshot('cssom-hook-unavailable');
            });
          } else {
            markStyleOwnerDirty(sheet, 'cssom-rule-mutated');
          }
          return result;
        };
      } catch (err) {
        logger.warn('[DOM Stream] cssom hook unavailable', { reason: 'cssom-hook-unavailable' });
        sendCssomFreshSnapshot('cssom-hook-unavailable');
      }
    });
  }

  function restoreCssStyleSheetMethods() {
    if (!nativeCssStyleSheetMethods) return;
    var proto = window && window.CSSStyleSheet && window.CSSStyleSheet.prototype;
    if (proto) {
      Object.keys(nativeCssStyleSheetMethods).forEach(function(name) {
        try {
          proto[name] = nativeCssStyleSheetMethods[name];
        } catch (err) { /* best-effort restore */ }
      });
    }
    nativeCssStyleSheetMethods = null;
  }

  // Periodic reconcile, run on every flush. It catches rule changes the
  // patched prototype cannot see, such as a page insertRule from an extension's
  // isolated world. It skips a scope whose cheap signature is unchanged unless
  // forceFull is set (quick task 261202-jwf, D 1.2).
  function reconcileAdoptedStyleSheetsForScope(root, scope, forceFull) {
    if (styleMode !== 'cssom') return;
    try {
      if (root && root.adoptedStyleSheets) {
        if (!forceFull) {
          var info = styleScopeRoots.get(styleScopeKey(scope)) || {};
          var signature = styleScopeSignature(info.doc || root.ownerDocument || document, root);
          if (styleScopeSignatures.get(styleScopeKey(scope)) === signature) return;
        }
        queueStyleScopeReplacement(scope, root, 'adoptedStyleSheets');
      }
    } catch (err) {
      logger.warn('[DOM Stream] cssom hook unavailable', { reason: 'cssom-hook-unavailable' });
    }
  }

  function reconcileAllKnownStyleScopes() {
    if (styleMode !== 'cssom') return;
    // Safety net: at most once every STYLE_FULL_RECONCILE_MS, re-collect every
    // scope even when its signature is unchanged (a same-count rule edit).
    var now = Date.now();
    var forceFull = (now - lastFullStyleReconcileAt) >= STYLE_FULL_RECONCILE_MS;
    if (forceFull) lastFullStyleReconcileAt = now;
    styleScopeRoots.forEach(function(info) {
      if (!info || !info.root || !info.scope) return;
      reconcileAdoptedStyleSheetsForScope(info.root, info.scope, forceFull);
    });
  }

  // Visit every style scope an emitted snapshot payload carries: the document
  // scope, each shadowRoots[] entry and each frames[] entry, recursing into
  // each frame's own shadowRoots and frames. Entries without arrays are skipped.
  function forEachEmittedStyleScope(payload, visit) {
    var p = payload || {};
    function visitSidecars(container) {
      var shadowRoots = Array.isArray(container.shadowRoots) ? container.shadowRoots : [];
      for (var s = 0; s < shadowRoots.length; s++) {
        var shadow = shadowRoots[s] || {};
        if (Array.isArray(shadow.styleSources)) {
          visit({ kind: 'shadow', hostNid: String(shadow.hostNid) }, shadow.styleSources, shadow.styleStrategy || null);
        }
      }
      var frames = Array.isArray(container.frames) ? container.frames : [];
      for (var f = 0; f < frames.length; f++) {
        var frame = frames[f] || {};
        if (Array.isArray(frame.styleSources)) {
          visit({ kind: 'frame', frameNid: String(frame.frameNid) }, frame.styleSources, frame.styleStrategy || null);
        }
        visitSidecars(frame);
      }
    }
    if (Array.isArray(p.styleSources)) {
      visit({ kind: 'document' }, p.styleSources, p.styleStrategy || null);
    }
    visitSidecars(p);
  }

  // Seed the dedupe state from an EMITTED snapshot (quick task 261202-jwf,
  // D 1.1): the viewer now holds exactly the style sources the payload carries
  // after budget pruning, and the snapshot supersedes any queued change.
  function seedStyleSourceFingerprints(payload) {
    if (styleMode !== 'cssom') return;
    styleSourceFingerprints.clear();
    pendingStyleSourceChanges.clear();
    forEachEmittedStyleScope(payload, function(scope, styleSources) {
      for (var i = 0; i < styleSources.length; i++) {
        var source = styleSources[i];
        if (!source || !source.sourceId) continue;
        styleSourceFingerprints.set(String(source.sourceId), styleSourceFingerprint(source));
      }
    });
    styleScopeSignatures.clear();
    styleScopeRoots.forEach(function(info, scopeKey) {
      if (!info || !info.root) return;
      styleScopeSignatures.set(scopeKey, styleScopeSignature(info.doc || document, info.root));
    });
    lastFullStyleReconcileAt = Date.now();
  }

  // Heal a pruned snapshot (quick task 261202-jwf, D 1.3): when an emitted
  // scope carries fewer styleSources than it collected, reconcile that scope
  // now, so the dropped sources go out as style-source diffs in the next
  // flush. Scopes the snapshot dropped whole have no viewer host to heal.
  function healPrunedStyleScopes(payload) {
    if (styleMode !== 'cssom') return;
    forEachEmittedStyleScope(payload, function(scope, styleSources, styleStrategy) {
      if (!styleStrategy) return;
      if (styleSources.length < styleStrategy.sourceCount) {
        queueStyleScopeReplacement(scope, null, 'snapshot-style-pruned');
      }
    });
  }

  function sendCssomFreshSnapshot(reason) {
    if (styleMode !== 'cssom' || !streaming) return;
    logger.warn('[DOM Stream] cssom resnapshot', {
      reason: reason || 'cssom-style-source-stale'
    });
    var snapshot = serializeDOM();
    safeSend(STREAM.SNAPSHOT, snapshot);
    seedStyleSourceFingerprints(snapshot);
    healPrunedStyleScopes(snapshot);
  }

  function prepareFrameDocumentClone(frameDoc, bodyClone, cloneToNid) {
    var liveDescendants = frameDoc.body && frameDoc.body.querySelectorAll
      ? frameDoc.body.querySelectorAll('*')
      : [];
    var cloneDescendants = bodyClone.querySelectorAll('*');
    var toRemove = [];
    var blockedPairs = [];
    var assetUnavailablePairs = [];

    for (var i = 0; i < liveDescendants.length; i++) {
      var live = liveDescendants[i];
      var clone = cloneDescendants[i];
      if (!clone) continue;
      var tag = clone.tagName ? String(clone.tagName).toLowerCase() : '';

      if (wireDroppedWithAncestors(live.parentElement)) {
        reserveNodeId();
        toRemove.push(clone);
        continue;
      }

      var elemDecision = sanitizeForWire('element', { orig: live, clone: clone });
      if (elemDecision && elemDecision.drop) {
        toRemove.push(clone);
        continue;
      }
      if (safeSkipElement(clone) || skipElementWithAncestors(clone)) {
        toRemove.push(clone);
        continue;
      }
      if (blockedWithAncestors(live.parentElement)) continue;
      if (blockMatches(live)) {
        assignNodeId(live, clone, cloneToNid);
        blockedPairs.push({ orig: live, clone: clone });
        continue;
      }

      assignNodeId(live, clone, cloneToNid);

      if (tag === 'iframe') {
        prepareIframeWireShell(live, clone);
        continue;
      }

      for (var a = 0; a < URL_ATTRS.length; a++) {
        var attrVal = clone.getAttribute(URL_ATTRS[a]);
        if (attrVal) clone.setAttribute(URL_ATTRS[a], absolutifyUrl(attrVal, frameDoc));
      }
      var srcsetVal = clone.getAttribute('srcset');
      if (srcsetVal) clone.setAttribute('srcset', absolutifySrcset(srcsetVal, frameDoc));

      // ASST-04 degrade + ASST-03 currentSrc pin (same treatment as the main
      // snapshot pair walk), clone-only -- the live frame node is never touched.
      var frameDegradeReason = assetDegradeReason(clone);
      if (frameDegradeReason) {
        assetUnavailablePairs.push({ orig: live, clone: clone, reason: frameDegradeReason });
      } else if (tag === 'img') {
        var frameResolvedCurrent = absolutifyUrl(live.currentSrc || '', frameDoc);
        var frameResolvedSrc = clone.getAttribute('src') || '';
        if (currentSrcDiffers(frameResolvedCurrent, frameResolvedSrc)
            && !hasDangerousScheme(frameResolvedCurrent)) {
          clone.setAttribute('data-ps-currentsrc', frameResolvedCurrent);
        }
      }

      if (styleMode !== 'cssom') captureComputedStyles(live, clone);
      sanitizeForWire('element', { orig: live, clone: clone });
    }

    for (var r = 0; r < toRemove.length; r++) {
      if (toRemove[r].parentNode) toRemove[r].parentNode.removeChild(toRemove[r]);
    }
    for (var b = 0; b < blockedPairs.length; b++) {
      replaceWithBlockPlaceholder(
        blockedPairs[b].orig,
        blockedPairs[b].clone,
        readBlockRect(blockedPairs[b].orig),
        cloneToNid
      );
    }
    for (var aub = 0; aub < assetUnavailablePairs.length; aub++) {
      replaceWithAssetUnavailablePlaceholder(
        assetUnavailablePairs[aub].orig,
        assetUnavailablePairs[aub].clone,
        readBlockRect(assetUnavailablePairs[aub].orig),
        assetUnavailablePairs[aub].reason,
        cloneToNid
      );
    }
  }

  function serializeFrameDocument(iframe, frameNid, frameDoc) {
    if (!iframe || !frameNid || !frameDoc || !frameDoc.documentElement || !frameDoc.body) {
      return null;
    }
    var bodyClone = frameDoc.body.cloneNode(true);
    var cloneToNid = new Map();
    var htmlNid = ensureNodeId(frameDoc.documentElement);
    var bodyNid = ensureNodeId(frameDoc.body);

    prepareFrameDocumentClone(frameDoc, bodyClone, cloneToNid);
    var subtreeResult = sanitizeForWire('subtree', {
      root: bodyClone,
      liveRoot: frameDoc.body,
      cloneToNid: cloneToNid
    });
    if (subtreeResult && subtreeResult.drop) return null;
    neutralizeParserHostileNesting(bodyClone, cloneToNid, { rootContext: 'container' });

    var nodeIds = buildNodeIdSidecar(bodyClone, cloneToNid, false);
    var frameShadowRoots = collectShadowRootPayloads(frameDoc.body, nodeIds);
    var nestedFrames = collectFramePayloads(frameDoc.body, cloneToNid);
    var framePayload = {
      frameNid: String(frameNid),
      kind: 'same-origin',
      html: bodyClone.innerHTML || '',
      nodeIds: nodeIds,
      shadowRoots: frameShadowRoots,
      htmlNid: htmlNid ? String(htmlNid) : '',
      bodyNid: bodyNid ? String(bodyNid) : '',
      frames: nestedFrames,
      stylesheets: collectStylesheetsFrom(frameDoc),
      inlineStyles: collectInlineStylesFrom(frameDoc),
      htmlAttrs: serializeShellAttributes(frameDoc.documentElement),
      bodyAttrs: serializeShellAttributes(frameDoc.body),
      htmlStyle: collectComputedStyleText(frameDoc.documentElement, SHELL_PROPS),
      bodyStyle: collectComputedStyleText(frameDoc.body, SHELL_PROPS),
      scrollX: frameDoc.defaultView ? frameDoc.defaultView.scrollX : 0,
      scrollY: frameDoc.defaultView ? frameDoc.defaultView.scrollY : 0,
      viewportWidth: frameDoc.defaultView ? frameDoc.defaultView.innerWidth : 0,
      viewportHeight: frameDoc.defaultView ? frameDoc.defaultView.innerHeight : 0,
      pageWidth: frameDoc.documentElement.scrollWidth,
      pageHeight: frameDoc.documentElement.scrollHeight,
      url: frameDoc.location ? String(frameDoc.location.href || '') : '',
      title: frameDoc.title || ''
    };
    if (styleMode === 'cssom') {
      var frameCssom = collectCssomStyleSourcesForScope(
        frameDoc,
        { kind: 'frame', frameNid: String(frameNid) },
        { root: frameDoc }
      );
      framePayload.styleSources = frameCssom.sources;
      framePayload.styleStrategy = frameCssom.strategy;
    }
    return framePayload;
  }

  function collectFramePayloads(root, cloneToNid, excludedFrameNodeIds) {
    var payloads = [];
    if (!root) return payloads;
    var allowed = null;
    if (cloneToNid && typeof cloneToNid.forEach === 'function') {
      allowed = new Set();
      cloneToNid.forEach(function(nid) {
        if (nid !== undefined && nid !== null) allowed.add(String(nid));
      });
    }

    var elements = elementsUnderRoot(root);
    for (var i = 0; i < elements.length; i++) {
      var iframe = elements[i];
      var tag = iframe && iframe.tagName ? String(iframe.tagName).toLowerCase() : '';
      if (tag !== 'iframe') continue;
      if (skipElementWithAncestors(iframe) || blockedWithAncestors(iframe) || wireDroppedWithAncestors(iframe)) {
        continue;
      }
      var frameNid = getTrackedNodeId(iframe) || ensureNodeId(iframe);
      if (!frameNid) continue;
      if (allowed && !allowed.has(String(frameNid))) continue;
      if (excludedFrameNodeIds && excludedFrameNodeIds.has(String(frameNid))) continue;
      var classification = classifyFrame(iframe);
      if (classification.kind === 'same-origin') {
        var sameOriginPayload = serializeFrameDocument(
          iframe,
          frameNid,
          classification.document
        );
        if (sameOriginPayload) payloads.push(sameOriginPayload);
        continue;
      }
      payloads.push(Object.assign({ frameNid: String(frameNid) }, classification));
    }
    return payloads;
  }

  function registerFrameLoadListener(iframe, frameNid) {
    if (!iframe || !frameNid || typeof iframe.addEventListener !== 'function') return;
    var key = String(frameNid);
    var existing = frameLoadListeners.get(key);
    if (existing && existing.iframe === iframe) return;
    if (existing && existing.iframe && typeof existing.iframe.removeEventListener === 'function') {
      existing.iframe.removeEventListener('load', existing.handler);
    }
    var handler = function() {
      var classification = classifyFrame(iframe);
      if (classification.kind === 'same-origin') {
        registerFrameDocument(iframe, key, classification.document, true);
      } else {
        observedFrameDocuments.delete(key);
      }
    };
    iframe.addEventListener('load', handler);
    frameLoadListeners.set(key, { iframe: iframe, handler: handler });
  }

  function registerFrameDocument(iframe, frameNid, frameDoc, emitRefresh) {
    if (!mutationObserver || !iframe || !frameNid || !frameDoc || !frameDoc.body) return null;
    var key = String(frameNid);
    var record = {
      iframe: iframe,
      document: frameDoc,
      root: frameDoc,
      frameNid: key
    };
    observedFrameDocuments.set(key, record);
    frameDocumentToNid.set(frameDoc, key);
    addValueListenerRoot(frameDoc);
    registerFrameLoadListener(iframe, key);
    var framePayload = serializeFrameDocument(iframe, key, frameDoc);
    try {
      mutationObserver.observe(frameDoc, mutationObserverOptions());
    } catch (err) {
      logger.warn('[DOM Stream] frame document observe failed', {
        reason: 'observe-failed'
      });
      return record;
    }
    observeOpenShadowRoots(frameDoc.body);
    observeSameOriginFrameDocuments(frameDoc.body);
    if (emitRefresh && framePayload) {
      sendMutationDiffs([{
        op: DIFF_OP.FRAME,
        frameNid: key,
        frame: framePayload
      }], { includeStaleFlushCount: false });
    }
    return record;
  }

  function observeSameOriginFrameDocuments(root) {
    var elements = elementsUnderRoot(root);
    for (var i = 0; i < elements.length; i++) {
      var iframe = elements[i];
      var tag = iframe && iframe.tagName ? String(iframe.tagName).toLowerCase() : '';
      if (tag !== 'iframe') continue;
      if (skipElementWithAncestors(iframe) || blockedWithAncestors(iframe) || wireDroppedWithAncestors(iframe)) {
        continue;
      }
      var frameNid = getTrackedNodeId(iframe) || ensureNodeId(iframe);
      if (!frameNid) continue;
      var classification = classifyFrame(iframe);
      if (classification.kind === 'same-origin') {
        registerFrameDocument(iframe, frameNid, classification.document, false);
      } else {
        registerFrameLoadListener(iframe, frameNid);
      }
    }
  }

  function getMutationFrameRecord(target) {
    if (!target) return null;
    var ownerDoc = target.nodeType === Node.DOCUMENT_NODE ? target : target.ownerDocument;
    if (!ownerDoc) return null;
    var frameNid = frameDocumentToNid.get(ownerDoc);
    if (!frameNid) return null;
    var record = observedFrameDocuments.get(String(frameNid));
    if (!record || record.document !== ownerDoc) return null;
    return record;
  }

  function isInactiveFrameDocumentMutation(target) {
    if (!target) return false;
    var ownerDoc = target.nodeType === Node.DOCUMENT_NODE ? target : target.ownerDocument;
    if (!ownerDoc) return false;
    var frameNid = frameDocumentToNid.get(ownerDoc);
    if (!frameNid) return false;
    var record = observedFrameDocuments.get(String(frameNid));
    return !record || record.document !== ownerDoc;
  }

  function scopeFrameDiff(diff, frameRecord) {
    if (diff && frameRecord && frameRecord.frameNid) {
      diff.frameNid = String(frameRecord.frameNid);
    }
    return diff;
  }

  function isValueControl(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    var tag = el.tagName ? String(el.tagName).toLowerCase() : '';
    return tag === 'input' || tag === 'textarea' || tag === 'select';
  }

  function selectedOptionValues(select) {
    var values = [];
    var options = select && select.options ? select.options : [];
    for (var i = 0; i < options.length; i++) {
      if (options[i].selected) values.push(String(options[i].value));
    }
    return values;
  }

  // Positional identity for the selected options. selectedValues carry the
  // masked option text, so colliding masks (default mask turns 'aa' and 'bb'
  // both into '**') make value-based selection ambiguous on the renderer.
  // Option indexes contain no page content, survive masking unchanged, and
  // pin the exact option(s) the renderer must select.
  function selectedOptionIndexes(select) {
    var indexes = [];
    var options = select && select.options ? select.options : [];
    for (var i = 0; i < options.length; i++) {
      if (options[i].selected) indexes.push(i);
    }
    return indexes;
  }

  // Positional selectedIndexes only line up with the mirror when EVERY option
  // survives the wire. If skipElement/blockSelector drops an <option> (or an
  // <optgroup>), the mirror's options list is shorter, so live-collection
  // indexes would address the wrong option. Detect that and fall back to value
  // matching instead.
  function selectHasFilteredOptions(select) {
    var nodes = select && select.querySelectorAll
      ? select.querySelectorAll('option, optgroup')
      : [];
    for (var i = 0; i < nodes.length; i++) {
      if (skipElementWithAncestors(nodes[i])
        || blockedWithAncestors(nodes[i])
        || wireDroppedWithAncestors(nodes[i])) {
        return true;
      }
    }
    return false;
  }

  function sanitizeInputValue(value, owner) {
    return sanitizeForWire('input', {
      value: value == null ? '' : String(value),
      owner: owner
    }).value;
  }

  function buildValueDiff(control) {
    if (!isValueControl(control)) return null;
    if (skipElementWithAncestors(control) || blockedWithAncestors(control) || wireDroppedWithAncestors(control)) {
      return null;
    }
    var shadowHost = getMutationShadowHost(control);
    if (shadowHost && (
      skipElementWithAncestors(shadowHost)
      || blockedWithAncestors(shadowHost)
      || wireDroppedWithAncestors(shadowHost)
    )) {
      return null;
    }
    var nid = getTrackedNodeId(control);
    if (!nid) return null;

    var tag = control.tagName ? String(control.tagName).toLowerCase() : '';
    var diff = {
      op: DIFF_OP.VALUE,
      nid: nid
    };

    if (tag === 'select') {
      diff.value = sanitizeInputValue(control.value, control);
      var selected = selectedOptionValues(control);
      diff.selectedValues = [];
      for (var s = 0; s < selected.length; s++) {
        diff.selectedValues.push(sanitizeInputValue(selected[s], control));
      }
      // Authoritative selection identity (the renderer prefers this over the
      // maskable selectedValues): option indexes never carry page content and
      // stay unambiguous even when masked option values collide. Only emit when
      // every option survives the wire -- if an option is filtered out, the
      // live indexes would mis-address the shorter mirror options list, so fall
      // back to value matching there.
      if (!selectHasFilteredOptions(control)) {
        diff.selectedIndexes = selectedOptionIndexes(control);
      }
      return diff;
    }

    if (tag === 'textarea') {
      diff.value = sanitizeInputValue(control.value, control);
      return diff;
    }

    var inputType = '';
    try {
      inputType = String(control.type || control.getAttribute('type') || '').toLowerCase();
    } catch (err) {
      inputType = String(control.getAttribute && control.getAttribute('type') || '').toLowerCase();
    }

    if (inputType === 'checkbox' || inputType === 'radio') {
      diff.checked = !!control.checked;
      diff.value = sanitizeInputValue(control.value, control);
      return diff;
    }

    diff.value = sanitizeInputValue(control.value, control);
    return diff;
  }

  function handleValueEvent(event) {
    if (!streaming || !event || !event.target) return;
    var diff = buildValueDiff(event.target);
    if (!diff) return;
    sendMutationDiffs(
      [scopeFrameDiff(diff, getMutationFrameRecord(event.target))],
      { includeStaleFlushCount: false }
    );
  }

  function addValueListenerRoot(root) {
    if (!valueCaptureActive || !root || typeof root.addEventListener !== 'function') return;
    if (valueListenerRoots.has(root)) return;
    root.addEventListener('input', handleValueEvent, true);
    root.addEventListener('change', handleValueEvent, true);
    valueListenerRoots.add(root);
    valueListenerRecords.push(root);
  }

  function addValueListenerRootsUnder(root) {
    if (root && (root.nodeType === Node.DOCUMENT_NODE || isOpenShadowRoot(root))) {
      addValueListenerRoot(root);
    }
    var elements = elementsUnderRoot(root);
    for (var i = 0; i < elements.length; i++) {
      if (elements[i].shadowRoot && isOpenShadowRoot(elements[i].shadowRoot)) {
        addValueListenerRootsUnder(elements[i].shadowRoot);
      }
    }
  }

  function startValueCapture() {
    stopValueCapture();
    valueCaptureActive = true;
    addValueListenerRoot(document);
    addValueListenerRootsUnder(document.body);
    observedFrameDocuments.forEach(function(record) {
      if (!record || !record.document) return;
      addValueListenerRoot(record.document);
      addValueListenerRootsUnder(record.document.body);
    });
  }

  function stopValueCapture() {
    for (var i = 0; i < valueListenerRecords.length; i++) {
      var root = valueListenerRecords[i];
      try {
        if (root && typeof root.removeEventListener === 'function') {
          root.removeEventListener('input', handleValueEvent, true);
          root.removeEventListener('change', handleValueEvent, true);
        }
      } catch (err) {
        logger.warn('[DOM Stream] value listener cleanup failed', {
          reason: 'cleanup-failed'
        });
      }
    }
    valueListenerRecords = [];
    valueListenerRoots = new WeakSet();
    valueCaptureActive = false;
  }

  function clearObservedFrameDocuments() {
    frameLoadListeners.forEach(function(record) {
      try {
        if (record && record.iframe && typeof record.iframe.removeEventListener === 'function') {
          record.iframe.removeEventListener('load', record.handler);
        }
      } catch (err) {
        logger.warn('[DOM Stream] frame load listener cleanup failed', {
          reason: 'cleanup-failed'
        });
      }
    });
    frameLoadListeners.clear();
    observedFrameDocuments.clear();
    frameDocumentToNid = new WeakMap();
  }

  function wrapAttachShadow() {
    if (nativeAttachShadow) return;
    var proto = window && window.Element && window.Element.prototype;
    if (!proto || typeof proto.attachShadow !== 'function') return;
    attachShadowProto = proto;
    nativeAttachShadow = proto.attachShadow;
    proto.attachShadow = function() {
      var root = nativeAttachShadow.apply(this, arguments);
      try {
        if (isOpenShadowRoot(root)) {
          observeOpenShadowRoot(root);
          if (streaming) {
            var hostNid = ensureNodeId(this);
            var payload = serializeOpenShadowRoot(this, hostNid);
            if (payload) {
              safeSend(STREAM.MUTATIONS, {
                mutations: [Object.assign({ op: DIFF_OP.SHADOW_ROOT }, payload)],
                streamSessionId: streamSessionId || '',
                snapshotId: currentSnapshotId || 0,
                staleFlushCount: staleFlushCount
              });
            }
          }
        }
      } catch (err) {
        logger.error('[DOM Stream] attachShadow wrapper failed', err);
      }
      return root;
    };
  }

  function restoreAttachShadow() {
    if (!nativeAttachShadow || !attachShadowProto) return;
    try {
      attachShadowProto.attachShadow = nativeAttachShadow;
    } catch (err) {
      logger.error('[DOM Stream] attachShadow restore failed', err);
    }
    nativeAttachShadow = null;
    attachShadowProto = null;
  }

  // =========================================================================
  // 0. Dialog Interception (D-01/D-03)
  // =========================================================================

  /**
   * Inject a page-level script that monkey-patches window.alert,
   * window.confirm, and window.prompt to fire CustomEvents the capture
   * context can listen for. Per D-01/D-03: intercept native dialogs and
   * relay to the viewer. The 'fsb-dialog' / 'fsb-dialog-dismiss' event names
   * and the 'fsb-dialog-interceptor' element id are wire-adjacent and kept
   * byte-identical to the reference.
   */
  function injectDialogInterceptor() {
    // Only inject once
    if (window.__phantomStreamDisableDialogInterceptor) return;
    if (document.getElementById('fsb-dialog-interceptor')) return;

    var script = document.createElement('script');
    script.id = 'fsb-dialog-interceptor';
    script.textContent = '(' + function() {
      var origAlert = window.alert;
      var origConfirm = window.confirm;
      var origPrompt = window.prompt;

      window.alert = function(message) {
        document.dispatchEvent(new CustomEvent('fsb-dialog', {
          detail: { type: 'alert', message: String(message || '') }
        }));
        var result = origAlert.call(window, message);
        document.dispatchEvent(new CustomEvent('fsb-dialog-dismiss', {
          detail: { type: 'alert' }
        }));
        return result;
      };

      window.confirm = function(message) {
        document.dispatchEvent(new CustomEvent('fsb-dialog', {
          detail: { type: 'confirm', message: String(message || '') }
        }));
        var result = origConfirm.call(window, message);
        document.dispatchEvent(new CustomEvent('fsb-dialog-dismiss', {
          detail: { type: 'confirm', result: result }
        }));
        return result;
      };

      window.prompt = function(message, defaultValue) {
        document.dispatchEvent(new CustomEvent('fsb-dialog', {
          detail: { type: 'prompt', message: String(message || ''), defaultValue: defaultValue || '' }
        }));
        var result = origPrompt.call(window, message, defaultValue);
        document.dispatchEvent(new CustomEvent('fsb-dialog-dismiss', {
          detail: { type: 'prompt', result: result }
        }));
        return result;
      };
    } + ')();';

    (document.head || document.documentElement).appendChild(script);
  }

  /**
   * Listen for dialog events from the page-level interceptor and relay them
   * through the transport.
   *
   * SEC-03 side-channel masking disposition (threat T-03-26, accepted --
   * the CONTEXT masking decision's "and side channels" clause, discharged
   * explicitly here, never silently): dialog detail.message and
   * detail.defaultValue (and the overlay payload text relayed by
   * broadcastOverlayState) are NOT routed through the masking helpers.
   * They are string-only payloads with no owner element, so blockSelector /
   * maskTextSelector matching has nothing to match against; a page script
   * that echoes masked content into an alert/prompt is outside capture-side
   * masking's reach (the rrweb-parity boundary). The viewer renders these
   * via textContent only (overlays.js, threat T-02-04), so the residual is
   * privacy-scoped, not markup injection. docs/SECURITY.md lists this
   * residual (plan 03-05).
   */
  function setupDialogRelay() {
    if (dialogRelayActive) return;
    dialogRelayActive = true;

    document.addEventListener('fsb-dialog', function(e) {
      var detail = e.detail || {};
      safeSend(STREAM.DIALOG, {
        dialog: attachStreamMetadata({
          type: detail.type,
          message: detail.message,
          defaultValue: detail.defaultValue,
          state: 'open'
        })
      });
    });

    document.addEventListener('fsb-dialog-dismiss', function(e) {
      var detail = e.detail || {};
      safeSend(STREAM.DIALOG, {
        dialog: attachStreamMetadata({
          type: detail.type,
          result: detail.result,
          state: 'closed'
        })
      });
    });
  }

  // =========================================================================
  // 0.4 SEC-03 Privacy-masking helpers (plan 03-03)
  // =========================================================================

  /**
   * Validate a host-provided mask selector at factory time. Returns the
   * selector string, or null when the option was not provided. Any provided
   * value that is not a non-empty string, or that the ambient document's
   * selector engine rejects, THROWS Error('invalid-mask-selector'):
   * factory-time validation is the one allowed throwing site (D-07
   * transport-send-required precedent, 03-PATTERNS Shared Patterns), and a
   * silently dropped mask selector would be a privacy leak -- fail closed
   * and loud. Runtime matcher errors on exotic elements are contained
   * per-element by the predicates below instead (Pitfall 6).
   * @param {*} raw - cfg.blockSelector / cfg.maskTextSelector as provided
   * @returns {string|null}
   */
  function compileMaskSelector(raw) {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'string' || raw === '') {
      throw new Error('invalid-mask-selector');
    }
    try {
      document.querySelector(raw);
    } catch (err) {
      throw new Error('invalid-mask-selector');
    }
    return raw;
  }

  /**
   * Ancestor-inclusive maskTextSelector predicate (closest()-shaped, the
   * skipElementWithAncestors analog -- 03-RESEARCH Pattern 6). True when el
   * or any ancestor (within el's tree: full live ancestry for live
   * elements, clone-local ancestry for detached clones) matches
   * maskTextSelector. A runtime matches/closest error on an exotic element
   * is contained in the safeSkipElement shape: routed to the logger,
   * treated as not-matched -- the capture never wedges (Pitfall 6).
   * @param {Element} el
   * @returns {boolean}
   */
  function maskTextMatches(el) {
    if (!maskTextSelector) return false;
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    try {
      return !!(el.closest && el.closest(maskTextSelector));
    } catch (err) {
      logger.error('[DOM Stream] maskTextSelector match failed', err);
      return false;
    }
  }

  /**
   * True when the element itself matches blockSelector. Runtime selector
   * errors are contained like maskTextSelector errors: logged and treated as
   * not-blocked so capture never wedges after factory-time validation.
   * @param {Element} el
   * @returns {boolean}
   */
  function blockMatches(el) {
    if (!blockSelector) return false;
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    try {
      return !!(el.matches && el.matches(blockSelector));
    } catch (err) {
      logger.error('[DOM Stream] blockSelector match failed', err);
      return false;
    }
  }

  /**
   * Ancestor-inclusive blockSelector predicate. Used by the differ skip
   * guards so mutations ON or INSIDE a blocked subtree emit nothing.
   * @param {Element} el
   * @returns {boolean}
   */
  function blockedWithAncestors(el) {
    if (!blockSelector) return false;
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    try {
      return !!(el.closest && el.closest(blockSelector));
    } catch (err) {
      logger.error('[DOM Stream] blockSelector match failed', err);
      return false;
    }
  }

  /**
   * True when the element itself matches maskMediaSelector (MSEC-03). The
   * blockMatches twin keyed off maskMediaSelector: used by the snapshot/subtree
   * placeholder path so a masked media/asset element degrades to the
   * dimension-only block placeholder. Runtime selector errors are contained
   * (logged, treated as not-matched) so capture never wedges after factory-time
   * validation. Returns false immediately when maskMediaSelector is null, so the
   * no-config path is wire-identical (no closest() walk).
   * @param {Element} el
   * @returns {boolean}
   */
  function maskMediaMatches(el) {
    if (!maskMediaSelector) return false;
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    try {
      return !!(el.matches && el.matches(maskMediaSelector));
    } catch (err) {
      logger.error('[DOM Stream] maskMediaSelector match failed', err);
      return false;
    }
  }

  /**
   * Ancestor-inclusive maskMediaSelector predicate (MSEC-03), the
   * blockedWithAncestors twin. ORed into the media-tracker skip guards
   * (collectTrackedMediaElements + attachMediaListeners) so a masked
   * <video>/<audio> -- or media inside a masked subtree -- emits NO STREAM.MEDIA
   * baseline entry and NO STREAM.MEDIA events. Returns false immediately when
   * maskMediaSelector is null (no-config path wire-identical, no walk).
   * @param {Element} el
   * @returns {boolean}
   */
  function maskMediaWithAncestors(el) {
    if (!maskMediaSelector) return false;
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    try {
      return !!(el.closest && el.closest(maskMediaSelector));
    } catch (err) {
      logger.error('[DOM Stream] maskMediaSelector match failed', err);
      return false;
    }
  }

  /**
   * Elements intentionally absent from the wire must also be absent from the
   * live tracking graph. Otherwise descendants can receive nids before the
   * clone subtree is removed, then later leak mutations for content the
   * snapshot never mirrored.
   * @param {Element} el
   * @returns {boolean}
   */
  function isWireDroppedElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    var tag = el.tagName ? String(el.tagName).toLowerCase() : '';
    return tag === 'script' || tag === 'noscript' || tag === 'object' || tag === 'embed';
  }

  /**
   * Ancestor-inclusive dropped-subtree predicate, matching the blockSelector
   * mutation guards for built-in forbidden wire roots.
   * @param {Element} el
   * @returns {boolean}
   */
  function wireDroppedWithAncestors(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    var node = el;
    while (node && node.nodeType === Node.ELEMENT_NODE) {
      if (isWireDroppedElement(node)) return true;
      node = node.parentElement;
    }
    return false;
  }

  /**
   * Apply the text mask: maskTextFn when provided, with fail-CLOSED
   * containment -- a throwing custom fn falls back to the DEFAULT asterisk
   * mask (raw text NEVER leaks, threat T-03-16) and routes to the logger.
   * @param {string} text
   * @param {Element} el - element owning the text (rrweb fn signature)
   * @returns {string}
   */
  function safeMaskText(text, el) {
    if (maskTextFn) {
      try {
        return String(maskTextFn(String(text), el));
      } catch (err) {
        logger.error('[DOM Stream] maskTextFn failed; default mask applied', err);
        return defaultMaskText(text);
      }
    }
    return defaultMaskText(text);
  }

  /**
   * Apply the input-value mask: maskInputFn when provided, with the same
   * fail-CLOSED containment as safeMaskText.
   * @param {string} text
   * @param {Element} el
   * @returns {string}
   */
  function safeMaskInput(text, el) {
    if (maskInputFn) {
      try {
        return String(maskInputFn(String(text), el));
      } catch (err) {
        logger.error('[DOM Stream] maskInputFn failed; default mask applied', err);
        return defaultMaskText(text);
      }
    }
    return defaultMaskText(text);
  }

  /**
   * True when an element's value/text value must be masked. Password inputs
   * are always masked; maskInputs extends masking to input/textarea/select.
   * Select option display text is intentionally not masked here (T-03-18,
   * accepted residual); a future Phase 8 input-event capture path must route
   * typed values through safeMaskInput as well.
   * @param {Element} el
   * @returns {boolean}
   */
  function shouldMaskInput(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    var tag = el.tagName ? String(el.tagName).toLowerCase() : '';
    if (tag === 'input') {
      var inputType = '';
      try {
        inputType = String(el.type || el.getAttribute('type') || '').toLowerCase();
      } catch (e) {
        inputType = String(el.getAttribute && el.getAttribute('type') || '').toLowerCase();
      }
      if (inputType === 'password') return true;
      return maskInputs;
    }
    if (tag === 'textarea' || tag === 'select') return maskInputs;
    return false;
  }

  /**
   * Option value attributes are the value surface of a masked select. Option
   * display labels remain the documented residual; value attrs do not.
   * @param {Element} el
   * @returns {boolean}
   */
  function isOptionUnderMaskedSelect(el) {
    if (!maskInputs || !el || el.nodeType !== Node.ELEMENT_NODE) return false;
    var tag = el.tagName ? String(el.tagName).toLowerCase() : '';
    if (tag !== 'option') return false;
    try {
      return !!(el.closest && el.closest('select'));
    } catch (e) {
      return false;
    }
  }

  function maskOptionValue(optionClone, owner) {
    if (!optionClone || !optionClone.hasAttribute || !optionClone.hasAttribute('value')) return;
    if (optionClone._psOptionValueMasked) return;
    optionClone._psOptionValueMasked = true;
    var value = optionClone.getAttribute('value');
    var maskedValue = safeMaskInput(value == null ? '' : value, owner);
    if (maskedValue !== value) {
      optionClone.setAttribute('value', maskedValue);
      sanitizeCounters.maskedInputs++;
    }
  }

  /**
   * Mask a clone's input/textarea/select wire value in place.
   * @param {Element} clone
   * @param {Element} owner
   */
  function maskInputCloneValue(clone, owner) {
    if (isOptionUnderMaskedSelect(owner)) {
      maskOptionValue(clone, owner);
      return;
    }
    if (!shouldMaskInput(owner)) return;
    var tag = clone.tagName ? String(clone.tagName).toLowerCase() : '';
    if (tag === 'textarea') {
      maskDirectChildText(clone, owner, safeMaskInput, 'maskedInputs');
      return;
    }
    if (tag === 'select') {
      var cloneOptions = clone.querySelectorAll ? clone.querySelectorAll('option') : [];
      var ownerOptions = owner && owner.querySelectorAll ? owner.querySelectorAll('option') : [];
      for (var o = 0; o < cloneOptions.length; o++) {
        maskOptionValue(cloneOptions[o], ownerOptions[o] || owner);
      }
      return;
    }
    if (clone.hasAttribute && clone.hasAttribute('value')) {
      var value = clone.getAttribute('value');
      var maskedValue = safeMaskInput(value == null ? '' : value, owner);
      if (maskedValue !== value) {
        clone.setAttribute('value', maskedValue);
        sanitizeCounters.maskedInputs++;
      }
    }
  }

  /**
   * Mask every DIRECT child text node of a detached clone element in place.
   * Descendant elements are deliberately NOT recursed into: each
   * serialization walk visits every element, so descendant text is covered
   * by the descendant's own visit. Counters move only when a value actually
   * changes (SEC-01 idempotence discipline).
   * @param {Element} el - detached clone whose direct text children to mask
   * @param {Element} owner - element handed to the custom mask fn
   * @param {(text: string, el: Element) => string} maskFn - safeMaskText
   *   (or safeMaskInput for textarea values)
   * @param {string} counterKey - sanitizeCounters key to increment
   */
  function maskDirectChildText(el, owner, maskFn, counterKey) {
    var child = el.firstChild;
    while (child) {
      if (child.nodeType === Node.TEXT_NODE && child.nodeValue) {
        var maskedValue = maskFn(child.nodeValue, owner);
        if (maskedValue !== child.nodeValue) {
          child.nodeValue = maskedValue;
          sanitizeCounters[counterKey]++;
        }
      }
      child = child.nextSibling;
    }
  }

  /**
   * Read the live dimensions used by rrweb-compatible block placeholders.
   * @param {Element} el
   * @returns {{width: number, height: number}}
   */
  function readBlockRect(el) {
    try {
      var rect = el.getBoundingClientRect();
      return {
        width: rect && typeof rect.width === 'number' ? rect.width : 0,
        height: rect && typeof rect.height === 'number' ? rect.height : 0
      };
    } catch (e) {
      return { width: 0, height: 0 };
    }
  }

  /**
   * Build the placeholder for a blocked element. It carries only dimensions:
   * no original attributes, no children, no text. Its identity travels in
   * the nodeIds sidecar.
   * @param {Document} doc
   * @param {{width: number, height: number}} rect
   * @returns {Element}
   */
  function createBlockPlaceholder(doc, rect) {
    var placeholder = doc.createElement('div');
    placeholder.setAttribute('rr_width', String(rect.width || 0) + 'px');
    placeholder.setAttribute('rr_height', String(rect.height || 0) + 'px');
    return placeholder;
  }

  /**
   * Replace a detached clone element with its blocked placeholder.
   * @param {Element} liveEl
   * @param {Element} cloneEl
   * @param {{width: number, height: number}} rect
   * @param {Map<Element, string>} [cloneToNid]
   * @returns {Element|null}
   */
  function replaceWithBlockPlaceholder(liveEl, cloneEl, rect, cloneToNid) {
    if (!cloneEl || !cloneEl.parentNode) return null;
    var nid = cloneToNid && cloneToNid.get(cloneEl);
    if (!nid) nid = getTrackedNodeId(liveEl) || '';
    var placeholder = createBlockPlaceholder(cloneEl.ownerDocument, rect);
    cloneEl.parentNode.replaceChild(placeholder, cloneEl);
    if (cloneToNid) {
      cloneToNid.delete(cloneEl);
      if (nid) cloneToNid.set(placeholder, nid);
    }
    sanitizeCounters.blockedSubtrees++;
    return placeholder;
  }

  /**
   * Build the placeholder for a non-shareable asset (ASST-04). Mirrors
   * createBlockPlaceholder (dimension-only <div>, identity in the nodeIds
   * sidecar) plus a machine-readable reason attribute so the renderer/viewer
   * can show a neutral, dimensioned gap instead of a broken/dead reference.
   * @param {Document} doc
   * @param {{width: number, height: number}} rect
   * @param {'blob'|'oversized-data'} reason
   * @returns {Element}
   */
  function createAssetUnavailablePlaceholder(doc, rect, reason) {
    var placeholder = doc.createElement('div');
    placeholder.setAttribute('rr_width', String(rect.width || 0) + 'px');
    placeholder.setAttribute('rr_height', String(rect.height || 0) + 'px');
    placeholder.setAttribute('data-ps-asset-unavailable', reason);
    return placeholder;
  }

  /**
   * Replace a detached clone element with its asset-unavailable placeholder,
   * transferring the nid in cloneToNid exactly like replaceWithBlockPlaceholder.
   * The LIVE element is never touched (clone-only; Phase 7 no-mutation
   * invariant -- Pitfall 4).
   * @param {Element} liveEl
   * @param {Element} cloneEl
   * @param {{width: number, height: number}} rect
   * @param {'blob'|'oversized-data'} reason
   * @param {Map<Element, string>} [cloneToNid]
   * @returns {Element|null}
   */
  function replaceWithAssetUnavailablePlaceholder(liveEl, cloneEl, rect, reason, cloneToNid) {
    if (!cloneEl || !cloneEl.parentNode) return null;
    var nid = cloneToNid && cloneToNid.get(cloneEl);
    if (!nid) nid = getTrackedNodeId(liveEl) || '';
    var placeholder = createAssetUnavailablePlaceholder(cloneEl.ownerDocument, rect, reason);
    cloneEl.parentNode.replaceChild(placeholder, cloneEl);
    if (cloneToNid) {
      cloneToNid.delete(cloneEl);
      if (nid) cloneToNid.set(placeholder, nid);
    }
    sanitizeCounters.blockedSubtrees++;
    return placeholder;
  }

  /**
   * Decide whether a clone's URL-bearing attributes make it a non-shareable
   * asset that must degrade to a placeholder (ASST-04). Inspects the wire
   * clone's already-absolutified `src`/`poster`/`srcset` and returns the
   * degrade reason, or '' when the asset is shareable. Pure read of the clone;
   * never mutates anything.
   * @param {Element} cloneEl  the detached wire clone (post-absolutify)
   * @returns {'blob'|'oversized-data'|''}
   */
  function assetDegradeReason(cloneEl) {
    if (!cloneEl || !cloneEl.getAttribute) return '';
    // Scalar src/poster: classify the value directly.
    var scalarAttrs = ['src', 'poster'];
    for (var s = 0; s < scalarAttrs.length; s++) {
      var v = cloneEl.getAttribute(scalarAttrs[s]);
      if (v) {
        var c = classifyAssetRef(v, ASSET_DATA_URI_MAX_BYTES);
        if (!c.ok) return c.reason;
      }
    }
    // srcset: classify each candidate; a single non-shareable candidate
    // degrades the element (the whole responsive set is unusable as a
    // reference when one variant is blob:/oversized-data).
    var srcset = cloneEl.getAttribute('srcset');
    if (srcset) {
      var reason = assetDegradeReasonForSrcset(srcset);
      if (reason) return reason;
    }
    return '';
  }

  /**
   * Classify a raw srcset string by fetchability: returns the degrade reason of
   * the first non-shareable candidate, or '' when every candidate is shareable.
   * Used by the mutation attr branch (which has the raw value, not a clone).
   * @param {string} srcset
   * @returns {'blob'|'oversized-data'|''}
   */
  function assetDegradeReasonForSrcset(srcset) {
    if (!srcset) return '';
    var candidates = parseSrcsetCandidates(srcset);
    for (var k = 0; k < candidates.length; k++) {
      var rc = classifyAssetRef(candidates[k].url, ASSET_DATA_URI_MAX_BYTES);
      if (!rc.ok) return rc.reason;
    }
    return '';
  }

  function createTruncatedPlaceholder(doc) {
    var placeholder = doc.createElement('div');
    placeholder.setAttribute('data-phantomstream-truncated', 'true');
    return placeholder;
  }

  function deleteCloneSubtreeMappings(cloneEl, cloneToNid) {
    if (!cloneEl || !cloneToNid) return;
    cloneToNid.delete(cloneEl);
    if (!cloneEl.querySelectorAll) return;
    var descendants = cloneEl.querySelectorAll('*');
    for (var i = 0; i < descendants.length; i++) {
      cloneToNid.delete(descendants[i]);
    }
  }

  function replaceWithTruncatedPlaceholder(cloneEl, cloneToNid) {
    if (!cloneEl || !cloneEl.parentNode) return null;
    var nid = cloneToNid && cloneToNid.get(cloneEl);
    if (!nid) return null;
    var placeholder = createTruncatedPlaceholder(cloneEl.ownerDocument);
    cloneEl.parentNode.replaceChild(placeholder, cloneEl);
    deleteCloneSubtreeMappings(cloneEl, cloneToNid);
    cloneToNid.set(placeholder, nid);
    return placeholder;
  }

  // Parser-safe serialization (quick task 261202-jwf, D 3.2). A DOM built by
  // scripts can hold nesting that HTML text cannot express (a button inside a
  // button, a link inside a link, a div inside a paragraph, a row without a
  // tbody). The viewer's parse would rewrite it, moving content and breaking
  // the positional nodeIds pairing. This pass renames such elements in the
  // DETACHED clone to <ps-node data-ps-tag="original-tag"> placeholders, which
  // the renderer restores right after its parse. It collects every element to
  // rename from the ORIGINAL clone structure first, then renames: each
  // placeholder takes the element's attributes, children, position and
  // cloneToNid entry, so element order and count are unchanged and the
  // nodeIds sidecar stays aligned. Renaming too much is harmless.
  //
  // options.rootContext: 'container' (snapshot body, frame body, shadow
  // container) never renames the root, and the root bounds every walk;
  // 'fragment' (add op and subtree response) evaluates the root too, and a
  // fragment-root table part is never stray, because the viewer's <template>
  // parse accepts table parts at its root. Returns the root to serialize,
  // which is the placeholder when a fragment root was renamed. It runs after
  // each site's last sanitizeForWire, so masking always sees original tags.
  function neutralizeParserHostileNesting(root, cloneToNid, options) {
    if (!root || typeof root.querySelectorAll !== 'function') return root;
    var opts = options || {};
    var fragment = opts.rootContext === 'fragment';
    var evaluated = fragment ? [root] : [];
    var descendants = root.querySelectorAll('*');
    for (var d = 0; d < descendants.length; d++) evaluated.push(descendants[d]);

    function scopedParent(el) {
      if (!el || el === root) return null;
      var parent = el.parentElement;
      if (!parent) return null;
      if (parent === root) return fragment ? root : null;
      return parent;
    }
    function isHtmlIn(el, names) {
      return !!(el && el.namespaceURI === PARSER_SAFE_HTML_NAMESPACE && names && names[el.localName] === true);
    }
    function isHtmlTag(el, tag) {
      return !!(el && el.namespaceURI === PARSER_SAFE_HTML_NAMESPACE && el.localName === tag);
    }
    function hasNonWhitespaceText(el) {
      for (var n = el.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === Node.TEXT_NODE && /[^ \t\n\f\r]/.test(n.data)) return true;
      }
      return false;
    }
    function stopsListWalk(el) {
      if (el.namespaceURI === PARSER_SAFE_HTML_NAMESPACE) {
        return PARSER_SAFE_SPECIAL[el.localName] === true && PARSER_SAFE_LIST_WALK_EXEMPT[el.localName] !== true;
      }
      if (el.namespaceURI === PARSER_SAFE_SVG_NAMESPACE) return PARSER_SAFE_SVG_INTEGRATION_POINTS[el.localName] === true;
      if (el.namespaceURI === PARSER_SAFE_MATHML_NAMESPACE) return PARSER_SAFE_MATHML_INTEGRATION_POINTS[el.localName] === true;
      return false;
    }

    var marked = new Set();
    var renames = [];
    function mark(el) {
      if (marked.has(el)) return;
      marked.add(el);
      renames.push(el);
    }
    function markTablePartsUnder(node) {
      for (var c = node.firstElementChild; c; c = c.nextElementSibling) {
        if (isHtmlTag(c, 'table')) continue; // a nested table is judged on its own
        if (isHtmlIn(c, PARSER_SAFE_TABLE_PARTS)) mark(c);
        markTablePartsUnder(c);
      }
    }
    function markTable(start) {
      mark(start);
      markTablePartsUnder(start);
    }

    // 1. A page-owned <ps-node> must never be upgraded by the viewer.
    for (var s = 0; s < evaluated.length; s++) {
      if (evaluated[s].localName === PARSER_SAFE_TAG) evaluated[s].removeAttribute(PARSER_SAFE_TAG_ATTR);
    }

    // 2. Collect from the original structure (rules a-i).
    for (var e = 0; e < evaluated.length; e++) {
      var el = evaluated[e];
      if (el.namespaceURI !== PARSER_SAFE_HTML_NAMESPACE) continue;
      var tag = el.localName;
      var p = null;
      if (PARSER_SAFE_SAME_TAG[tag] === true) {
        for (p = scopedParent(el); p; p = scopedParent(p)) {
          if (isHtmlTag(p, tag)) { mark(el); break; }
        }
      }
      if (PARSER_SAFE_BLOCK_CLOSERS[tag] === true) {
        for (p = scopedParent(el); p; p = scopedParent(p)) {
          if (isHtmlTag(p, 'p')) mark(p);
        }
      }
      if (PARSER_SAFE_HEADINGS[tag] === true && isHtmlIn(scopedParent(el), PARSER_SAFE_HEADINGS)) mark(el);
      if (tag === 'li' || tag === 'dd' || tag === 'dt') {
        var listMatch = tag === 'li' ? PARSER_SAFE_LI : PARSER_SAFE_DD_DT;
        for (p = scopedParent(el); p; p = scopedParent(p)) {
          if (isHtmlIn(p, listMatch)) { mark(el); break; }
          if (stopsListWalk(p)) break;
        }
      }
      if ((tag === 'option' || tag === 'optgroup') && isHtmlTag(scopedParent(el), 'option')) mark(el);
      if (tag === 'optgroup' && isHtmlTag(scopedParent(el), 'optgroup')) mark(el);
      if (tag === 'select') {
        var selectDescendants = el.querySelectorAll('*');
        for (var sd = 0; sd < selectDescendants.length; sd++) {
          if (!isHtmlIn(selectDescendants[sd], PARSER_SAFE_SELECT_CONTENT)) { mark(el); break; }
        }
      }
      if (PARSER_SAFE_TEXT_ONLY[tag] === true && el.firstElementChild) mark(el);
      if (PARSER_SAFE_VOID[tag] === true && el.firstChild) mark(el);
      if (PARSER_SAFE_SHELL[tag] === true && el !== root) mark(el);

      // 3. Tables (rule h). A table the parser would restructure is renamed
      // with all its table parts, stopping at nested tables.
      if (tag === 'table') {
        var badTable = hasNonWhitespaceText(el);
        for (var tc = el.firstElementChild; tc && !badTable; tc = tc.nextElementSibling) {
          if (isHtmlIn(tc, PARSER_SAFE_TABLE_CHILDREN)) continue;
          if (isHtmlTag(tc, 'input') && String(tc.getAttribute('type') || '').toLowerCase() === 'hidden') continue;
          badTable = true;
        }
        if (badTable) markTable(el);
      }
      if (PARSER_SAFE_TABLE_PARTS[tag] === true) {
        var partParent = scopedParent(el);
        if (!(fragment && el === root) && !isHtmlIn(partParent, PARSER_SAFE_VALID_PARENTS[tag])) {
          markTable(el); // a stray table part
        }
        var allowedChildren = PARSER_SAFE_PART_CHILDREN[tag];
        if (allowedChildren) {
          var badPart = hasNonWhitespaceText(el);
          for (var pc = el.firstElementChild; pc && !badPart; pc = pc.nextElementSibling) {
            if (!isHtmlIn(pc, allowedChildren)) badPart = true;
          }
          if (badPart) {
            // The nearest enclosing table, or the topmost part of the chain.
            var top = el;
            for (p = partParent; p; p = scopedParent(p)) {
              if (isHtmlTag(p, 'table')) { top = p; break; }
              if (isHtmlIn(p, PARSER_SAFE_TABLE_PARTS)) top = p;
              else break;
            }
            markTable(top);
          }
        }
      }
    }

    // 4. Rename. Order and count of elements are unchanged.
    var result = root;
    for (var r = 0; r < renames.length; r++) {
      var original = renames[r];
      var placeholder = (original.ownerDocument || document).createElement(PARSER_SAFE_TAG);
      // The tag goes first, and a page-owned data-ps-tag on the original is
      // not copied, so it can never override the real tag.
      placeholder.setAttribute(PARSER_SAFE_TAG_ATTR, String(original.localName).toLowerCase());
      var attrs = original.attributes;
      for (var at = 0; at < attrs.length; at++) {
        if (String(attrs[at].name).toLowerCase() === PARSER_SAFE_TAG_ATTR) continue;
        try {
          placeholder.setAttribute(attrs[at].name, attrs[at].value);
        } catch (err) {
          try {
            placeholder.setAttributeNode(attrs[at].cloneNode(true));
          } catch (err2) { /* an attribute no element can carry is dropped */ }
        }
      }
      while (original.firstChild) placeholder.appendChild(original.firstChild);
      if (original.parentNode) {
        original.parentNode.replaceChild(placeholder, original);
      } else {
        result = placeholder;
      }
      if (cloneToNid && cloneToNid.has(original)) {
        cloneToNid.set(placeholder, cloneToNid.get(original));
        cloneToNid.delete(original);
      }
    }
    return result;
  }

  function utf8ByteLength(text) {
    var str = String(text || '');
    var bytes = 0;
    for (var i = 0; i < str.length; i++) {
      var code = str.charCodeAt(i);
      if (code < 0x80) {
        bytes += 1;
      } else if (code < 0x800) {
        bytes += 2;
      } else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < str.length) {
        var next = str.charCodeAt(i + 1);
        if (next >= 0xDC00 && next <= 0xDFFF) {
          bytes += 4;
          i++;
        } else {
          bytes += 3;
        }
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }

  function wireByteLength(value) {
    try {
      var json = JSON.stringify(value);
      if (json === undefined) return 0;
      if (typeof TextEncoder !== 'undefined') {
        return new TextEncoder().encode(json).byteLength;
      }
      if (typeof Buffer !== 'undefined') {
        return Buffer.byteLength(json, 'utf8');
      }
      return utf8ByteLength(json);
    } catch (err) {
      return Infinity;
    }
  }

  function sidecarWireLength(value) {
    return wireByteLength(value);
  }

  function findCloneElementByNid(root, cloneToNid, nid) {
    if (!root || !cloneToNid || nid === undefined || nid === null) return null;
    var key = String(nid);
    var elements = elementsUnderRoot(root);
    for (var i = 0; i < elements.length; i++) {
      if (String(cloneToNid.get(elements[i]) || '') === key) return elements[i];
    }
    return null;
  }

  function markCloneNidTruncated(root, cloneToNid, nid, truncatedNodeIds) {
    var cloneEl = findCloneElementByNid(root, cloneToNid, nid);
    if (!cloneEl) return false;
    var placeholder = replaceWithTruncatedPlaceholder(cloneEl, cloneToNid);
    if (!placeholder) return false;
    var placeholderNid = cloneToNid.get(placeholder) || nid;
    if (placeholderNid && truncatedNodeIds && typeof truncatedNodeIds.add === 'function') {
      truncatedNodeIds.add(String(placeholderNid));
    }
    return true;
  }

  function truncatedPayloadForNid(doc, nid) {
    var placeholder = createTruncatedPlaceholder(doc || document);
    return {
      html: placeholder.outerHTML || '',
      nodeIds: nid ? [String(nid)] : [],
      shadowRoots: [],
      frames: [],
      truncated: true,
      missingDescendants: 1
    };
  }

  function pruneSnapshotSidecarsForBudget(basePayload, shadowRoots, frames, clone, cloneToNid, truncatedNodeIds) {
    var base = Object.assign({}, basePayload || {});
    var keptShadowRoots = Array.isArray(shadowRoots) ? shadowRoots.slice() : [];
    var keptFrames = Array.isArray(frames) ? frames.slice() : [];
    var removed = 0;

    function currentWireLength() {
      return wireByteLength(Object.assign({}, base, {
        shadowRoots: keptShadowRoots,
        frames: keptFrames
      }));
    }

    while (currentWireLength() > snapshotBudgetBytes && (keptShadowRoots.length || keptFrames.length)) {
      var largestKind = '';
      var largestIndex = -1;
      var largestLength = -1;

      for (var s = 0; s < keptShadowRoots.length; s++) {
        var shadowLength = sidecarWireLength(keptShadowRoots[s]);
        if (shadowLength > largestLength) {
          largestLength = shadowLength;
          largestKind = 'shadow';
          largestIndex = s;
        }
      }
      for (var f = 0; f < keptFrames.length; f++) {
        var frameLength = sidecarWireLength(keptFrames[f]);
        if (frameLength > largestLength) {
          largestLength = frameLength;
          largestKind = 'frame';
          largestIndex = f;
        }
      }

      var ownerNid = '';
      if (largestKind === 'shadow') {
        var removedShadow = keptShadowRoots.splice(largestIndex, 1)[0];
        ownerNid = removedShadow && removedShadow.hostNid;
      } else if (largestKind === 'frame') {
        var removedFrame = keptFrames.splice(largestIndex, 1)[0];
        ownerNid = removedFrame && removedFrame.frameNid;
      } else {
        break;
      }
      markCloneNidTruncated(clone, cloneToNid, ownerNid, truncatedNodeIds);
      removed++;
      base.truncated = true;
      base.missingDescendants = (base.missingDescendants || 0) + 1;
      base.html = clone && clone.innerHTML ? clone.innerHTML : base.html;
      base.nodeIds = buildNodeIdSidecar(clone, cloneToNid, false);
    }

    return {
      html: base.html,
      nodeIds: base.nodeIds || [],
      shadowRoots: keptShadowRoots,
      frames: keptFrames,
      truncated: !!base.truncated,
      missingDescendants: base.missingDescendants || 0,
      removed: removed
    };
  }

  function markSnapshotPayloadTruncated(payload) {
    payload.truncated = true;
    return payload;
  }

  function fitSnapshotPayloadForBudget(payload, clone, cloneToNid, truncatedNodeIds) {
    var next = Object.assign({}, payload || {}, {
      nodeIds: Array.isArray(payload && payload.nodeIds) ? payload.nodeIds.slice() : [],
      shadowRoots: Array.isArray(payload && payload.shadowRoots) ? payload.shadowRoots.slice() : [],
      frames: Array.isArray(payload && payload.frames) ? payload.frames.slice() : [],
      stylesheets: Array.isArray(payload && payload.stylesheets) ? payload.stylesheets.slice() : [],
      inlineStyles: Array.isArray(payload && payload.inlineStyles) ? payload.inlineStyles.slice() : [],
      htmlAttrs: Object.assign({}, payload && payload.htmlAttrs ? payload.htmlAttrs : {}),
      bodyAttrs: Object.assign({}, payload && payload.bodyAttrs ? payload.bodyAttrs : {})
    });

    // CSSOM mode carries full stylesheet text in styleSources; copy the array
    // so the budget passes below can prune it without mutating the caller's
    // sources. Only present in cssom mode -- computed mode omits the field.
    if (Array.isArray(next.styleSources)) {
      next.styleSources = next.styleSources.slice();
    }

    // media[] (MEDIA-02) addresses nodes by nid; truncation can drop those nodes
    // from the clone. Copy the array so the prune below never mutates the
    // caller's baseline. Only present when the page had <video>/<audio>.
    if (Array.isArray(next.media)) {
      next.media = next.media.slice();
    }

    while (wireByteLength(next) > snapshotBudgetBytes && next.inlineStyles.length) {
      next.inlineStyles.pop();
      markSnapshotPayloadTruncated(next);
    }
    while (wireByteLength(next) > snapshotBudgetBytes && next.stylesheets.length) {
      next.stylesheets.pop();
      markSnapshotPayloadTruncated(next);
    }
    // A single large CSSOM source can dominate the payload; shed sources before
    // dropping DOM structure so an oversized stylesheet cannot blow the cap.
    while (wireByteLength(next) > snapshotBudgetBytes && Array.isArray(next.styleSources) && next.styleSources.length) {
      next.styleSources.pop();
      markSnapshotPayloadTruncated(next);
    }

    if (wireByteLength(next) > snapshotBudgetBytes && next.htmlStyle) {
      next.htmlStyle = '';
      markSnapshotPayloadTruncated(next);
    }
    if (wireByteLength(next) > snapshotBudgetBytes && next.bodyStyle) {
      next.bodyStyle = '';
      markSnapshotPayloadTruncated(next);
    }
    if (wireByteLength(next) > snapshotBudgetBytes && Object.keys(next.htmlAttrs).length) {
      next.htmlAttrs = {};
      markSnapshotPayloadTruncated(next);
    }
    if (wireByteLength(next) > snapshotBudgetBytes && Object.keys(next.bodyAttrs).length) {
      next.bodyAttrs = {};
      markSnapshotPayloadTruncated(next);
    }
    if (wireByteLength(next) > snapshotBudgetBytes && next.title) {
      next.title = '';
      markSnapshotPayloadTruncated(next);
    }
    if (wireByteLength(next) > snapshotBudgetBytes && next.url) {
      next.url = '';
      markSnapshotPayloadTruncated(next);
    }

    if (wireByteLength(next) > snapshotBudgetBytes && clone && cloneToNid) {
      var cloneEls = cloneElementsWithNodeIds(clone, cloneToNid);
      for (var i = cloneEls.length - 1; i >= 0 && wireByteLength(next) > snapshotBudgetBytes; i--) {
        var nid = cloneToNid.get(cloneEls[i]);
        if (markCloneNidTruncated(clone, cloneToNid, nid, truncatedNodeIds)) {
          next.html = clone.innerHTML || '';
          next.nodeIds = buildNodeIdSidecar(clone, cloneToNid, false);
          next.shadowRoots = collectShadowRootPayloads(document.body, next.nodeIds, truncatedNodeIds);
          next.frames = collectFramePayloads(document.body, cloneToNid, truncatedNodeIds);
          // WR-02: a dropped <video>/<audio> subtree leaves a media[] baseline
          // entry that addresses a nid no longer in nodeIds. Re-derive media[]
          // against the freshly rebuilt sidecar so the baseline can never
          // reference a truncated node (and dead entries stop counting toward
          // the cap).
          pruneMediaToNodeIds(next);
          next.missingDescendants = (next.missingDescendants || 0) + 1;
          markSnapshotPayloadTruncated(next);
        }
      }
    }

    if (wireByteLength(next) > messageLimitBytes) {
      next.html = '';
      next.nodeIds = [];
      next.shadowRoots = [];
      next.frames = [];
      next.inlineStyles = [];
      next.stylesheets = [];
      if (Array.isArray(next.styleSources)) next.styleSources = [];
      next.htmlAttrs = {};
      next.bodyAttrs = {};
      next.htmlStyle = '';
      next.bodyStyle = '';
      next.title = '';
      next.url = '';
      // WR-02: the hard reset empties every nid-addressed field; media[] must go
      // with them or an emptied snapshot would still ship a baseline that
      // addresses nodes nodeIds (now []) no longer contains. pruneMediaToNodeIds
      // filters against the now-empty sidecar, so media[] becomes [] (or stays
      // absent when the page had no media).
      pruneMediaToNodeIds(next);
      next.missingDescendants = (next.missingDescendants || 0) + 1;
      markSnapshotPayloadTruncated(next);
    }

    return next;
  }

  /**
   * Prune a budget-fitted snapshot payload's media[] baseline to entries whose
   * nid is still present in the payload's nodeIds sidecar (WR-02). Truncation
   * (clone-subtree drop or the over-cap hard reset) re-derives nodeIds but the
   * media[] array is independent, so without this an entry can address a node
   * the snapshot no longer carries. No-op when media[] is absent (the common
   * media-free page -- the field stays unset, preserving wire byte-identity).
   * Compares String(nid) because ensureNodeId stamps string nids and nodeIds
   * holds those same strings (renderer applyMediaBaseline also keys on String).
   * @param {Object} payload The mutable budget-fitted payload (next).
   */
  function pruneMediaToNodeIds(payload) {
    if (!payload || !Array.isArray(payload.media)) return;
    var ids = Array.isArray(payload.nodeIds) ? payload.nodeIds : [];
    var live = new Set();
    for (var i = 0; i < ids.length; i++) live.add(String(ids[i]));
    payload.media = payload.media.filter(function (m) {
      return m && live.has(String(m.nid));
    });
  }

  // =========================================================================
  // 0.45 MSEC-03 asset/media URL masking (plan 15-01)
  // =========================================================================

  // Token/PII query-param denylist (documented in docs/SECURITY.md §4). When
  // maskAssetUrls is on, these param NAMES are stripped from asset/media URLs
  // before the wire -- credential/signature/expiry params only; functional
  // params (w, h, q, format, v, id, t, ...) survive. Matching is CASE-
  // INSENSITIVE and exact-name OR denied-prefix (TOKEN_PARAM_PREFIXES). The set
  // is lowercased so isTokenParamName can do a single lowercased membership
  // test. Provider param names are CITED from each signing scheme (AWS SigV4/
  // SigV2, GCP signed-URL V4, Azure SAS); the generic set is a reasoned default.
  var TOKEN_PARAM_DENYLIST = {
    // AWS S3 / CloudFront presigned (SigV4) -- the x-amz- prefix subsumes these
    // but they are kept explicit for documentation/audit clarity.
    'x-amz-signature': 1, 'x-amz-credential': 1, 'x-amz-security-token': 1,
    'x-amz-algorithm': 1, 'x-amz-date': 1, 'x-amz-expires': 1, 'x-amz-signedheaders': 1,
    // AWS S3 / CloudFront presigned (SigV2 / canned policy)
    'awsaccesskeyid': 1, 'key-pair-id': 1, 'policy': 1,
    // Google Cloud Storage signed URL (V4) -- x-goog- prefix subsumes these.
    'x-goog-signature': 1, 'x-goog-credential': 1, 'x-goog-algorithm': 1,
    'x-goog-date': 1, 'x-goog-expires': 1, 'x-goog-signedheaders': 1, 'googleaccessid': 1,
    // Azure Blob SAS
    'sig': 1, 'se': 1, 'sp': 1, 'sv': 1, 'sr': 1, 'st': 1, 'skoid': 1, 'sktid': 1,
    'skt': 1, 'ske': 1, 'sks': 1, 'skv': 1, 'spr': 1, 'sip': 1, 'ss': 1, 'srt': 1,
    // Generic token/secret/auth/expiry
    'token': 1, 'access_token': 1, 'auth': 1, 'authorization': 1, 'apikey': 1,
    'api_key': 1, 'key': 1, 'signature': 1, 'sign': 1, 'hash': 1, 'hmac': 1,
    'jwt': 1, 'password': 1, 'passwd': 1, 'pwd': 1, 'secret': 1, 'session': 1,
    'sessionid': 1, 'sid': 1, 'expires': 1, 'expiry': 1
  };
  // Denied-name prefixes: any param whose lowercased name starts with one of
  // these is a token param (the AWS/GCP signed-URL families add provider-
  // specific x-amz-*/x-goog-* params beyond the explicit names above).
  var TOKEN_PARAM_PREFIXES = ['x-amz-', 'x-goog-'];

  /**
   * True when a query-param name is a token/PII param to strip: lowercased
   * exact-set membership OR starts-with a denied prefix. Case-insensitive.
   * @param {string} name
   * @returns {boolean}
   */
  function isTokenParamName(name) {
    if (!name || typeof name !== 'string') return false;
    var lower = name.toLowerCase();
    if (TOKEN_PARAM_DENYLIST[lower] === 1) return true;
    for (var i = 0; i < TOKEN_PARAM_PREFIXES.length; i++) {
      if (lower.indexOf(TOKEN_PARAM_PREFIXES[i]) === 0) return true;
    }
    return false;
  }

  /**
   * True when a URL fragment (the part after '#') carries a denied token param
   * (review WR-04). OAuth implicit flow returns tokens in the fragment
   * (#access_token=...); the fragment is never sent in the asset GET, but the
   * URL STRING crosses the relay to a possibly-cross-origin viewer, so a token
   * there is still a disclosure. We parse the fragment as a URLSearchParams and
   * report whether any name is denylisted. Empty / token-free fragments report
   * false so the no-strip byte-identity path is preserved (a plain `#section-2`
   * anchor never triggers a rewrite).
   * @param {string} hash - u.hash, including the leading '#' (or '')
   * @returns {boolean}
   */
  function fragmentHasTokenParam(hash) {
    if (!hash || hash.length < 2) return false;   // '' or bare '#' -> no token
    var body = hash.charAt(0) === '#' ? hash.slice(1) : hash;
    if (body.indexOf('=') === -1) return false;   // plain anchor, not key=value
    var fragParams;
    try { fragParams = new URLSearchParams(body); }
    catch (e) { return false; }                   // unparseable -> not a token map
    var found = false;
    fragParams.forEach(function (_v, k) { if (isTokenParamName(k)) found = true; });
    return found;
  }

  /**
   * Strip the TOKEN_PARAM_DENYLIST params from a URL (the maskAssetUrls path).
   * PURE: parses with new URL() in try/catch (a non-absolute/opaque URL --
   * data:/blob:/relative -- throws and is returned UNCHANGED). Returns the
   * original `url` string when nothing was stripped (Pitfall 1: new URL()
   * .toString() normalizes host case / default port / trailing slash / percent-
   * encoding, which would diverge the wire even with masking effectively off for
   * this URL). Only emits u.toString() when a query param was deleted OR a
   * token-bearing fragment was dropped.
   *
   * Fragment handling (review WR-04): a token in the fragment
   * (#access_token=...) is not part of u.search, so the query strip never sees
   * it, yet the full URL string -- fragment included -- crosses the relay to a
   * possibly-cross-origin viewer. When the fragment carries a denylisted param
   * name we drop the WHOLE fragment (it is never needed for an asset/media
   * fetch); a benign anchor fragment (no '=', or no denied name) is left intact
   * so byte-identity holds on the no-strip path.
   * @param {string} url
   * @returns {string}
   */
  function stripTokenParams(url) {
    var u;
    try { u = new URL(url); }
    catch (e) { return url; }            // non-absolute / opaque -> leave as-is
    var dropFragment = fragmentHasTokenParam(u.hash);
    // No query AND no token fragment -> unchanged (byte-identity). A token-only
    // fragment URL has no u.search, so the old `if (!u.search) return url` fast
    // path would have leaked it; gate the early return on the fragment too.
    if (!u.search && !dropFragment) return url;
    var changed = dropFragment;
    // Snapshot the keys first: URLSearchParams is live, deleting while iterating
    // skips entries. URLSearchParams preserves order and repeated keys.
    var keys = [];
    u.searchParams.forEach(function (_v, k) { keys.push(k); });
    for (var i = 0; i < keys.length; i++) {
      if (isTokenParamName(keys[i])) { u.searchParams.delete(keys[i]); changed = true; }
    }
    if (dropFragment) u.hash = '';        // redact the token-bearing fragment
    return changed ? u.toString() : url;  // original string identity when untouched
  }

  /**
   * PURE asset/media URL masking helper (MSEC-03). Decides the wire value for a
   * single URL attribute value: a custom redactor (maskAssetUrlFn) first, then
   * the boolean token-param strip (maskAssetUrls), else the URL UNCHANGED
   * (off-by-default -> byte-identical wire). NEVER reads the DOM or mutates a
   * clone -- the caller owns the clone mutation / placeholder swap.
   *
   * Fail-closed direction (Pitfall 3): maskAssetUrlFn mirrors safeMaskText's
   * try/catch but the catch returns null (BLOCK), not the asterisk default --
   * a thrown URL redactor is an undecided-unsafe URL, which must NOT be fetched.
   * @param {string} url
   * @param {{attr: string, tag: string, nid: string, kind: ('image'|'media')}} [ctx]
   * @returns {string|null} replacement URL, the unchanged URL, or null (block)
   */
  function maskAssetUrlForWire(url, ctx) {
    if (!url || typeof url !== 'string') return url;
    // 1. Custom redactor first -- full host control, FAIL CLOSED on throw.
    if (maskAssetUrlFn) {
      try {
        var out = maskAssetUrlFn(url, ctx || {});
        if (out === null) return null;     // explicit block -> placeholder/remove
        return String(out);                // redacted replacement
      } catch (err) {
        logger.error('[DOM Stream] maskAssetUrlFn failed; URL blocked (fail-closed)', err);
        return null;                       // THROW -> block (never raise, never pass raw)
      }
    }
    // 2. Boolean token/PII strip.
    if (maskAssetUrls) {
      return stripTokenParams(url);
    }
    // 3. Default OFF -> unchanged (byte-identical wire).
    return url;
  }

  // =========================================================================
  // 0.5 SEC-01 Sanitization chokepoint
  // =========================================================================

  /**
   * Snapshot the sanitization counters (plain copy, for the aggregate strip
   * warn's before/after comparison and as the warn payload).
   * @returns {Object} counter snapshot
   */
  function sanitizeCountersSnapshot() {
    return {
      strippedHandlers: sanitizeCounters.strippedHandlers,
      blockedUrlSchemes: sanitizeCounters.blockedUrlSchemes,
      blockedSubtrees: sanitizeCounters.blockedSubtrees,
      cssScrubs: sanitizeCounters.cssScrubs,
      maskedTextNodes: sanitizeCounters.maskedTextNodes,
      maskedInputs: sanitizeCounters.maskedInputs,
      maskedAssetUrls: sanitizeCounters.maskedAssetUrls
    };
  }

  /**
   * Emit ONE aggregate strip warn per serialization pass when any
   * sanitization counter moved during that pass (counted + logged, never
   * silent -- CONTEXT observability decision; aggregate, not per-strip
   * spam). Called once per serializeDOM pass and once per mutation flush.
   * @param {Object} before - counter snapshot taken before the pass
   */
  function warnIfSanitizeStrips(before) {
    var after = sanitizeCountersSnapshot();
    var moved = false;
    for (var key in after) {
      if (Object.prototype.hasOwnProperty.call(after, key) && after[key] !== before[key]) {
        moved = true;
        break;
      }
    }
    if (moved) {
      logger.warn('[DOM Stream] sanitization strips', after);
    }
  }

  // Serialization-path inventory (keep ACCURATE -- this list is the ground
  // truth the plan 03-05 chokepoint purity scan audits, Pitfall 1; mirrors
  // the WR-03 wire-value insertion-point inventory in
  // src/renderer/snapshot.js):
  //   1. serializeDOM clone walk          -- 'element' dispatch (drop
  //      decision at the old script/noscript site, before nid assignment,
  //      plus a post-absolutification re-scrub per pair and an
  //      iframe-branch scrub)
  //   2. processAddedNode add-op subtrees -- 'subtree' dispatch on the
  //      detached wire clone (the live node is NEVER scrubbed)
  //   3. attr-op branch                   -- 'attr' dispatch, after
  //      absolutifyUrl/absolutifySrcset so the scheme check runs on final
  //      wire values
  //   4. characterData text branch       -- 'text' dispatch (SEC-03
  //      masking seam, plan 03-03)
  //   5. E2 text-childlist branch        -- 'text' dispatch (same seam)
  //   6. input/change value branch       -- 'input' dispatch (CAPT-05
  //      masking seam for event-driven form state)
  // Markup paths (1, 2 and the shadow-root, frame and subtree-response
  // clones) also run neutralizeParserHostileNesting AFTER their last
  // sanitizeForWire call: a structural rename (quick task 261202-jwf), never a
  // scrub, so masking and the URL and handler strips always see original tags.
  // Head inline <style> text additionally routes through the 'css' dispatch
  // at the serializeDOM collection site (a value scrub, not a markup walk).
  // Side channels that BYPASS the markup scrub AND the masking helpers BY
  // DESIGN: the dialog relay (setupDialogRelay -- see the T-03-26
  // disposition comment there) and the overlay broadcast
  // (broadcastOverlayState) carry text/metadata only and are rendered via
  // textContent in the viewer (overlays.js, threat T-02-04) -- no HTML
  // parse path exists for them.

  /**
   * The capture-side sanitization chokepoint (SEC-01): the single named
   * function through which every serialization path emits. Blocklist
   * policy, fidelity-first (CONTEXT locked decision: allowlist rejected) --
   * benign content passes through byte-identical. Strips apply ONLY to
   * detached clones / wire values, never to the live observed page (threat
   * T-03-06). Dispatch shapes (kind, payload -> result):
   *
   *   'element', { orig, clone }         -> { drop?: true }
   *     Scrubs one detached clone element in place; { drop: true } for
   *     script/noscript (reference-parity strip, uncounted) and
   *     object/embed (SEC-01 blocklist, counted).
   *   'subtree', { root, liveRoot }      -> { drop?: true }
   *     Walks a detached wire clone (root + descendants), element-scrubbing
   *     each and removing forbidden descendants; { drop: true } when the
   *     root itself is forbidden.
   *   'attr',    { name, value, target } -> { drop?: true, value?: string }
   *     Attr-op gate: on* and srcdoc ops are DROPPED, dangerous URL schemes
   *     neutralize to '', style values are CSS-scrubbed; everything else
   *     passes through unchanged.
   *   'text',    { text, owner }         -> { text }
   *     SEC-03 masking seam (plan 03-03): maskTextSelector / maskTextFn
   *     applied against the LIVE owner element's ancestry (incrementing
   *     maskedTextNodes); Phase 8 CAPT-05 typed-text capture plugs into the
   *     same seam.
   *   'input',   { value, owner }        -> { value }
   *     CAPT-05 masking seam for event-driven form values. Password inputs
   *     and maskInputs/maskInputFn are applied before transport.
   *   'css',     { css }                 -> { css }
   *     Targeted CSS value scrub (scrubCssText) for head inline styles.
   *
   * @param {string} kind - dispatch tag
   * @param {Object} payload - shape per dispatch tag (above)
   * @returns {Object} per-dispatch result object
   */
  function sanitizeForWire(kind, payload) {
    if (kind === 'element') {
      var clone = payload.clone;
      if (!clone || clone.nodeType !== Node.ELEMENT_NODE) return {};
      var tag = clone.tagName ? String(clone.tagName).toLowerCase() : '';
      // script/noscript: reference-parity strip -- NOT counted (the
      // reference already dropped these from snapshots; counting them
      // would fire the strip warn on every benign page with a <script>).
      if (tag === 'script' || tag === 'noscript') {
        return { drop: true };
      }
      // object/embed: SEC-01 blocklist drop (CONTEXT decision: drop the
      // whole subtree, no placeholder -- threat T-03-04).
      if (tag === 'object' || tag === 'embed') {
        sanitizeCounters.blockedSubtrees++;
        return { drop: true };
      }
      // Collect attribute names FIRST: clone.attributes is a LIVE
      // NamedNodeMap, so removing while iterating skips entries.
      var attrNames = [];
      var attrList = clone.attributes;
      if (attrList) {
        for (var i = 0; i < attrList.length; i++) {
          if (attrList[i] && attrList[i].name) attrNames.push(attrList[i].name);
        }
      }
      for (var n = 0; n < attrNames.length; n++) {
        var rawName = attrNames[n];
        var lowName = String(rawName).toLowerCase();
        // on* handler attrs: stripped on EVERY element regardless of
        // namespace (serializeShellAttributes precedent generalized to all
        // paths -- threats T-03-01/T-03-03, Pitfall 4).
        if (lowName.indexOf('on') === 0) {
          clone.removeAttribute(rawName);
          sanitizeCounters.strippedHandlers++;
          continue;
        }
        // srcdoc: a whole nested attacker document in one attribute --
        // dropped outright, counted as a blocked subtree (T-03-04).
        if (lowName === 'srcdoc') {
          clone.removeAttribute(rawName);
          sanitizeCounters.blockedSubtrees++;
        }
      }
      // URL-carrying attributes: dangerous schemes are removed, not
      // rewritten to href="". Empty hrefs navigate to the iframe's own URL
      // on click, so removal is the inert mirror behavior required by the
      // Phase 3 browser checkpoint.
      for (var u = 0; u < URL_ATTRS.length; u++) {
        var urlVal = clone.getAttribute(URL_ATTRS[u]);
        if (urlVal && hasDangerousScheme(urlVal)) {
          clone.removeAttribute(URL_ATTRS[u]);
          sanitizeCounters.blockedUrlSchemes++;
        }
      }
      // MSEC-03 asset/media URL masking (plan 15-01): route each SURVIVING
      // URL-attr value through the dedicated 'asset-url'/'media-url' dispatch
      // AFTER the scheme scrub (a hostile scheme is already gone, so it never
      // reaches maskAssetUrlForWire). Gated on the masking config so the
      // off-by-default path is wire-identical (no per-attr work, no string
      // churn). A null result BLOCKS -> remove the attribute (the viewer never
      // fetches it); a changed value replaces it. The live element is never
      // touched (clone-only, Phase 7 invariant).
      if (maskAssetUrls || maskAssetUrlFn) {
        var elNid = getTrackedNodeId(payload.orig) || '';
        for (var um = 0; um < URL_ATTRS.length; um++) {
          var maskAttr = URL_ATTRS[um];
          var maskVal = clone.getAttribute(maskAttr);
          if (!maskVal) continue;
          var maskKind = assetUrlKindForTag(tag);
          var maskRes = sanitizeForWire(maskKind === 'media' ? 'media-url' : 'asset-url', {
            value: maskVal,
            ctx: { attr: maskAttr, tag: tag, nid: elNid, kind: maskKind }
          });
          if (maskRes.value === null) {
            clone.removeAttribute(maskAttr);
          } else if (maskRes.value !== maskVal) {
            clone.setAttribute(maskAttr, maskRes.value);
          }
        }
      }
      var formactionVal = clone.getAttribute('formaction');
      if (formactionVal && hasDangerousScheme(formactionVal)) {
        clone.removeAttribute('formaction');
        sanitizeCounters.blockedUrlSchemes++;
      }
      // SVG xlink:href (getAttributeNS per the serializeDOM precedent).
      try {
        var xlinkVal = clone.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
        if (xlinkVal && hasDangerousScheme(xlinkVal)) {
          clone.removeAttributeNS('http://www.w3.org/1999/xlink', 'href');
          sanitizeCounters.blockedUrlSchemes++;
        }
      } catch (e) { /* not an SVG element or no xlink support */ }
      // srcset: per-candidate scheme check (benign values byte-identical).
      var srcsetVal = clone.getAttribute('srcset');
      if (srcsetVal) {
        var scrubbedSrcset = scrubSrcset(srcsetVal);
        if (scrubbedSrcset !== srcsetVal) {
          clone.setAttribute('srcset', scrubbedSrcset);
          sanitizeCounters.blockedUrlSchemes++;
        }
      }
      // style attribute: targeted CSS value scrub.
      var styleVal = clone.getAttribute('style');
      if (styleVal) {
        var scrubbedStyle = scrubCssText(styleVal);
        if (scrubbedStyle !== styleVal) {
          clone.setAttribute('style', scrubbedStyle);
          sanitizeCounters.cssScrubs++;
        }
      }
      // <style> ELEMENT text: same CSS value scrub as head styles. This is
      // the namespace-confusion mXSS surface (threat T-03-03): a confused
      // parse can leave hostile markup as the style element's RAW TEXT,
      // invisible to attribute enumeration -- scrubCssText pass 5 removes
      // it. Detached clone only; the live element's text is untouched.
      if (tag === 'style') {
        var styleElText = clone.textContent;
        if (styleElText) {
          var scrubbedElText = scrubCssText(styleElText);
          if (scrubbedElText !== styleElText) {
            clone.textContent = scrubbedElText;
            sanitizeCounters.cssScrubs++;
          }
        }
      }
      // SEC-03 masking pass (plan 03-03), applied ONCE per clone: the pairs
      // walk routes each pair through this dispatch twice (drop decision +
      // final-wire-value re-scrub), and a second application would corrupt
      // custom mask fn output -- so the pass marks the clone with a JS-only
      // property that never serializes (clone-only; live nodes are never
      // touched, threat T-03-06).
      if (!clone._psMasked) {
        clone._psMasked = true;
        if (payload.orig) {
          maskInputCloneValue(clone, payload.orig);
        }
        // maskTextSelector: the LIVE element's ancestry decides (orig is
        // null for detached subtree descendants -- those are masked by the
        // 'subtree' dispatch, which knows the inherited root state).
        if (payload.orig && maskTextMatches(payload.orig)) {
          maskDirectChildText(clone, payload.orig, safeMaskText, 'maskedTextNodes');
        }
      }
      return {};
    }

    if (kind === 'subtree') {
      var root = payload.root;
      if (!root || root.nodeType !== Node.ELEMENT_NODE) return {};
      // Root itself forbidden (script/noscript/object/embed): signal the
      // caller to emit nothing rather than an empty-html op.
      var rootResult = sanitizeForWire('element', { orig: payload.liveRoot, clone: root });
      if (rootResult && rootResult.drop) {
        return { drop: true };
      }
      // SEC-03: every descendant uses its LIVE counterpart when available,
      // so maskTextSelector sees full live ancestry (detached clones cannot)
      // and maskInputs/password rules consult the real form control type.
      var liveDescendants = (payload.liveRoot && payload.liveRoot.querySelectorAll)
        ? payload.liveRoot.querySelectorAll('*')
        : [];
      var descendants = root.querySelectorAll('*');
      for (var d = 0; d < descendants.length; d++) {
        var desc = descendants[d];
        var liveDesc = liveDescendants[d] || null;
        // Skip nodes already detached with a removed forbidden ancestor
        // (querySelectorAll is static; removal does not re-enumerate).
        if (!root.contains(desc)) continue;
        if (liveDesc && wireDroppedWithAncestors(liveDesc.parentElement)) continue;
        if (liveDesc && blockedWithAncestors(liveDesc.parentElement)) continue;
        if (liveDesc && maskMediaWithAncestors(liveDesc.parentElement)) continue;
        // blockSelector OR maskMediaSelector (MSEC-03): degrade the matched
        // element to the same dimension-only block placeholder.
        if (liveDesc && (blockMatches(liveDesc) || maskMediaMatches(liveDesc))) {
          replaceWithBlockPlaceholder(liveDesc, desc, readBlockRect(liveDesc), payload.cloneToNid);
          continue;
        }
        var descResult = sanitizeForWire('element', { orig: liveDesc, clone: desc });
        if (descResult && descResult.drop && desc.parentNode) {
          desc.parentNode.removeChild(desc);
        }
      }
      return {};
    }

    if (kind === 'attr') {
      var attrName = String(payload.name || '').toLowerCase();
      // on* handler attr mutations: the op is DROPPED entirely, never
      // value-neutralized -- the mirror must not even learn the attribute
      // name (Pitfall 5: this branch bypassed the snapshot sanitizer).
      if (attrName.indexOf('on') === 0) {
        sanitizeCounters.strippedHandlers++;
        return { drop: true };
      }
      // srcdoc: dropped, matching the element-path attribute strip.
      if (attrName === 'srcdoc') {
        sanitizeCounters.blockedSubtrees++;
        return { drop: true };
      }
      // style: targeted CSS value scrub (A2: style attr mutations flow
      // through this branch as full inline-style serializations).
      if (attrName === 'style') {
        var scrubbedAttrCss = scrubCssText(payload.value);
        if (scrubbedAttrCss !== payload.value) {
          sanitizeCounters.cssScrubs++;
        }
        return { value: scrubbedAttrCss };
      }
      // srcset: per-candidate scheme neutralization.
      if (attrName === 'srcset' && payload.value) {
        var scrubbedAttrSrcset = scrubSrcset(payload.value);
        if (scrubbedAttrSrcset !== payload.value) {
          sanitizeCounters.blockedUrlSchemes++;
        }
        return { value: scrubbedAttrSrcset };
      }
      // URL-carrying attrs: dangerous schemes remove the attr on the mirror.
      // Preserving href with an empty value is still navigable in real
      // browsers, so null is the inert ATTR-op shape (diff.js removeAttribute).
      if ((URL_ATTRS.indexOf(attrName) !== -1 || attrName === 'formaction' || attrName === 'xlink:href')
          && payload.value && hasDangerousScheme(payload.value)) {
        sanitizeCounters.blockedUrlSchemes++;
        return { value: null };
      }
      // MSEC-03 asset/media URL masking (plan 15-01): the mutation 'attr' path's
      // URL values flow through the SAME dedicated dispatch after the scheme
      // scrub above. A null result becomes the inert ATTR-op shape ({ value:
      // null } -> diff.js removeAttribute), matching the dangerous-scheme branch.
      // Gated on config so off-by-default attr ops are byte-identical.
      if ((maskAssetUrls || maskAssetUrlFn)
          && URL_ATTRS.indexOf(attrName) !== -1 && payload.value) {
        var attrTag = (payload.target && payload.target.tagName)
          ? String(payload.target.tagName).toLowerCase() : '';
        var attrMaskKind = assetUrlKindForTag(attrTag);
        var attrMaskRes = sanitizeForWire(attrMaskKind === 'media' ? 'media-url' : 'asset-url', {
          value: payload.value,
          ctx: {
            attr: attrName, tag: attrTag,
            nid: getTrackedNodeId(payload.target) || '', kind: attrMaskKind
          }
        });
        return { value: attrMaskRes.value };
      }
      if (attrName === 'value' && (shouldMaskInput(payload.target) || isOptionUnderMaskedSelect(payload.target))) {
        var maskedAttrValue = safeMaskInput(payload.value == null ? '' : payload.value, payload.target);
        if (maskedAttrValue !== payload.value) {
          sanitizeCounters.maskedInputs++;
        }
        return { value: maskedAttrValue };
      }
      return { value: payload.value };
    }

    if (kind === 'text') {
      // SEC-03 masking (plan 03-03): BOTH text-op branches (characterData
      // and the E2 text-childlist branch) route through this one hook. The
      // owner element is LIVE, so closest() sees the full ancestry. Phase 8
      // CAPT-05 typed-text capture plugs into the same seam. Unmasked text
      // passes through unchanged (default-off: zero wire change without
      // masking config).
      if (shouldMaskInput(payload.owner)) {
        var maskedInputText = safeMaskInput(payload.text == null ? '' : payload.text, payload.owner);
        if (maskedInputText !== payload.text) {
          sanitizeCounters.maskedInputs++;
        }
        return { text: maskedInputText };
      }
      if (maskTextMatches(payload.owner)) {
        var maskedOpText = safeMaskText(payload.text, payload.owner);
        if (maskedOpText !== payload.text) {
          sanitizeCounters.maskedTextNodes++;
        }
        return { text: maskedOpText };
      }
      return { text: payload.text };
    }

    if (kind === 'input') {
      var inputValue = payload.value == null ? '' : String(payload.value);
      if (shouldMaskInput(payload.owner)) {
        var maskedValue = safeMaskInput(inputValue, payload.owner);
        if (maskedValue !== inputValue) {
          sanitizeCounters.maskedInputs++;
        }
        return { value: maskedValue };
      }
      return { value: inputValue };
    }

    if (kind === 'css') {
      var scrubbedCss = scrubCssText(payload.css);
      if (scrubbedCss !== payload.css) {
        sanitizeCounters.cssScrubs++;
      }
      return { css: scrubbedCss };
    }

    // MSEC-03 asset/media URL masking (plan 15-01). The single dedicated seam
    // for redacting/stripping/blocking a URL attribute value -- a thin wrapper
    // around the PURE maskAssetUrlForWire helper so URL masking lives in ONE
    // testable place rather than overloading the 'attr' path. 'asset-url' and
    // 'media-url' share one branch (the behavior is identical); the asset-vs-
    // media distinction travels in payload.ctx.kind ('image'|'media'). The
    // 'element' and 'attr' paths route their surviving URL-attr values through
    // this branch AFTER the hasDangerousScheme scrub (a hostile scheme is gone
    // before masking runs). Returns the same { value } discriminated shape as
    // 'attr'; value === null signals block -> the caller removes the attribute /
    // emits a placeholder.
    if (kind === 'asset-url' || kind === 'media-url') {
      var maskedUrl = maskAssetUrlForWire(payload.value, payload.ctx);
      if (maskedUrl !== payload.value) {
        sanitizeCounters.maskedAssetUrls++;
      }
      return { value: maskedUrl };
    }

    return {};
  }

  /**
   * Map a tag name to the maskAssetUrlFn ctx.kind ('media' for the media
   * elements that carry a fetchable URL, 'image' for everything else -- <img>,
   * SVG <image>, <link>, <a>, ...). Used to build the ctx for the 'asset-url'/
   * 'media-url' dispatch so a host redactor can branch on asset-vs-media.
   * @param {string} tag lowercased tag name
   * @returns {('image'|'media')}
   */
  function assetUrlKindForTag(tag) {
    return (tag === 'video' || tag === 'audio' || tag === 'source') ? 'media' : 'image';
  }

  // =========================================================================
  // 1. DOM Serializer
  // =========================================================================

  /**
   * Absolutify a URL attribute value relative to the current document.
   * Note: javascript: URLs pass through unchanged HERE (reference parity --
   * this helper stays a pure URL resolver); the SEC-01 chokepoint
   * (sanitizeForWire) neutralizes dangerous schemes AFTER absolutification,
   * so the scheme check always runs on final wire values.
   * @param {string} val - The attribute value
   * @returns {string} Absolute URL or original value if invalid
   */
  function absolutifyUrl(val, baseDoc) {
    if (!val || val.startsWith('data:') || val.startsWith('blob:') || val.startsWith('javascript:')) {
      return val;
    }
    try {
      var base = baseDoc && baseDoc.baseURI ? baseDoc.baseURI : document.baseURI;
      return new URL(val, base).href;
    } catch (e) {
      return val;
    }
  }

  /**
   * Absolutify srcset attribute (comma-separated URL descriptors).
   * @param {string} srcset
   * @returns {string}
   */
  function absolutifySrcset(srcset, baseDoc) {
    if (!srcset) return srcset;
    var candidates = parseSrcsetCandidates(srcset);
    if (!candidates.length) return srcset;
    return candidates.map(function(candidate) {
      return formatSrcsetCandidate({
        url: absolutifyUrl(candidate.url, baseDoc),
        descriptor: candidate.descriptor
      });
    }).join(', ');
  }

  /**
   * Collect computed styles for an element as inline style text.
   * Iterates CURATED_PROPS (~85 visual-fidelity properties) instead of all
   * 300+ computed properties. Skips common defaults to reduce payload size
   * (D-04, D-07, D-08).
   * @param {Element} original - The original DOM element (for getComputedStyle)
   * @param {string[]} [props] - Property list; defaults to CURATED_PROPS
   * @returns {string} 'prop:value;...' style text
   */
  function collectComputedStyleText(original, props) {
    try {
      var view = original && original.ownerDocument && original.ownerDocument.defaultView
        ? original.ownerDocument.defaultView
        : window;
      var computed = view.getComputedStyle(original);
      var styles = [];
      var styleProps = props || CURATED_PROPS;

      for (var i = 0; i < styleProps.length; i++) {
        var prop = styleProps[i];
        var val = computed.getPropertyValue(prop);
        if (!val || val === '') continue;
        // Skip common defaults to reduce payload (per D-08)
        if (STYLE_DEFAULTS[prop] === val) continue;
        // Skip values that are just browser defaults for most elements
        if (val === '0px' || val === 'normal' || val === 'none' || val === 'auto' || val === '0s' || val === '0px 0px') {
          if (!STYLE_DEFAULTS[prop]) continue;
        }
        styles.push(prop + ':' + val);
      }

      return styles.join(';');
    } catch (e) {
      // getComputedStyle can fail for detached elements
      return '';
    }
  }

  /**
   * Capture curated computed styles from the original element onto the clone
   * as an inline style attribute.
   * @param {Element} original
   * @param {Element} clone
   */
  function captureComputedStyles(original, clone) {
    var styleText = collectComputedStyleText(original, CURATED_PROPS);
    if (styleText) {
      clone.setAttribute('style', styleText);
    }
  }

  function collectSubtreeComputedStyles(root) {
    var styles = new WeakMap();
    if (!root || root.nodeType !== Node.ELEMENT_NODE) return styles;
    var liveElements = [root];
    if (root.querySelectorAll) {
      var descendants = root.querySelectorAll('*');
      for (var i = 0; i < descendants.length; i++) liveElements.push(descendants[i]);
    }
    for (var e = 0; e < liveElements.length; e++) {
      var styleText = collectComputedStyleText(liveElements[e], CURATED_PROPS);
      if (styleText) styles.set(liveElements[e], styleText);
    }
    return styles;
  }

  /**
   * Serialize the attributes of a shell element (html/body), dropping style
   * and on* handler attributes. This was the reference's ONLY on*-strip
   * site; Phase 3 SEC-01 generalized the same name test to every
   * serialization path via the sanitizeForWire chokepoint (threat T-03-01).
   * @param {Element} el
   * @returns {Object} name -> value attribute map
   */
  function serializeShellAttributes(el) {
    var attrs = {};
    if (!el || !el.attributes) return attrs;
    for (var i = 0; i < el.attributes.length; i++) {
      var attr = el.attributes[i];
      if (!attr || !attr.name) continue;
      var name = String(attr.name).toLowerCase();
      if (name === 'style' || name.indexOf('on') === 0) continue;
      attrs[name] = String(attr.value || '');
    }
    return attrs;
  }

  /**
   * Serialize the full DOM body into a clean HTML string.
   * Strips scripts, absolutifies URLs, assigns stable node identity through
   * the internal mirror, renders iframes live with absolutified src, and
   * captures curated computed styles.
   *
   * @returns {Object} { html, stylesheets, scrollX, scrollY, viewportWidth, viewportHeight,
   *                     pageWidth, pageHeight, url, title }
   */
  function serializeDOM() {
    // SEC-01: counter snapshot for the ONE aggregate strip warn per pass.
    var sanBefore = sanitizeCountersSnapshot();

    // Clone the body for transformation
    var clone = document.body.cloneNode(true);
    var cloneToNid = new Map();

    // Build a map from original elements to cloned elements for computed style capture.
    // Walk original body and clone in parallel using TreeWalker.
    var origWalker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_ELEMENT,
      null
    );
    var cloneWalker = document.createTreeWalker(
      clone,
      NodeFilter.SHOW_ELEMENT,
      null
    );

    // Collect elements to process (TreeWalker is live, so modifying during walk is risky)
    var pairs = [];
    var origEl = origWalker.nextNode();
    var cloneEl = cloneWalker.nextNode();
    while (origEl && cloneEl) {
      pairs.push({ orig: origEl, clone: cloneEl });
      origEl = origWalker.nextNode();
      cloneEl = cloneWalker.nextNode();
    }

    // Elements to remove from clone (scripts, noscript, host-flagged elements)
    var toRemove = [];
    var blockedPairs = [];
    // ASST-04: clones whose absolutified asset refs are non-shareable
    // (blob:/oversized-data:). Collected during the walk, their live rects
    // read together below (single-pass layout discipline), then swapped for a
    // dimensioned placeholder after the walk -- exactly like blockedPairs.
    var assetUnavailablePairs = [];

    for (var i = 0; i < pairs.length; i++) {
      var orig = pairs[i].orig;
      var cl = pairs[i].clone;
      var tag = cl.tagName ? cl.tagName.toLowerCase() : '';

      if (wireDroppedWithAncestors(orig.parentElement)) {
        reserveNodeId();
        continue;
      }

      // SEC-01 drop decision routed through the chokepoint: script/noscript
      // (reference parity) plus object/embed (blocklist) -- the decision
      // logic lives INSIDE sanitizeForWire; this loop only routes. The same
      // call scrubs the surviving clone's RAW attribute values (the
      // post-absolutification re-scrub below covers final wire values).
      // Dropped elements exit BEFORE node-id assignment, exactly like the
      // reference's script/noscript handling.
      var elemDecision = sanitizeForWire('element', { orig: orig, clone: cl });
      if (elemDecision && elemDecision.drop) {
        toRemove.push(cl);
        continue;
      }

      // skipElement seam: elements the host flags (its own UI) are dropped
      // from the clone before any node-id assignment. The default predicate
      // returns false, which matches the reference running on a page with no
      // host overlay present. Exception-contained: a throwing host predicate
      // is logged and treated as not-skipped (never escapes start()).
      if (safeSkipElement(cl)) {
        toRemove.push(cl);
        continue;
      }
      // Reference parity (dom-stream.js 420-424): descendants of a
      // host-skipped element are skipped too, with NO node-id assignment --
      // removing the skipped root above already drops the whole subtree
      // from the clone.
      if (skipElementWithAncestors(cl)) {
        continue;
      }

      // blockSelector / maskMediaSelector: descendants of a blocked OR masked
      // root get no nid assignment (the root swap discards the whole cloned
      // subtree). The root itself is still tracked, then replaced after this
      // walk by a dimension-preserving placeholder whose identity travels in
      // nodeIds. maskMediaSelector (MSEC-03) reuses the blockSelector placeholder
      // path verbatim so a masked <video>/<audio> degrades to the same identity-
      // only dimensioned <div> (A3: no distinct reason attr -- "masked" and
      // "blocked" are visually identical and the masked element legitimately
      // carries no identity-leaking attribute).
      if (blockedWithAncestors(orig.parentElement) || maskMediaWithAncestors(orig.parentElement)) {
        continue;
      }
      if (blockMatches(orig) || maskMediaMatches(orig)) {
        assignNodeId(orig, cl, cloneToNid);
        blockedPairs.push({ orig: orig, clone: cl });
        continue;
      }

      // Frame documents travel only through frames[] sidecars; the shell
      // iframe remains inert and content-free in the main html.
      if (tag === 'iframe') {
        assignNodeId(orig, cl, cloneToNid);
        prepareIframeWireShell(orig, cl);
        continue;
      }

      // Assign stable node identity in the internal mirror and sidecar map.
      var nid = assignNodeId(orig, cl, cloneToNid);

      // Canvas-to-img conversion: capture canvas content before it's lost in the clone
      if (tag === 'canvas') {
        try {
          var dataUrl = orig.toDataURL('image/png');
          var img = clone.ownerDocument.createElement('img');
          img.src = dataUrl;
          img.setAttribute('style', 'width:' + (orig.width || 300) + 'px;height:' + (orig.height || 150) + 'px;');
          if (cl.parentNode) {
            cl.parentNode.replaceChild(img, cl);
            cloneToNid.delete(cl);
            if (nid) cloneToNid.set(img, nid);
          }
        } catch (e) {
          // Tainted canvas or security error -- leave as empty canvas
        }
        continue;
      }

      // Absolutify URL attributes
      for (var a = 0; a < URL_ATTRS.length; a++) {
        var attrVal = cl.getAttribute(URL_ATTRS[a]);
        if (attrVal) {
          cl.setAttribute(URL_ATTRS[a], absolutifyUrl(attrVal));
        }
      }

      // SVG xlink:href absolutification
      try {
        var xlinkHref = cl.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
        if (xlinkHref) {
          cl.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', absolutifyUrl(xlinkHref));
        }
      } catch (e) { /* not an SVG element or no xlink support */ }

      // Absolutify srcset
      var srcsetVal = cl.getAttribute('srcset');
      if (srcsetVal) {
        cl.setAttribute('srcset', absolutifySrcset(srcsetVal));
      }

      // ASST-04: detect non-shareable asset refs (blob:/oversized-data:) on the
      // already-absolutified clone. If the element degrades, record it for the
      // post-walk placeholder swap and skip the currentSrc enrich (the clone is
      // about to be replaced wholesale). The live element is never touched.
      var degradeReason = assetDegradeReason(cl);
      if (degradeReason) {
        assetUnavailablePairs.push({ orig: orig, clone: cl, reason: degradeReason });
      } else if (tag === 'img') {
        // ASST-03: clone-only data-ps-currentsrc variant pin. Enrich ONLY when
        // the live element's currentSrc is present AND differs from the
        // resolved src (a responsive srcset/<picture> negotiated a non-default
        // variant). currentSrc is set on the CLONE, never the live page
        // (Pitfall 4: preserves the Phase 7 no-mutation invariant). jsdom
        // returns currentSrc === "" so this never fires under unit/oracle tests
        // unless the scenario injects a divergent currentSrc.
        var resolvedCurrent = absolutifyUrl(orig.currentSrc || '');
        var resolvedSrc = cl.getAttribute('src') || '';
        if (currentSrcDiffers(resolvedCurrent, resolvedSrc)
            && !hasDangerousScheme(resolvedCurrent)) {
          cl.setAttribute('data-ps-currentsrc', resolvedCurrent);
        }
      }

      // Capture generated computed styles only in the default compatibility mode.
      if (styleMode !== 'cssom') captureComputedStyles(orig, cl);

      // SEC-01 re-scrub on FINAL wire values: absolutifyUrl normalizes
      // whitespace-obfuscated schemes (the URL parser strips tab/LF/CR), and
      // captureComputedStyles rewrites the style attribute -- so the scheme
      // check and CSS scrub must run again after both. Idempotent: counters
      // only move when an attribute value actually changes.
      sanitizeForWire('element', { orig: orig, clone: cl });
    }

    // Read all blocked live rects together after the pair walk and before
    // clone writes. This preserves the single-pass layout-read discipline:
    // dimensions come from the original elements, never detached clones.
    var blockedRects = [];
    for (var bp = 0; bp < blockedPairs.length; bp++) {
      blockedRects.push(readBlockRect(blockedPairs[bp].orig));
    }
    // ASST-04: read non-shareable asset rects in the same single-pass region
    // (dimensions from the ORIG live element, never the detached clone).
    var assetUnavailableRects = [];
    for (var ap = 0; ap < assetUnavailablePairs.length; ap++) {
      assetUnavailableRects.push(readBlockRect(assetUnavailablePairs[ap].orig));
    }

    // Remove marked elements
    for (var r = 0; r < toRemove.length; r++) {
      if (toRemove[r].parentNode) {
        toRemove[r].parentNode.removeChild(toRemove[r]);
      }
    }

    for (var br = 0; br < blockedPairs.length; br++) {
      replaceWithBlockPlaceholder(blockedPairs[br].orig, blockedPairs[br].clone, blockedRects[br], cloneToNid);
    }
    // ASST-04: swap each non-shareable asset clone for its dimensioned
    // placeholder, transferring the nid (clone-only; live page untouched).
    for (var aur = 0; aur < assetUnavailablePairs.length; aur++) {
      replaceWithAssetUnavailablePlaceholder(
        assetUnavailablePairs[aur].orig,
        assetUnavailablePairs[aur].clone,
        assetUnavailableRects[aur],
        assetUnavailablePairs[aur].reason,
        cloneToNid
      );
    }

    // Parser-safe serialization (quick task 261202-jwf): after the last
    // sanitizeForWire and the placeholder swaps, before html and nodeIds.
    neutralizeParserHostileNesting(clone, cloneToNid, { rootContext: 'container' });

    // Collect stylesheet URLs from document.head
    var stylesheets = collectStylesheetsFrom(document);

    // Collect inline <style> tags from document.head, value-scrubbed
    // through the chokepoint's 'css' dispatch (SEC-01: dangerous url()
    // schemes, expression(), -moz-binding, non-http(s) @import, </style
    // breakout). Benign CSS passes byte-identical.
    var inlineStyles = collectInlineStylesFrom(document);

    var documentCssom = styleMode === 'cssom'
      ? collectCssomStyleSourcesForScope(document, { kind: 'document' }, { root: document })
      : null;
    var html = clone.innerHTML;
    var truncated = false;
    var missingDescendants = 0;
    var truncatedNodeIds = new Set();

    // Phase 211-02 (STREAM-03 + STREAM-04): single TreeWalker pre-pass on the
    // LIVE document reads getBoundingClientRect().top per tracked element into
    // a Map BEFORE any clone mutation. This collapses N forced layout flushes
    // into 1 (web-perf folklore: read-then-write batching). The Map is the
    // authoritative position source because the clone is not in the document
    // tree and getBoundingClientRect() on it returns zeros.
    var topByNid = new Map();
    try {
      var walker = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_ELEMENT,
        {
          acceptNode: function(el) {
            return getTrackedNodeId(el) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
          }
        }
      );
      var liveEl;
      while ((liveEl = walker.nextNode())) {
        var liveNid = getTrackedNodeId(liveEl);
        if (liveNid) {
          // Single getBoundingClientRect call per annotated element.
          // All reads happen before any clone mutation -> 1 layout flush.
          topByNid.set(liveNid, liveEl.getBoundingClientRect().top);
        }
      }
    } catch (e) { /* TreeWalker unavailable in this realm; truncation falls back to no-op */ }

    // snapshotBudgetBytes is this instance's snapshot budget: by default the
    // imported 80%-of-relay-cap SNAPSHOT_BUDGET_BYTES, or the host's
    // snapshotBudgetBytes option (quick task 261202-jwf). Compare UTF-8 wire
    // bytes, not UTF-16 code units, so non-ASCII snapshots respect the byte cap.
    if (wireByteLength(html) > snapshotBudgetBytes) {
      truncated = true;
      var viewportCutoff = window.innerHeight * TRUNCATION_VIEWPORT_MULTIPLIER;

      // Pass 1: drop complete subtrees whose cached top is below the
      // viewport-multiple cutoff. Iterate the clone's annotated elements;
      // consult the Map for live top. Removing a parent later in the loop
      // also removes its children, so we walk last-to-first to keep indices
      // stable as we mutate.
      var cloneEls1 = cloneElementsWithNodeIds(clone, cloneToNid);
      for (var t = cloneEls1.length - 1; t >= 0; t--) {
        var nidVal1 = cloneToNid.get(cloneEls1[t]);
        var top1 = topByNid.get(nidVal1);
        if (typeof top1 === 'number' && top1 > viewportCutoff) {
          var placeholder1 = replaceWithTruncatedPlaceholder(cloneEls1[t], cloneToNid);
          if (placeholder1) {
            var placeholderNid1 = cloneToNid.get(placeholder1);
            if (placeholderNid1) truncatedNodeIds.add(String(placeholderNid1));
            missingDescendants++;
          }
        }
      }

      // Re-measure; if still over cap, pass 2 walks remaining annotated
      // elements in document order and drops complete subtrees until under
      // cap. Only complete subtrees are removed -- never a mid-element cut.
      html = clone.innerHTML;
      if (wireByteLength(html) > snapshotBudgetBytes) {
        var cloneEls2 = cloneElementsWithNodeIds(clone, cloneToNid);
        for (var u = cloneEls2.length - 1; u >= 0 && wireByteLength(clone.innerHTML) > snapshotBudgetBytes; u--) {
          var placeholder2 = replaceWithTruncatedPlaceholder(cloneEls2[u], cloneToNid);
          if (placeholder2) {
            var placeholderNid2 = cloneToNid.get(placeholder2);
            if (placeholderNid2) truncatedNodeIds.add(String(placeholderNid2));
            missingDescendants++;
          }
        }
        html = clone.innerHTML;
      }
    }

    html = clone.innerHTML;

    // SEC-01: one aggregate strip warn per serialization pass (never silent).
    warnIfSanitizeStrips(sanBefore);

    var nodeIds = buildNodeIdSidecar(clone, cloneToNid, false);
    var shadowRoots = collectShadowRootPayloads(document.body, nodeIds, truncatedNodeIds);
    var frames = collectFramePayloads(document.body, cloneToNid, truncatedNodeIds);
    var budgetInput = {
      html: html,
      nodeIds: nodeIds,
      bodyNid: BODY_NID,
      truncated: truncated,
      missingDescendants: missingDescendants,
      stylesheets: stylesheets,
      inlineStyles: inlineStyles,
      htmlAttrs: serializeShellAttributes(document.documentElement),
      bodyAttrs: serializeShellAttributes(document.body),
      htmlStyle: collectComputedStyleText(document.documentElement, SHELL_PROPS),
      bodyStyle: collectComputedStyleText(document.body, SHELL_PROPS),
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      pageWidth: document.documentElement.scrollWidth,
      pageHeight: document.documentElement.scrollHeight,
      url: location.href,
      title: document.title,
      streamSessionId: streamSessionId || '',
      snapshotId: currentSnapshotId || 0
    };
    if (documentCssom) {
      budgetInput.styleSources = documentCssom.sources;
      budgetInput.styleStrategy = documentCssom.strategy;
    }
    var budgetedSidecars = pruneSnapshotSidecarsForBudget(
      budgetInput,
      shadowRoots,
      frames,
      clone,
      cloneToNid,
      truncatedNodeIds
    );
    html = budgetedSidecars.html;
    nodeIds = budgetedSidecars.nodeIds;
    shadowRoots = budgetedSidecars.shadowRoots;
    frames = budgetedSidecars.frames;
    truncated = budgetedSidecars.truncated;
    missingDescendants = budgetedSidecars.missingDescendants;

    var snapshotPayload = {
      html: html,
      nodeIds: nodeIds,
      bodyNid: BODY_NID,
      shadowRoots: shadowRoots,
      frames: frames,
      truncated: truncated,
      missingDescendants: missingDescendants,
      stylesheets: stylesheets,
      inlineStyles: inlineStyles,
      htmlAttrs: serializeShellAttributes(document.documentElement),
      bodyAttrs: serializeShellAttributes(document.body),
      htmlStyle: collectComputedStyleText(document.documentElement, SHELL_PROPS),
      bodyStyle: collectComputedStyleText(document.body, SHELL_PROPS),
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      pageWidth: document.documentElement.scrollWidth,
      pageHeight: document.documentElement.scrollHeight,
      url: location.href,
      title: document.title,
      streamSessionId: streamSessionId || '',
      snapshotId: currentSnapshotId || 0
    };
    if (documentCssom) {
      snapshotPayload.styleSources = documentCssom.sources;
      snapshotPayload.styleStrategy = documentCssom.strategy;
    }
    // MEDIA-02 / MEDIA-04: append a media[] playback-state baseline keyed by
    // nid -- one entry per tracked <video>/<audio> in document order, read from
    // the LIVE DOM. This mirrors the DIFF_OP.VALUE side-channel precedent
    // (live property state travels keyed by nid, never baked into the clone),
    // so payload.html stays byte-identical (differential-oracle invariant) and
    // the live page is never mutated (Phase 7 capture-no-mutation invariant).
    // The media[] key is added ONLY when at least one <video>/<audio> exists.
    // A media-free page emits NO media key at all, so existing fixtures stay
    // byte-identical to the FSB reference and the differential oracle needs no
    // new ledger entry yet (RESEARCH A4 / Pitfall 7 -- the ledger entry + media
    // fixture land with Plan 13-04, once a fixture instantiates media).
    var trackedMedia = collectTrackedMediaElements();
    if (trackedMedia.length > 0) {
      snapshotPayload.media = trackedMedia.map(buildMediaBaselineEntry);
    }
    var fitted = fitSnapshotPayloadForBudget(snapshotPayload, clone, cloneToNid, truncatedNodeIds);
    // WR-02: media[] is read from the LIVE DOM, so it carries an entry for a
    // <video>/<audio> even when its clone subtree was dropped by ANY truncation
    // pass -- the serializeDOM below-fold/over-cap pre-pass (above), the sidecar
    // prune, the budget loop, or the over-cap hard reset. Reconcile media[]
    // against the FINAL nodeIds here (the single point every pass funnels
    // through) so the emitted baseline can never address a node nodeIds no
    // longer contains. No-op for a media-free page (media stays absent).
    pruneMediaToNodeIds(fitted);
    return fitted;
  }

  // =========================================================================
  // 2. MutationObserver Streaming
  // =========================================================================

  /**
   * Mirror node ids for an added node and its descendants, absolutify URLs,
   * then serialize a SCRUBBED detached clone of it (for add ops).
   *
   * SEC-01: the live node keeps URL absolutification exactly as before
   * (reference parity -- the observed page must keep its event handlers;
   * stripping the live node would change page behavior). PhantomStream
   * identity stays in the internal mirror, not live attributes.
   * The wire HTML is then built from a detached cloneNode(true) routed
   * through sanitizeForWire('subtree') -- the serialized output never comes
   * from the live node directly (threat T-03-06).
   *
   * @param {Element} el - Added element to process
   * @returns {{html: string, nodeIds: string[]}|null} Scrubbed wire HTML and
   *   sidecar ids, or null when the root itself is forbidden.
   */
  function processAddedNode(el) {
    if (el.nodeType !== Node.ELEMENT_NODE) return null;
    if (wireDroppedWithAncestors(el)) {
      reserveNodeId();
      if (isWireDroppedElement(el)) sanitizeCounters.blockedSubtrees++;
      return null;
    }

    // Live-node identity mirror + absolutification (reference parity for URL
    // mutation, but no framework identity attributes on the observed page).
    var rootNid = ensureNodeId(el);
    if (blockMatches(el)) {
      var blockedRootPlaceholder = createBlockPlaceholder(
        document,
        readBlockRect(el)
      );
      sanitizeCounters.blockedSubtrees++;
      return {
        html: blockedRootPlaceholder.outerHTML || '',
        nodeIds: rootNid ? [rootNid] : []
      };
    }
    var computedStyles = styleMode === 'cssom' ? new WeakMap() : collectSubtreeComputedStyles(el);
    var rootTag = el.tagName ? String(el.tagName).toLowerCase() : '';
    var baseDoc = el.ownerDocument || document;
    for (var a = 0; a < URL_ATTRS.length; a++) {
      if (rootTag === 'iframe' && URL_ATTRS[a] === 'src') continue;
      var val = el.getAttribute(URL_ATTRS[a]);
      if (val) el.setAttribute(URL_ATTRS[a], absolutifyUrl(val, baseDoc));
    }
    var srcset = el.getAttribute('srcset');
    if (srcset) el.setAttribute('srcset', absolutifySrcset(srcset, baseDoc));

    // Process descendant elements
    var descendants = el.querySelectorAll('*');
    for (var d = 0; d < descendants.length; d++) {
      var desc = descendants[d];
      if (wireDroppedWithAncestors(desc)) {
        reserveNodeId();
        continue;
      }
      if (blockedWithAncestors(desc.parentElement)) continue;
      ensureNodeId(desc);
      if (blockMatches(desc)) continue;
      var descTag = desc.tagName ? String(desc.tagName).toLowerCase() : '';
      var descDoc = desc.ownerDocument || baseDoc;
      for (var b = 0; b < URL_ATTRS.length; b++) {
        if (descTag === 'iframe' && URL_ATTRS[b] === 'src') continue;
        var dv = desc.getAttribute(URL_ATTRS[b]);
        if (dv) desc.setAttribute(URL_ATTRS[b], absolutifyUrl(dv, descDoc));
      }
      var ds = desc.getAttribute('srcset');
      if (ds) desc.setAttribute('srcset', absolutifySrcset(ds, descDoc));
    }

    // SEC-01: scrub a detached wire clone through the chokepoint and
    // serialize THAT -- never the live node's own markup.
    var wireClone = el.cloneNode(true);
    var cloneToNid = new Map();
    if (rootNid) cloneToNid.set(wireClone, rootNid);
    var rootStyleText = computedStyles.get(el);
    if (rootStyleText) appendStyleDeclaration(wireClone, rootStyleText);
    var liveDescendants = el.querySelectorAll('*');
    var cloneDescendants = wireClone.querySelectorAll('*');
    for (var c = 0; c < liveDescendants.length; c++) {
      var liveNid = getTrackedNodeId(liveDescendants[c]);
      if (liveNid && cloneDescendants[c]) cloneToNid.set(cloneDescendants[c], liveNid);
      var descStyleText = computedStyles.get(liveDescendants[c]);
      if (descStyleText && cloneDescendants[c]) {
        appendStyleDeclaration(cloneDescendants[c], descStyleText);
      }
    }

    // ASST-03/04 on the added-node path. CRITICAL (Pitfall 4): the live node
    // was mutated above for URL absolutify (reference parity), but the
    // currentSrc enrich and the asset-unavailable degrade land on the
    // wireClone ONLY -- never the live node, so the framework attributes never
    // leak to the observed page. Descendants first (parent-replacement is safe
    // on the detached clone), then the root.
    for (var ce = 0; ce < liveDescendants.length; ce++) {
      var liveDesc2 = liveDescendants[ce];
      var cloneDesc2 = cloneDescendants[ce];
      if (!cloneDesc2) continue;
      var descReason = assetDegradeReason(cloneDesc2);
      if (descReason) {
        replaceWithAssetUnavailablePlaceholder(
          liveDesc2, cloneDesc2, readBlockRect(liveDesc2), descReason, cloneToNid
        );
      } else if (cloneDesc2.tagName && String(cloneDesc2.tagName).toLowerCase() === 'img') {
        var descCurrent = absolutifyUrl(liveDesc2.currentSrc || '', liveDesc2.ownerDocument || baseDoc);
        var descSrc = cloneDesc2.getAttribute('src') || '';
        if (currentSrcDiffers(descCurrent, descSrc) && !hasDangerousScheme(descCurrent)) {
          cloneDesc2.setAttribute('data-ps-currentsrc', descCurrent);
        }
      }
    }
    // Root: the detached wireClone has no parent, so a degrade swaps the
    // reference held by `wireClone` (preserving rootNid in cloneToNid) rather
    // than calling replaceWithAssetUnavailablePlaceholder.
    var rootReason = assetDegradeReason(wireClone);
    if (rootReason) {
      var rootPlaceholder = createAssetUnavailablePlaceholder(
        wireClone.ownerDocument || document, readBlockRect(el), rootReason
      );
      cloneToNid.delete(wireClone);
      if (rootNid) cloneToNid.set(rootPlaceholder, rootNid);
      sanitizeCounters.blockedSubtrees++;
      wireClone = rootPlaceholder;
    } else if (rootTag === 'img') {
      var rootCurrent = absolutifyUrl(el.currentSrc || '', baseDoc);
      var rootSrc = wireClone.getAttribute('src') || '';
      if (currentSrcDiffers(rootCurrent, rootSrc) && !hasDangerousScheme(rootCurrent)) {
        wireClone.setAttribute('data-ps-currentsrc', rootCurrent);
      }
    }

    prepareIframeWireShellsForClone(el, wireClone);
    var subtreeResult = sanitizeForWire('subtree', {
      root: wireClone,
      liveRoot: el,
      cloneToNid: cloneToNid
    });
    if (subtreeResult && subtreeResult.drop) return null;
    // Also serves subtree-fetch responses (serializeRequestedSubtree).
    wireClone = neutralizeParserHostileNesting(wireClone, cloneToNid, { rootContext: 'fragment' });
    var nodeIds = buildNodeIdSidecar(wireClone, cloneToNid, true);
    var shadowRoots = collectShadowRootPayloads(el, nodeIds);
    var frames = collectFramePayloads(el, cloneToNid);
    var addedResult = {
      html: wireClone.outerHTML || '',
      nodeIds: nodeIds,
      shadowRoots: shadowRoots,
      frames: frames
    };
    if (styleMode === 'cssom') {
      addedResult.styleSources = [];
      addedResult.styleStrategy = buildStyleStrategy('cssom', []);
    }
    return addedResult;
  }

  function contentFreeSubtreeStatus(status) {
    return {
      status: status,
      nodeIds: [],
      shadowRoots: [],
      frames: []
    };
  }

  function serializeRequestedSubtree(nid) {
    var key = String(nid || '');
    if (!key) return contentFreeSubtreeStatus('untracked');
    var el = nidToElement.get(key);
    if (!el || el.nodeType !== Node.ELEMENT_NODE) {
      return contentFreeSubtreeStatus('untracked');
    }
    if (el.isConnected === false) {
      return contentFreeSubtreeStatus('gone');
    }
    if (getTrackedNodeId(el) !== key) {
      return contentFreeSubtreeStatus('untracked');
    }
    if (skipElementWithAncestors(el)) {
      return contentFreeSubtreeStatus('skipped');
    }
    if (blockedWithAncestors(el)) {
      return contentFreeSubtreeStatus('blocked');
    }
    if (wireDroppedWithAncestors(el)) {
      return contentFreeSubtreeStatus('blocked');
    }

    var sanBefore = sanitizeCountersSnapshot();
    var payload = processAddedNode(el);
    warnIfSanitizeStrips(sanBefore);
    if (!payload) {
      return contentFreeSubtreeStatus('blocked');
    }
    return {
      status: 'ok',
      html: payload.html || '',
      nodeIds: payload.nodeIds || [],
      shadowRoots: payload.shadowRoots || [],
      frames: payload.frames || []
    };
  }

  function isCurrentControlPayload(payload) {
    if (!payload) return false;
    if (!streamSessionId || !currentSnapshotId) return false;
    if (String(payload.streamSessionId || '') !== String(streamSessionId)) return false;
    if (String(payload.snapshotId || '') !== String(currentSnapshotId)) return false;
    return true;
  }

  function sendSubtreeResponse(request, result) {
    var response = Object.assign({
      requestId: request && request.requestId != null ? String(request.requestId) : '',
      nid: request && request.nid != null ? String(request.nid) : '',
      status: result.status || 'untracked',
      streamSessionId: streamSessionId || '',
      snapshotId: currentSnapshotId || 0
    }, result);
    if (response.status === 'ok' && wireByteLength(response) > messageLimitBytes) {
      response = Object.assign({
        requestId: request && request.requestId != null ? String(request.requestId) : '',
        nid: request && request.nid != null ? String(request.nid) : '',
        streamSessionId: streamSessionId || '',
        snapshotId: currentSnapshotId || 0
      }, contentFreeSubtreeStatus('too-large'));
    }
    safeSend(STREAM.SUBTREE_RESPONSE, response);
  }

  function handleControl(type, payload) {
    if (type !== CONTROL.SUBTREE_REQUEST) return;
    var request = payload || {};
    if (!isCurrentControlPayload(request)) {
      sendSubtreeResponse(request, contentFreeSubtreeStatus('stale'));
      return;
    }
    sendSubtreeResponse(request, serializeRequestedSubtree(request.nid));
  }

  /**
   * Process a batch of accumulated mutations into diff objects.
   * @param {MutationRecord[]} mutations
   * @returns {Array} Array of diff objects
   */
  function processMutationBatch(mutations) {
    var diffs = [];
    var removedRoots = [];
    var shadowHosts = new Map();
    // Dedup registry for childList-derived text ops (fidelity fix, ledger
    // D6): multiple childList records in one batch targeting the same
    // element (e.g. two textContent= writes between flushes) collapse to a
    // single op. The op text is read LIVE from the target at process time,
    // so every record for the same element yields the same final value --
    // dedup loses nothing.
    var textOpNids = {};

    for (var i = 0; i < mutations.length; i++) {
      var m = mutations[i];
      var frameRecord = getMutationFrameRecord(m.target);
      if (!frameRecord && isInactiveFrameDocumentMutation(m.target)) continue;

      // Skip mutations on host-flagged elements (skipElement seam).
      // Ancestor-inclusive, matching the reference's isFsbOverlay closest()
      // semantics: mutations anywhere inside a skipped subtree are dropped.
      if (m.target && m.target.nodeType === Node.ELEMENT_NODE &&
          (skipElementWithAncestors(m.target) || blockedWithAncestors(m.target) || wireDroppedWithAncestors(m.target))) {
        continue;
      }
      if (m.target && m.target.nodeType === Node.TEXT_NODE &&
          m.target.parentElement &&
          (skipElementWithAncestors(m.target.parentElement)
            || blockedWithAncestors(m.target.parentElement)
            || wireDroppedWithAncestors(m.target.parentElement))) {
        continue;
      }

      var shadowHost = getMutationShadowHost(m.target);
      if (shadowHost) {
        if (skipElementWithAncestors(shadowHost) || blockedWithAncestors(shadowHost) || wireDroppedWithAncestors(shadowHost)) {
          continue;
        }
        var shadowHostNid = getTrackedNodeId(shadowHost) || ensureNodeId(shadowHost);
        if (shadowHostNid) {
          shadowHosts.set(String(shadowHostNid), {
            host: shadowHost,
            frameRecord: frameRecord
          });
        }
        continue;
      }

      if (m.type === 'childList') {
        if (styleMode === 'cssom' && m.target && m.target.nodeType === Node.ELEMENT_NODE) {
          var childListTag = m.target.tagName ? String(m.target.tagName).toLowerCase() : '';
          if (childListTag === 'style') markStyleOwnerDirty(m.target, 'style-text-mutated');
        }
        // Bare text-node add/remove detection (fidelity fix, differential
        // ledger D6): el.textContent = '...' REPLACES the text child, which
        // the observer reports as a childList record with a TEXT-node
        // removal+addition. The reference's element-only loops drop it --
        // silent mirror drift with no stale-miss and no self-heal (Phase 2
        // real-browser checkpoint finding). When any added/removed node is
        // a TEXT or CDATA node, a text op for the mutation TARGET (the
        // parent element) is emitted below, mirroring the characterData
        // branch's shape -- unless the mixed-content guard at the emission
        // site suppresses it. Comment nodes stay excluded: they never
        // render.
        var sawBareTextNode = false;

        // Added nodes
        for (var a = 0; a < m.addedNodes.length; a++) {
          var added = m.addedNodes[a];
          if (added.nodeType === Node.ELEMENT_NODE) {
            if (skipElementWithAncestors(added)) continue;
            if (wireDroppedWithAncestors(added.parentElement)) continue;
            if (blockedWithAncestors(added.parentElement)) continue;

            var parentNid = mutationTargetNid(m.target);
            if (!parentNid) continue; // Parent not tracked

            var addedPayload = processAddedNode(added);
            // SEC-01: a forbidden root (script/noscript/object/embed)
            // scrubs to nothing -- emit no add op rather than an empty op.
            if (!addedPayload || !addedPayload.html) continue;
            observeOpenShadowRoots(added);
            observeSameOriginFrameDocuments(added);
            var nextSib = added.nextElementSibling;
            var beforeNid = getTrackedNodeId(nextSib);

            var addDiff = scopeFrameDiff({
              op: 'add',
              parentNid: parentNid,
              html: addedPayload.html,
              beforeNid: beforeNid,
              nodeIds: addedPayload.nodeIds,
              shadowRoots: addedPayload.shadowRoots || [],
              frames: addedPayload.frames || []
            }, frameRecord);
            diffs.push(boundMutationDiffForBudget(addDiff));
            // STREAM.MEDIA: a mutation-added <video>/<audio> (or a subtree
            // containing one) must receive listeners -- media events do not
            // bubble, so they are not caught by any delegated handler.
            attachMediaListenersUnder(added);
          } else if (added.nodeType === Node.TEXT_NODE || added.nodeType === Node.CDATA_SECTION_NODE) {
            sawBareTextNode = true;
          }
        }

        // Removed nodes
        for (var r = 0; r < m.removedNodes.length; r++) {
          var removed = m.removedNodes[r];
          if (removed.nodeType === Node.ELEMENT_NODE) {
            // STREAM.MEDIA: release listeners for a removed <video>/<audio>
            // subtree before any wire-drop short-circuit, so a tracked media
            // element can never emit after it leaves the live DOM.
            detachMediaListenersUnder(removed);
            if (wireDroppedWithAncestors(removed)) continue;
            var nid = getTrackedNodeId(removed);
            if (!nid) continue; // Not tracked
            diffs.push(scopeFrameDiff({ op: 'rm', nid: nid }, frameRecord));
            removedRoots.push(removed);
          } else if (removed.nodeType === Node.TEXT_NODE || removed.nodeType === Node.CDATA_SECTION_NODE) {
            sawBareTextNode = true;
          }
        }

        // Emit AFTER both loops so a textContent= that also removed element
        // children orders its rm ops before the text op -- the renderer then
        // removes the elements and sets the final flat text, matching the
        // live DOM end state.
        //
        // MIXED-CONTENT GUARD (review CR-01): the renderer applies this op
        // as textContent = text, which REPLACES every child of the mirrored
        // target. Emitting it while the live target still has element
        // children (a text-node append into a mixed container, innerHTML
        // with mixed content) would destroy mirrored element subtrees that
        // still exist in the live DOM -- structural corruption with no
        // stale-miss signal. Gating on firstElementChild keeps the
        // textContent= shape working (its element children were just
        // removed, so the live read is null) and reverts mixed-content text
        // changes to the reference's drop behavior: text drift, structure
        // intact. Residual gap documented in the E2 README entry and the D6
        // ledger rationale.
        if (sawBareTextNode && !m.target.firstElementChild) {
          var textTargetNid = getTrackedNodeId(m.target);
          if (textTargetNid && !textOpNids[textTargetNid]) {
            textOpNids[textTargetNid] = true;
            // SEC-03 masking seam (plan 03-03): maskTextSelector /
            // maskTextFn applied inside the chokepoint; owner is the
            // mutation target itself for E2.
            var e2TextResult = sanitizeForWire('text', {
              text: m.target.textContent,
              owner: m.target
            });
            // Same wire shape as the characterData branch: the renderer's
            // DIFF_OP.TEXT applier sets textContent on the nid target.
            diffs.push(scopeFrameDiff({
              op: 'text',
              nid: textTargetNid,
              text: e2TextResult.text
            }, frameRecord));
          }
        }
      } else if (m.type === 'attributes') {
        var attrName = String(m.attributeName || '');
        var attrNameLower = attrName.toLowerCase();
        var attrTargetTag = m.target && m.target.tagName ? String(m.target.tagName).toLowerCase() : '';
        if (styleMode === 'cssom'
            && attrTargetTag === 'link'
            && (attrNameLower === 'href' || attrNameLower === 'media' || attrNameLower === 'disabled')) {
          markStyleOwnerDirty(m.target, 'link-attr-mutated');
        }
        var targetNid = mutationTargetNid(m.target);
        if (!targetNid) continue;
        // The snapshot's computed shell bodyStyle owns the mirror body's style
        // attribute (serializeShellAttributes already excludes style), so a
        // raw style op on the body would overwrite it with the page's inline
        // declarations only. Body style changes are never streamed.
        if (targetNid === BODY_NID && attrNameLower === 'style') continue;

        if (attrTargetTag === 'iframe' && attrNameLower === 'src') {
          registerFrameLoadListener(m.target, targetNid);
          continue;
        }

        var attrVal = m.target.getAttribute(m.attributeName);
        // Absolutify URL attributes in mutations
        if (URL_ATTRS.indexOf(m.attributeName) !== -1 && attrVal) {
          attrVal = absolutifyUrl(attrVal, m.target.ownerDocument);
        }
        if (m.attributeName === 'srcset' && attrVal) {
          attrVal = absolutifySrcset(attrVal, m.target.ownerDocument);
        }

        // ASST-04: a mutation that sets src/poster/srcset to a non-shareable
        // ref (blob:/oversized-data:) must NOT ship the dead reference. Drop
        // the offending URL from the wire (empty value) and emit a sibling
        // data-ps-asset-unavailable op so the viewer shows the dimensioned
        // placeholder instead of fetching a dead ref. The live element is
        // unchanged (we only shape the wire diff).
        var attrIsAssetUrl = (attrNameLower === 'src' || attrNameLower === 'poster' || attrNameLower === 'srcset');
        if (attrIsAssetUrl && attrVal) {
          var mutClass = (attrNameLower === 'srcset')
            ? assetDegradeReasonForSrcset(attrVal)
            : (function () { var c = classifyAssetRef(attrVal, ASSET_DATA_URI_MAX_BYTES); return c.ok ? '' : c.reason; })();
          if (mutClass) {
            diffs.push(scopeFrameDiff({
              op: 'attr',
              nid: targetNid,
              attr: 'data-ps-asset-unavailable',
              val: mutClass
            }, frameRecord));
            attrVal = '';
          }
        }

        // SEC-01: route through the chokepoint AFTER absolutification so
        // the scheme check runs on final wire values (Pitfall 5: this
        // branch was the snapshot sanitizer's bypass).
        var attrResult = sanitizeForWire('attr', {
          name: m.attributeName,
          value: attrVal,
          target: m.target
        });
        if (attrResult.drop) continue;

        diffs.push(scopeFrameDiff({
          op: 'attr',
          nid: targetNid,
          attr: m.attributeName,
          val: attrResult.value
        }, frameRecord));
      } else if (m.type === 'characterData') {
        var parentEl = m.target.parentElement;
        if (styleMode === 'cssom'
            && parentEl
            && parentEl.tagName
            && String(parentEl.tagName).toLowerCase() === 'style') {
          markStyleOwnerDirty(parentEl, 'style-text-mutated');
        }
        var textNid = getTrackedNodeId(parentEl);
        if (!textNid) continue;

        // SEC-03 masking seam (plan 03-03): maskTextSelector / maskTextFn
        // applied inside the chokepoint; owner is the LIVE parent element.
        var textResult = sanitizeForWire('text', {
          text: m.target.textContent,
          owner: parentEl
        });

        diffs.push(scopeFrameDiff({
          op: 'text',
          nid: textNid,
          text: textResult.text
        }, frameRecord));
      }
    }

    shadowHosts.forEach(function(entry, hostNid) {
      var host = entry && entry.host ? entry.host : entry;
      var payload = serializeOpenShadowRoot(host, hostNid);
      if (!payload) return;
      diffs.push(scopeFrameDiff(
        Object.assign({ op: DIFF_OP.SHADOW_ROOT }, payload),
        entry && entry.frameRecord ? entry.frameRecord : null
      ));
    });

    for (var rr = 0; rr < removedRoots.length; rr++) {
      if (!removedRoots[rr].isConnected) {
        forgetSubtreeIdentity(removedRoots[rr]);
      }
    }

    return diffs;
  }

  function mutationPayloadForBudget(diffs, options) {
    var opts = options || {};
    var payload = {
      mutations: diffs || [],
      streamSessionId: streamSessionId || '',
      snapshotId: currentSnapshotId || 0
    };
    if (opts.includeStaleFlushCount !== false) {
      payload.staleFlushCount = staleFlushCount;
    }
    return payload;
  }

  function firstPayloadNodeId(nodeIds) {
    if (!Array.isArray(nodeIds)) return '';
    for (var i = 0; i < nodeIds.length; i++) {
      if (nodeIds[i] !== undefined && nodeIds[i] !== null && String(nodeIds[i]) !== '') {
        return String(nodeIds[i]);
      }
    }
    return '';
  }

  function boundedAddPlaceholder(diff) {
    var rootNid = Array.isArray(diff.nodeIds) && diff.nodeIds.length ? diff.nodeIds[0] : '';
    if (!rootNid) return null;
    var bounded = Object.assign({
      op: DIFF_OP.ADD,
      parentNid: diff.parentNid || '',
      beforeNid: diff.beforeNid || ''
    }, truncatedPayloadForNid(document, rootNid));
    if (diff.frameNid) bounded.frameNid = diff.frameNid;
    return bounded;
  }

  function boundedFramePlaceholder(diff) {
    var frame = diff && diff.frame ? diff.frame : {};
    var frameNid = String((diff && diff.frameNid) || frame.frameNid || '');
    if (!frameNid) return null;
    var rootNid = firstPayloadNodeId(frame.nodeIds) || String(frame.bodyNid || frame.htmlNid || '');
    if (!rootNid) return null;
    var placeholder = truncatedPayloadForNid(document, rootNid);
    var boundedFrame = {
      frameNid: frameNid,
      kind: 'same-origin',
      html: placeholder.html || '',
      nodeIds: placeholder.nodeIds || [],
      shadowRoots: [],
      htmlNid: frame.htmlNid ? String(frame.htmlNid) : '',
      bodyNid: frame.bodyNid ? String(frame.bodyNid) : '',
      frames: [],
      stylesheets: [],
      inlineStyles: [],
      htmlAttrs: {},
      bodyAttrs: {},
      htmlStyle: '',
      bodyStyle: '',
      scrollX: frame.scrollX || 0,
      scrollY: frame.scrollY || 0,
      viewportWidth: frame.viewportWidth || 0,
      viewportHeight: frame.viewportHeight || 0,
      pageWidth: frame.pageWidth || 0,
      pageHeight: frame.pageHeight || 0,
      url: '',
      title: '',
      truncated: true,
      missingDescendants: (frame.missingDescendants || 0) + 1
    };
    return { op: DIFF_OP.FRAME, frameNid: frameNid, frame: boundedFrame };
  }

  function boundedShadowRootPlaceholder(diff) {
    var hostNid = String((diff && diff.hostNid) || '');
    var rootNid = firstPayloadNodeId(diff && diff.nodeIds);
    if (!hostNid || !rootNid) return null;
    var placeholder = truncatedPayloadForNid(document, rootNid);
    var bounded = {
      op: DIFF_OP.SHADOW_ROOT,
      hostNid: hostNid,
      mode: diff.mode || 'open',
      html: placeholder.html || '',
      nodeIds: placeholder.nodeIds || [],
      slotAssignment: diff.slotAssignment || 'none',
      truncated: true,
      missingDescendants: (diff.missingDescendants || 0) + 1
    };
    if (diff.frameNid) bounded.frameNid = diff.frameNid;
    return bounded;
  }

  function boundMutationDiffForBudget(diff, options) {
    if (!diff) return null;
    if (wireByteLength(mutationPayloadForBudget([diff], options)) <= messageLimitBytes) return diff;
    var bounded = null;
    if (diff.op === DIFF_OP.ADD) bounded = boundedAddPlaceholder(diff);
    if (diff.op === DIFF_OP.FRAME) bounded = boundedFramePlaceholder(diff);
    if (diff.op === DIFF_OP.SHADOW_ROOT) bounded = boundedShadowRootPlaceholder(diff);
    if (!bounded) return null;
    return wireByteLength(mutationPayloadForBudget([bounded], options)) <= messageLimitBytes
      ? bounded
      : null;
  }

  function sendMutationDiffs(diffs, options) {
    var chunk = [];
    for (var i = 0; i < diffs.length; i++) {
      var originalDiff = diffs[i];
      var diff = boundMutationDiffForBudget(originalDiff, options);
      if (!diff) {
        if (originalDiff) {
          logger.warn('[DOM Stream] mutation diff dropped over budget', {
            op: originalDiff && originalDiff.op ? originalDiff.op : ''
          });
        }
        continue;
      }
      var singlePayload = mutationPayloadForBudget([diff], options);
      if (wireByteLength(singlePayload) > messageLimitBytes) {
        logger.warn('[DOM Stream] mutation diff dropped over budget', {
          op: diff && diff.op ? diff.op : ''
        });
        continue;
      }
      var nextChunk = chunk.concat([diff]);
      if (chunk.length && wireByteLength(mutationPayloadForBudget(nextChunk, options)) > messageLimitBytes) {
        safeSend(STREAM.MUTATIONS, mutationPayloadForBudget(chunk, options));
        chunk = [diff];
      } else {
        chunk = nextChunk;
      }
    }
    if (chunk.length) {
      safeSend(STREAM.MUTATIONS, mutationPayloadForBudget(chunk, options));
    }
  }

  /**
   * Flush pending mutations: process into diffs and send via the transport.
   */
  function flushMutations() {
    batchTimer = null;
    if (pendingMutations.length === 0 && pendingStyleSourceChanges.size === 0) return;

    var batch = pendingMutations;
    pendingMutations = [];

    // SEC-01: the aggregate strip warn fires even when every diff in the
    // batch was dropped by the chokepoint (counted + logged, never silent),
    // so the snapshot/compare wraps the empty-diffs early return.
    var sanBefore = sanitizeCountersSnapshot();
    var diffs = [];
    flushingMutations = true;
    try {
      diffs = processMutationBatch(batch);
      reconcileAllKnownStyleScopes();
      diffs = diffs.concat(drainPendingStyleSourceDiffs());
    } finally {
      flushingMutations = false;
    }
    warnIfSanitizeStrips(sanBefore);
    if (diffs.length === 0) return;

    sendMutationDiffs(diffs);

    // Phase 211-02 STREAM-02: stale counter resets on successful drain.
    // Reset is flush-based (not ack-based) per D-14 / STREAM-FUTURE-01 deferral.
    // The peak count is captured in the payload above BEFORE this reset, so
    // the host sees the watchdog-rescue count at drain time.
    lastDrainTs = Date.now();
    staleFlushCount = 0;
  }

  /**
   * Start the MutationObserver stream on document.body.
   * Batches mutations via requestAnimationFrame for display-matched delivery (D-06).
   */
  function startMutationStream() {
    if (mutationObserver) {
      mutationObserver.disconnect();
    }

    pendingMutations = [];
    observedShadowRoots = new WeakSet();
    clearObservedFrameDocuments();

    mutationObserver = new MutationObserver(function(mutations) {
      // Accumulate mutations
      for (var i = 0; i < mutations.length; i++) {
        pendingMutations.push(mutations[i]);
      }

      // Batch flush synced to browser paint cycle via rAF (FIDELITY-03).
      scheduleMutationFlush();
    });

    mutationObserver.observe(document.body, mutationObserverOptions());
    if (styleMode === 'cssom' && document.head) {
      try {
        mutationObserver.observe(document.head, mutationObserverOptions());
      } catch (err) {
        logger.warn('[DOM Stream] cssom hook unavailable', { reason: 'cssom-hook-unavailable' });
      }
    }
    observeOpenShadowRoots(document.body);
    observeSameOriginFrameDocuments(document.body);
    wrapAttachShadow();
    patchCssStyleSheetMethods();

    // Phase 211-02 STREAM-01: 5s capture-side self-watchdog (trip wire).
    // Detects stuck mutation queues without involving the host. Uses a
    // self-re-arming setTimeout chain (never a fixed-interval timer) so
    // cadence resets on every tick and on every successful drain. Host-side
    // safety nets (e.g. the MV3 service-worker alarm in the reference
    // deployment) cover the case where this context itself is wedged.
    lastDrainTs = Date.now();
    if (watchdogTimer) clearTimeout(watchdogTimer);
    var watchdogTick = function() {
      try {
        if (pendingMutations.length > 0 && (Date.now() - lastDrainTs) > MUTATION_STALE_THRESHOLD_MS) {
          // Increment BEFORE forced flush so the new value is observable
          // post-flush (per D-04). flushMutations resets staleFlushCount
          // back to 0, so this counter only grows when the watchdog is
          // actively rescuing a stuck queue.
          staleFlushCount++;
          if (batchTimer) {
            cancelAnimationFrame(batchTimer);
            batchTimer = null;
          }
          flushMutations();
        }
      } catch (e) { /* watchdog must not crash the capture context */ }
      watchdogTimer = setTimeout(watchdogTick, WATCHDOG_TICK_MS);
    };
    watchdogTimer = setTimeout(watchdogTick, WATCHDOG_TICK_MS);

    logger.info('[DOM Stream] MutationObserver started');
  }

  /**
   * Stop the MutationObserver stream and flush any pending mutations.
   */
  function stopMutationStream() {
    stopValueCapture();

    if (batchTimer) {
      cancelAnimationFrame(batchTimer);
      batchTimer = null;
    }

    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }

    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
    observedShadowRoots = new WeakSet();
    restoreAttachShadow();
    restoreCssStyleSheetMethods();

    // Flush any remaining mutations.
    // PARITY: the stop-path payload intentionally omits staleFlushCount,
    // matching the reference's asymmetry between the normal flush and the
    // final stop-path flush.
    if (pendingMutations.length > 0) {
      var batch = pendingMutations;
      pendingMutations = [];
      // SEC-01: same aggregate strip-warn discipline as flushMutations.
      var sanBefore = sanitizeCountersSnapshot();
      flushingMutations = true;
      var diffs = [];
      try {
        diffs = processMutationBatch(batch);
        reconcileAllKnownStyleScopes();
        diffs = diffs.concat(drainPendingStyleSourceDiffs());
      } finally {
        flushingMutations = false;
      }
      warnIfSanitizeStrips(sanBefore);
      if (diffs.length > 0) {
        sendMutationDiffs(diffs, { includeStaleFlushCount: false });
      }
    }

    clearObservedFrameDocuments();
    logger.info('[DOM Stream] MutationObserver stopped');
  }

  // =========================================================================
  // 3. Scroll Tracker
  // =========================================================================

  /**
   * Start tracking scroll position changes.
   * Throttled to max 1 event per SCROLL_THROTTLE_MS using timestamp check.
   */
  function startScrollTracker() {
    if (scrollHandler) {
      window.removeEventListener('scroll', scrollHandler);
    }

    lastScrollSend = 0;

    scrollHandler = function() {
      var now = Date.now();
      if (now - lastScrollSend < SCROLL_THROTTLE_MS) return;
      lastScrollSend = now;

      safeSend(STREAM.SCROLL, {
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        streamSessionId: streamSessionId || '',
        snapshotId: currentSnapshotId || 0
      });
    };

    window.addEventListener('scroll', scrollHandler, { passive: true });
    logger.info('[DOM Stream] Scroll tracker started');
  }

  /**
   * Stop tracking scroll position changes.
   */
  function stopScrollTracker() {
    if (scrollHandler) {
      window.removeEventListener('scroll', scrollHandler);
      scrollHandler = null;
    }
    logger.info('[DOM Stream] Scroll tracker stopped');
  }

  // =========================================================================
  // 3.5 Media Tracker (STREAM.MEDIA -- scroll-twin side channel)
  // =========================================================================

  /**
   * Every <video>/<audio> currently in the live document, in document order.
   * Read from the LIVE DOM only (never the clone) so the media[] baseline and
   * tracker walk the same real elements capture sees.
   * @returns {HTMLMediaElement[]}
   */
  function collectTrackedMediaElements() {
    var out = [];
    if (!document || typeof document.querySelectorAll !== 'function') return out;
    var nodes = document.querySelectorAll('video, audio');
    for (var i = 0; i < nodes.length; i++) {
      // WR-01: a <video>/<audio> the host excludes (skipElement / a blocked or
      // wire-dropped ancestor -- e.g. the host's own viewer UI in a same-page
      // loopback mirror) must NOT be media-tracked. The value tracker already
      // gates on these predicates (buildValueDiff); the media baseline now
      // matches so a deliberately-excluded element emits no media[] entry.
      if (skipElementWithAncestors(nodes[i])
        || blockedWithAncestors(nodes[i])
        || wireDroppedWithAncestors(nodes[i])
        || maskMediaWithAncestors(nodes[i])) {
        continue;
      }
      out.push(nodes[i]);
    }
    return out;
  }

  /**
   * Build one MediaBaselineEntry (MEDIA-02/MEDIA-04) from a LIVE media element.
   * Reads playback-state properties only; assigns/reuses the element nid via
   * ensureNodeId so the renderer can address it. NEVER writes an attribute on
   * the element (Phase 7 no-mutation invariant) and NEVER touches the clone.
   *
   * duration|live are mutually exclusive: a finite duration is sent as-is; a
   * non-finite duration (live stream / unloaded element) sets live:true and
   * omits duration, closing the JSON Infinity->null trap (13-RESEARCH Pitfall
   * 2) so the reconciler branches on live before any duration arithmetic.
   * @param {HTMLMediaElement} el
   * @returns {import('../protocol/messages.js').MediaBaselineEntry}
   */
  function buildMediaBaselineEntry(el) {
    var entry = {
      nid: ensureNodeId(el),
      currentTime: el.currentTime,
      paused: !!el.paused,
      muted: !!el.muted,
      volume: el.volume,
      playbackRate: el.playbackRate,
      loop: !!el.loop,
      ended: !!el.ended
    };
    if (isFinite(el.duration)) entry.duration = el.duration;
    else entry.live = true;
    return entry;
  }

  /**
   * Build a MediaSyncPayload from a LIVE media element and emit it on the wire
   * (MWIRE-01). The payload is the baseline entry enriched with the triggering
   * event name, a capture-side sentAt latency stamp, and the stream identity
   * stamps so the renderer's isCurrentStream guard rejects stale cross-
   * generation frames. nid reuses the tracked id (or assigns one). No media
   * BYTES are ever sent -- only nid-addressed playback state (T-13-05).
   * @param {HTMLMediaElement} el
   * @param {string} eventName
   */
  function sendMediaState(el, eventName) {
    var payload = {
      nid: getTrackedNodeId(el) || ensureNodeId(el),
      event: eventName,
      currentTime: el.currentTime,
      paused: !!el.paused,
      muted: !!el.muted,
      volume: el.volume,
      playbackRate: el.playbackRate,
      loop: !!el.loop,
      ended: !!el.ended,
      sentAt: Date.now(),
      streamSessionId: streamSessionId || '',
      snapshotId: currentSnapshotId || 0
    };
    if (isFinite(el.duration)) payload.duration = el.duration;
    else payload.live = true;
    safeSend(STREAM.MEDIA, payload);
  }

  /**
   * Attach per-element media listeners to one <video>/<audio>. Discrete
   * transition events flush a STREAM.MEDIA immediately; timeupdate is the
   * throttled drift heartbeat -- it returns early while paused (heartbeat is
   * playing-only) then applies a per-element MEDIA_SYNC_THROTTLE_MS gate
   * (mirrors the scroll tracker's now-lastSend timestamp check), bounding the
   * 1 MiB-capped relay against timeupdate flooding (T-13-06). Idempotent:
   * re-attaching a tracked element is a no-op (added-node + startMediaTracker
   * can both reach the same element).
   * @param {Element} el
   */
  function attachMediaListeners(el) {
    if (!mediaTrackingActive || !el || el.nodeType !== Node.ELEMENT_NODE) return;
    if (typeof el.addEventListener !== 'function') return;
    var tag = el.tagName ? String(el.tagName).toLowerCase() : '';
    if (tag !== 'video' && tag !== 'audio') return;
    // WR-01 / MSEC-03: never track a host-excluded OR masked media element. This
    // is the chokepoint every attach path funnels through (startMediaTracker, the
    // added-node path, attachMediaListenersUnder), so gating here guarantees a
    // skipped/blocked/wire-dropped/masked <video>/<audio> emits no STREAM.MEDIA
    // frames -- matching the value tracker's exclusion (buildValueDiff) so the
    // wire never leaks the play/pause/seek timeline of deliberately-excluded
    // host-UI media or maskMediaSelector-redacted private media.
    if (skipElementWithAncestors(el) || blockedWithAncestors(el)
      || wireDroppedWithAncestors(el) || maskMediaWithAncestors(el)) return;
    if (mediaTracked.has(el)) return;

    var record = { lastMediaSend: 0, handlers: {} };

    // Discrete transition events: emit immediately (coalesced by the browser's
    // own one-event-per-transition delivery).
    var discrete = ['play', 'pause', 'seeked', 'ratechange', 'ended', 'volumechange', 'loadedmetadata'];
    for (var i = 0; i < discrete.length; i++) {
      (function (name) {
        var handler = function () {
          if (!mediaTrackingActive) return;
          sendMediaState(el, name);
        };
        record.handlers[name] = handler;
        el.addEventListener(name, handler);
      })(discrete[i]);
    }

    // timeupdate: throttled drift heartbeat, only while playing.
    var timeupdateHandler = function () {
      if (!mediaTrackingActive) return;
      if (el.paused) return; // heartbeat is playing-only
      var now = Date.now();
      if (now - record.lastMediaSend < MEDIA_SYNC_THROTTLE_MS) return;
      record.lastMediaSend = now;
      sendMediaState(el, 'timeupdate');
    };
    record.handlers.timeupdate = timeupdateHandler;
    el.addEventListener('timeupdate', timeupdateHandler);

    mediaTracked.set(el, record);
    mediaTrackedRecords.push(el);
  }

  /**
   * Detach the media listeners from one element and forget it. Safe on an
   * untracked element (no-op). Called on element removal and on teardown.
   * @param {Element} el
   */
  function detachMediaListeners(el) {
    var record = mediaTracked.get(el);
    if (!record) return;
    if (typeof el.removeEventListener === 'function') {
      for (var name in record.handlers) {
        if (Object.prototype.hasOwnProperty.call(record.handlers, name)) {
          el.removeEventListener(name, record.handlers[name]);
        }
      }
    }
    mediaTracked.delete(el);
    var idx = mediaTrackedRecords.indexOf(el);
    if (idx !== -1) mediaTrackedRecords.splice(idx, 1);
  }

  /**
   * Attach media listeners to a root (if it is a media element) and to every
   * <video>/<audio> descendant. Used by the added-node mutation path so a
   * mutation-inserted media element (or a subtree containing one) is tracked.
   * @param {Element} root
   */
  function attachMediaListenersUnder(root) {
    if (!mediaTrackingActive || !root || root.nodeType !== Node.ELEMENT_NODE) return;
    var tag = root.tagName ? String(root.tagName).toLowerCase() : '';
    if (tag === 'video' || tag === 'audio') attachMediaListeners(root);
    if (typeof root.querySelectorAll !== 'function') return;
    var nested = root.querySelectorAll('video, audio');
    for (var i = 0; i < nested.length; i++) attachMediaListeners(nested[i]);
  }

  /**
   * Detach media listeners from a removed root and any tracked <video>/<audio>
   * descendant. Used by the removed-node mutation path so a detached subtree's
   * media listeners are released (no leak, no post-removal emissions).
   * @param {Element} root
   */
  function detachMediaListenersUnder(root) {
    if (!root || root.nodeType !== Node.ELEMENT_NODE) return;
    detachMediaListeners(root);
    if (typeof root.querySelectorAll !== 'function') return;
    var nested = root.querySelectorAll('video, audio');
    for (var i = 0; i < nested.length; i++) detachMediaListeners(nested[i]);
  }

  /**
   * Start the media tracker: walk every current <video>/<audio> and attach
   * per-element listeners (scroll-twin lifecycle; armed in start()/resume()).
   * Idempotent -- re-arming first tears down any prior listeners so a restart
   * cannot double-bind.
   */
  function startMediaTracker() {
    stopMediaTracker();
    mediaTrackingActive = true;
    var els = collectTrackedMediaElements();
    for (var i = 0; i < els.length; i++) attachMediaListeners(els[i]);
    logger.info('[DOM Stream] Media tracker started');
  }

  /**
   * Stop the media tracker: detach every per-element listener and clear the
   * bookkeeping (torn down in start() re-arm, stop(), and pause()).
   */
  function stopMediaTracker() {
    mediaTrackingActive = false;
    var els = mediaTrackedRecords.slice();
    for (var i = 0; i < els.length; i++) detachMediaListeners(els[i]);
    mediaTracked = new Map();
    mediaTrackedRecords = [];
    logger.info('[DOM Stream] Media tracker stopped');
  }

  // =========================================================================
  // 4. Overlay Event Broadcaster
  // =========================================================================

  /**
   * Read current host overlay state through the overlayProvider seam and
   * broadcast it. Pass-through contract (Phase 2 VIEW-04 extension, README
   * entry E1): EVERY own enumerable key of the provider's returned state is
   * forwarded on the wire as an overlay kind, so custom DOM-anchored
   * overlays reach the viewer end-to-end. The built-ins `glow` and
   * `progress` still default to null when the provider omits them, and the
   * identity keys (streamSessionId / snapshotId) are reserved: they are
   * assigned LAST, after the provider copy, so a provider can never
   * overwrite stream identity (threat T-02-06).
   *
   * With no provider configured -- or a throwing provider -- the message
   * carries exactly { glow: null, progress: null, streamSessionId,
   * snapshotId }, byte-compatible with the reference's wire shape
   * (differential-oracle protection: no fixture configures a provider).
   * @param {boolean} [force] - Bypass the throttle (lifecycle broadcasts)
   */
  function broadcastOverlayState(force) {
    // Throttle to max 1 broadcast per OVERLAY_THROTTLE_MS (per D-05)
    var now = Date.now();
    if (!force && (now - lastOverlayBroadcast < OVERLAY_THROTTLE_MS)) return;
    lastOverlayBroadcast = now;

    var payload = {};

    // overlayProvider seam: replaces the reference's host-namespace overlay
    // reads. Provider errors are swallowed exactly like the reference's
    // try/catch around its overlay reads; on error the payload resets to
    // the defaults-only shape.
    try {
      if (overlayProvider) {
        var state = overlayProvider();
        if (state) {
          for (var key in state) {
            if (Object.prototype.hasOwnProperty.call(state, key)) {
              payload[key] = state[key];
            }
          }
        }
      }
    } catch (e) { payload = {}; /* swallowed like the reference */ }

    // Built-in kinds default null even when the provider omits them
    // (reference wire shape; the viewer's null-hides contract relies on
    // these keys always being present).
    payload.glow = payload.glow || null;
    payload.progress = payload.progress || null;

    // Identity keys assigned LAST: provider keys can never overwrite the
    // stream identity (T-02-06).
    payload.streamSessionId = streamSessionId || '';
    payload.snapshotId = currentSnapshotId || 0;

    safeSend(STREAM.OVERLAY, payload);
  }

  // =========================================================================
  // 5. Lifecycle API (replaces the reference's control-message listener)
  // =========================================================================

  /**
   * Begin a fresh capture session: mint new identity, serialize a full
   * snapshot, then arm the mutation observer and scroll tracker.
   * Calling start() while streaming restarts cleanly (re-injection guard).
   */
  function start() {
    logger.info('[DOM Stream] Start requested');
    injectDialogInterceptor();
    setupDialogRelay();
    // Re-injection guard: stop existing stream before restarting
    if (streaming) {
      stopMutationStream();
      stopScrollTracker();
      stopMediaTracker();
    }
    beginStreamSession();
    clearNodeMirror();
    nextNodeId = 1;
    var snapshot = serializeDOM();
    safeSend(STREAM.SNAPSHOT, snapshot);
    seedStyleSourceFingerprints(snapshot);
    healPrunedStyleScopes(snapshot);
    startMutationStream();
    startValueCapture();
    startScrollTracker();
    startMediaTracker();
    streaming = true;
    broadcastOverlayState(true);
  }

  /**
   * Stop the capture: halt observers (final mutation flush included), then
   * give the host transport one deterministic flush() drain point.
   */
  function stop() {
    logger.info('[DOM Stream] Stop requested');
    stopMutationStream();
    stopScrollTracker();
    stopMediaTracker();
    streaming = false;
    clearNodeMirror();
    safeFlush();
  }

  /**
   * Pause the capture: halt observers but keep the session alive
   * (streaming stays true — paused state, not stopped).
   */
  function pause() {
    logger.info('[DOM Stream] Pause requested');
    stopMutationStream();
    stopScrollTracker();
    stopMediaTracker();
    // Keep streaming = true (paused state, not stopped)
  }

  /**
   * Resume the capture: re-arm the mutation observer and scroll tracker ONLY.
   *
   * D-06 USER OVERRIDE (divergence-ledger entry D1): unlike the reference,
   * resume does NOT mint a new session, does NOT re-serialize, and does NOT
   * send a snapshot — the same streamSessionId/snapshotId continue. Mutations
   * that occurred while paused are missed by design; hosts that need a fresh
   * view call stop() then start().
   */
  function resume() {
    logger.info('[DOM Stream] Resume requested');
    startMutationStream();
    startValueCapture();
    startScrollTracker();
    startMediaTracker();
    streaming = true;
  }

  function getNodeId(element) {
    if (!streaming) return null;
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return null;
    if (element.isConnected === false && !getMutationFrameRecord(element)) return null;
    // document.body deliberately resolves to null: BODY_NID is a structural anchor for body-level diffs, not an addressable element.
    return getTrackedNodeId(element);
  }

  function getObservedFrameDocuments() {
    if (!streaming) return [];
    var roots = [];
    observedFrameDocuments.forEach(function(record) {
      if (!record || !record.document) return;
      roots.push({
        iframe: record.iframe,
        document: record.document,
        root: record.root || record.document,
        frameNid: record.frameNid
      });
    });
    return roots;
  }

  // Readiness signal. The reference pinged its host once at script-load
  // time; the factory's creation moment is the closest analog for an
  // explicitly imported module (any residual timing difference is
  // divergence-ledger entry D3). The reference's host-polled readiness
  // probe is dropped entirely — hosts call these functions directly
  // (ledger entry D4).
  safeSend(STREAM.READY, {});
  logger.info('[DOM Stream] Module loaded');

  return {
    start: start,
    stop: stop,
    pause: pause,
    resume: resume,
    handleControl: handleControl,
    getNodeId: getNodeId,
    getObservedFrameDocuments: getObservedFrameDocuments,
    // One-shot snapshot serializer over the ambient document. Exposed for the
    // serializeSnapshot() top-level helper (capture-asset-degrade unit tests)
    // and any host that wants a single payload without arming observers.
    serializeSnapshot: serializeDOM
  };
}

// Ambient globals the snapshot serializer dereferences (audited from the
// reference source, mirrors the differential harness AMBIENT_GLOBALS). The
// serializeSnapshot() helper swaps these from the passed document's window for
// the duration of one serialization, then restores them unconditionally.
var SNAPSHOT_AMBIENT_GLOBALS = [
  'window', 'document', 'Node', 'NodeFilter', 'MutationObserver',
  'requestAnimationFrame', 'cancelAnimationFrame', 'CustomEvent',
  'ShadowRoot', 'location', 'getComputedStyle', 'URL'
];

/**
 * Serialize ONE snapshot of the given document and return the snapshot payload
 * (`{ html, nodeIds, ... }`). A convenience top-level entry that swaps the
 * ambient globals from `doc.defaultView` for the lifetime of one serialization
 * (mirroring the differential harness's createExtractedSide), runs a fresh
 * capture's serializer against it, and restores the globals unconditionally.
 *
 * This is the no-observer path used by the capture-asset-degrade unit tests to
 * prove the clone-only currentSrc enrichment and the blob:/oversized-data:
 * placeholder degrade WITHOUT mutating the live document.
 *
 * @param {Document} doc  the document to snapshot (must have a defaultView)
 * @returns {{html: string, nodeIds: string[]}} the snapshot payload
 */
export function serializeSnapshot(doc) {
  var win = doc && doc.defaultView;
  if (!win) throw new Error('serializeSnapshot-requires-document-with-defaultView');

  var saved = SNAPSHOT_AMBIENT_GLOBALS.map(function (name) {
    return {
      name: name,
      had: Object.prototype.hasOwnProperty.call(globalThis, name),
      value: globalThis[name]
    };
  });
  function restore() {
    for (var i = 0; i < saved.length; i++) {
      if (saved[i].had) {
        globalThis[saved[i].name] = saved[i].value;
      } else {
        delete globalThis[saved[i].name];
      }
    }
  }

  for (var g = 0; g < SNAPSHOT_AMBIENT_GLOBALS.length; g++) {
    var n = SNAPSHOT_AMBIENT_GLOBALS[g];
    globalThis[n] = n === 'window' ? win : win[n];
  }

  try {
    var capture = createCapture({
      transport: { send: function () {} },
      logger: { info: function () {}, warn: function () {}, error: function () {} }
    });
    return capture.serializeSnapshot();
  } finally {
    restore();
  }
}
