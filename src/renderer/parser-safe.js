// PhantomStream renderer: parser-safe placeholder restore (quick task
// 261202-jwf).
//
// A DOM built by scripts can hold nesting that HTML text cannot express (a
// button inside a button, a link inside a link, a div inside a paragraph, a
// row without a tbody). Capture renames such elements to
// <ps-node data-ps-tag="original-tag"> placeholders
// (neutralizeParserHostileNesting), so the viewer's parse keeps the tree and
// the positional nodeIds pairing intact. restoreParserSafePlaceholders turns
// them back into their original tags right after EVERY renderer parse, before
// sanitizeFragment and identity pairing, so restored elements always pass
// through the post-parse scrub and the asset gate.
//
// Only an allowlist is restored. script, iframe, object, embed, style, link,
// meta, base, html, head, body and frameset (and any other tag) stay inert
// generic <ps-node> elements. This module never assigns innerHTML and touches
// no DOM at import time.

import { PARSER_SAFE_TAG, PARSER_SAFE_TAG_ATTR } from '../protocol/messages.js';

// The tags capture's rename rules can produce that are safe to recreate.
var RESTORABLE = {
  button: true, a: true, form: true, nobr: true, p: true,
  h1: true, h2: true, h3: true, h4: true, h5: true, h6: true,
  li: true, dd: true, dt: true, option: true, optgroup: true, select: true,
  textarea: true, xmp: true, plaintext: true,
  img: true, input: true, br: true, hr: true, wbr: true, area: true,
  col: true, source: true, track: true,
  table: true, tbody: true, thead: true, tfoot: true, tr: true, td: true,
  th: true, caption: true, colgroup: true
};

// Restored tags whose URL attributes fetch as soon as they are set in a live
// document, and those attributes. data-ps-currentsrc is included because the
// asset gate promotes it to an <img> src (the ASST-03 currentSrc pin).
var URL_FILTERED_TAGS = { img: true, input: true, source: true, track: true };
var URL_FILTERED_ATTRS = { src: true, srcset: true, 'data-ps-currentsrc': true };

function filteredUrlValue(filterUrl, tag, attr, value) {
  try {
    var out = filterUrl(tag, attr, value);
    return out === null || out === undefined ? null : String(out);
  } catch (err) {
    return null; // a throwing filter fails closed: the URL is dropped
  }
}

function copyAttribute(el, attr, value) {
  try {
    el.setAttribute(attr.name, value);
  } catch (err) {
    try {
      var clone = attr.cloneNode(true);
      clone.value = value;
      el.setAttributeNode(clone);
    } catch (err2) { /* an attribute no element can carry is dropped */ }
  }
}

/**
 * Restore capture's parser-safe placeholders under root, in document order.
 *
 * Each `ps-node[data-ps-tag]` whose trimmed, lowercased tag is on the
 * restorable allowlist becomes a real element created by root's owner
 * document: every attribute except data-ps-tag is copied, the children are
 * moved, and the element takes the placeholder's position. Placeholders for
 * any other tag, and `ps-node` elements without data-ps-tag, are left as they
 * are.
 *
 * Call it right after a parse and BEFORE sanitizeFragment and identity
 * pairing. In a live document (the snapshot and frame mirrors) pass
 * `options.filterUrl`: restored img, input, source and track elements then
 * get their src / srcset / data-ps-currentsrc only through it, so a blocked
 * URL is never set (and never fetched). Template content is inert and is
 * gated before importNode instead.
 *
 * @param {ParentNode} root  A parsed body, document or template content.
 * @param {{ filterUrl?: (tag: string, attr: string, value: string) => (string|null) }} [options]
 *   filterUrl returns the value to set, or null to drop the attribute.
 * @returns {number} How many placeholders were restored.
 */
export function restoreParserSafePlaceholders(root, options) {
  if (!root || typeof root.querySelectorAll !== 'function') return 0;
  var opts = options || {};
  var filterUrl = typeof opts.filterUrl === 'function' ? opts.filterUrl : null;
  var doc = root.ownerDocument || root;
  if (!doc || typeof doc.createElement !== 'function') return 0;
  var placeholders = root.querySelectorAll(PARSER_SAFE_TAG + '[' + PARSER_SAFE_TAG_ATTR + ']');
  var restored = 0;
  for (var i = 0; i < placeholders.length; i++) {
    var placeholder = placeholders[i];
    var tag = String(placeholder.getAttribute(PARSER_SAFE_TAG_ATTR) || '').trim().toLowerCase();
    if (RESTORABLE[tag] !== true || !placeholder.parentNode) continue;
    var el = doc.createElement(tag);
    var attrs = placeholder.attributes;
    for (var a = 0; a < attrs.length; a++) {
      var name = String(attrs[a].name).toLowerCase();
      if (name === PARSER_SAFE_TAG_ATTR) continue;
      var value = attrs[a].value;
      if (filterUrl && URL_FILTERED_TAGS[tag] === true && URL_FILTERED_ATTRS[name] === true) {
        value = filteredUrlValue(filterUrl, tag, name, value);
        if (value === null) continue;
      }
      copyAttribute(el, attrs[a], value);
    }
    while (placeholder.firstChild) el.appendChild(placeholder.firstChild);
    placeholder.parentNode.replaceChild(el, placeholder);
    restored++;
  }
  return restored;
}
