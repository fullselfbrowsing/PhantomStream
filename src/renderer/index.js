// PhantomStream renderer: createViewer -- the embeddable viewer component.
//
// Wires the pure renderer pieces (snapshot.js srcdoc builder, diff.js
// Document-parameterized applier, overlays.js registry + parity built-ins)
// into the auto-attaching viewer factory. Behavioral port of the FSB
// reference viewer's stream plumbing (reference/dashboard/dashboard.js,
// shipped as FSB milestone v0.9.9.1):
//
//   - identity guard, generation-state reset, latched resync: 185-278
//   - snapshot handler sequence (srcdoc write + onload): 2723-2829
//   - scale-to-fit math: 2831-2869 (single fill-container mode)
//   - resize wiring (window listener + guarded ResizeObserver): 3194-3207
//   - mutation dispatch + post-batch scroll re-apply: 3209-3356
//   - scroll handler (store first, gated smooth follow): 3358-3372
//
// Intentional divergences (renderer divergence ledger, plan 02-04):
//   - FSB 9-state preview machine -> minimal 'waiting' | 'streaming' gate
//     plus Phase 4's host-facing state/health event surface (VIEW-02).
//   - tabId identity checks dropped (FSB extension concern); staleness goes
//     through the protocol's isCurrentStream instead.
//   - dash:request-status send dropped from the resync path -- the resync
//     message is CONTROL.START alone (02-RESEARCH Pattern 2; a message named
//     dash:request-snapshot does not exist anywhere in the protocol).
//   - recordDashboardTransportEvent/-Error ring buffers dropped; renderer
//     diagnostics go to the injected logger with the '[Renderer]' prefix.
//   - Layout modes (inline/maximized/pip/fullscreen) dropped (D-03): the
//     viewer always fills its container; layout belongs to the host.
//   - Dialog identity-nesting quirk ported as-is (Pitfall 8): capture nests
//     stream identity INSIDE payload.dialog, so the top-level isCurrentStream
//     check finds no identity and always accepts dialogs. Explicit parity
//     choice -- revisit when Phase 4 introduces multi-stream transports.
//
// Cross-runtime style per the capture-core precedent: var declarations,
// || inline defaulting, function expressions, named exports, explicit .js
// import extensions, factory-time validation as the ONLY throwing site.

import { buildSnapshotHtml, buildFramePlaceholderHtml, gateSnapshotAssets } from './snapshot.js';
import { applyMutations } from './diff.js';
import { sanitizeFragment, scrubCssText, parseSrcsetCandidates } from './sanitize.js';
import { restoreParserSafePlaceholders } from './parser-safe.js';
import { createOverlays, mapRectToHost, OVERLAY_CSS } from './overlays.js';
import { classifyAssetOrigin } from './asset-policy.js';
import { createMediaPlayer } from './media-player.js';
import { STREAM, CONTROL, BODY_NID, isCurrentStream } from '../protocol/messages.js';
import { reconcileMediaDrift, DEFAULT_MEDIA_RECONCILE_CONFIG } from '../protocol/media-reconcile.js';

// ---- Phase 12 (MSEC-01/MSEC-02): the renderer pre-write fetch gate ----
//
// v2.0 changes the viewer's verb from render-inert to FETCH. gateAssetUrl is
// the single orchestrator every write site consults BEFORE an asset URL
// reaches the mirror DOM, so the viewer's browser never issues a GET for a
// blocked origin (snapshot: pre-srcdoc string layer; diff ADD/subtree:
// pre-importNode on inert template content; diff ATTR: pre-setAttribute).
//
// Pure and fail-closed (mirrors compileMaskSelector's fail-closed-and-loud
// precedent): it takes the per-viewer posture in ctx so it is unit-testable
// in isolation and reused unchanged across all four sites. Precedence:
//   1. mediaMode 'off'              -> block ALL asset fetch (no surface).
//   2. allowAssetOrigins host match -> ALLOW (explicit host widen of the
//                                       conservative default; the only way a
//                                       private/non-https host is reachable).
//   3. classifyAssetOrigin(url)     -> classifier deny is authoritative
//                                       (https-only + private-range deny)
//                                       unless (2) widened it.
//   4. assetOriginPolicy(url, ctx)  -> host hook, fail-closed: a throw OR any
//                                       non-true return BLOCKS (never opens).
//   5. mediaMode 'poster' | 'reference' -> in 'poster' mode the playable-media
//                                       kinds ('media' = <video src>, 'source'
//                                       = <source src>) are BLOCKED so no media
//                                       GET issues (Phase 13 CR-01: the poster
//                                       image is the only fetch poster mode
//                                       permits); poster images and <img>
//                                       pass under 'poster'. 'reference' permits
//                                       all by-reference assets.
var VALID_MEDIA_MODES = { off: true, poster: true, reference: true };

/** Extract a lowercased hostname from a URL string, or '' on parse failure. */
function assetUrlHost(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase();
  } catch (e) {
    return '';
  }
}

/**
 * True when any candidate in a srcset value is blocked by the supplied gate.
 * Reuses the shared per-candidate parser so the fragment gate covers srcset
 * with the same vocabulary as the snapshot/diff gates (review WR-03/WR-04).
 * Unparseable input fails closed (treated as blocked).
 * @param {string} srcset
 * @param {(url: string, kind: string) => { allow: boolean }} gateAsset
 * @returns {boolean}
 */
function srcsetHasBlockedCandidate(srcset, gateAsset) {
  if (!srcset) return false;
  try {
    var candidates = parseSrcsetCandidates(srcset);
    for (var i = 0; i < candidates.length; i++) {
      var url = candidates[i].url;
      if (!url) continue;
      var verdict = gateAsset(url, 'image');
      if (!verdict || !verdict.allow) return true;
    }
    return false;
  } catch (e) {
    return true; // unparseable srcset: fail closed
  }
}

/**
 * The renderer's pre-write asset fetch gate (MSEC-01/MSEC-02). Pure: decides
 * allow/deny for a single asset URL under the posture carried in ctx. Every
 * branch that is not an explicit allow fails closed.
 *
 * @param {string} url Absolute asset URL about to be written into the mirror.
 * @param {Object} [ctx] Posture: { mediaMode, allowAssetOrigins, assetOriginPolicy, kind }.
 * @returns {{ allow: boolean, reason: string }}
 */
export function gateAssetUrl(url, ctx) {
  var c = ctx || {};
  var mode = VALID_MEDIA_MODES[c.mediaMode] ? c.mediaMode : 'reference';

  // (1) mediaMode 'off': no viewer fetch surface at all.
  if (mode === 'off') return { allow: false, reason: 'media-off' };

  // (2) allowAssetOrigins widen: an explicitly allowlisted host is reachable
  // even if the conservative classifier would otherwise deny it.
  var host = assetUrlHost(url);
  var allowlist = Array.isArray(c.allowAssetOrigins) ? c.allowAssetOrigins : null;
  var widened = false;
  if (allowlist && host) {
    for (var i = 0; i < allowlist.length; i++) {
      if (String(allowlist[i]).toLowerCase() === host) { widened = true; break; }
    }
  }

  // (3) classifier: authoritative deny unless (2) widened the host.
  if (!widened) {
    var verdict = classifyAssetOrigin(url);
    if (!verdict.allowed) return { allow: false, reason: verdict.reason };
  }

  // (4) host hook, fail-closed: throw OR non-true -> block.
  if (typeof c.assetOriginPolicy === 'function') {
    var ok;
    try {
      ok = c.assetOriginPolicy(url, c);
    } catch (e) {
      return { allow: false, reason: 'hook-threw' };
    }
    if (ok !== true) return { allow: false, reason: 'hook-denied' };
  }

  // (5) posture: in 'poster' mode the ONLY fetch poster mode permits is the
  // poster image itself -- no playable media source may issue a GET (CR-01 /
  // 13-RESEARCH Open Q3). A playable source fetches the full media bytes, which
  // is exactly the GET poster mode exists to suppress; this MUST be enforced at
  // the STRING layer (the authoritative pre-srcdoc gate -- the parser prefetches
  // <video src>/<source src> DURING parse, before any post-parse scrub can run).
  // kinds 'media' (<video src>) and 'source' (<source src>) are the playable-
  // source kinds; 'poster' and 'image' stay allowed (the poster image is the
  // one thing poster mode renders). 'reference' mode permits all by-reference
  // assets and is unaffected. Fail-closed posture, mirroring the gate's other
  // explicit denies.
  if (mode === 'poster' && (c.kind === 'media' || c.kind === 'source')) {
    return { allow: false, reason: 'poster-mode-media' };
  }

  // 'poster' permits poster images; 'reference' permits all by-reference assets.
  return { allow: true, reason: 'ok' };
}

/**
 * The host-injected viewer transport. Mirrors the capture Transport's
 * fire-and-forget send contract and adds the receive side; Phase 4's
 * WebSocket transport implements this same interface by encoding/decoding
 * envelopes, so the viewer never changes.
 *
 * @typedef {Object} ViewerTransport
 * @property {(type: string, payload: Object) => void} send
 *   Viewer -> capture host (CONTROL.* messages). Fire-and-forget; errors
 *   are contained to the injected logger, never thrown into the viewer.
 * @property {(handler: (type: string, payload: Object) => void) => (() => void)} onMessage
 *   Subscribe to capture-host -> viewer (STREAM.*) messages. Returns an
 *   unsubscribe function; detach() invokes it.
 * @property {(handler: (status: Object) => void) => (() => void)} [onStatus]
 *   Optional Phase 4 status subscription implemented by WebSocket transports.
 *   Status objects are telemetry only; mirrored payloads never flow here.
 */

/**
 * @typedef {Object} ViewerLogger
 * @property {(...args: *) => void} info
 * @property {(...args: *) => void} warn
 * @property {(...args: *) => void} error
 */

/**
 * @typedef {Object} ViewerOptions
 * @property {Element} container
 *   Required. Host element the viewer root is appended into (auto-attach,
 *   D-01). Factory throws Error('viewer-container-required') otherwise.
 * @property {ViewerTransport} transport
 *   Required. Factory throws Error('viewer-transport-required') when send
 *   or onMessage is not a function.
 * @property {ViewerLogger} [logger]
 *   Optional. Defaults to a console-backed logger.
 * @property {number} [disconnectDelayMs]
 *   Optional stale-to-disconnected delay for closed transports. Defaults to a
 *   short demo-friendly window; tests may set a smaller value.
 */

/**
 * @typedef {Object} ViewerHandle
 * @property {() => void} detach
 *   Unsubscribe from the transport, remove the resize listeners, and remove
 *   the viewer root from the container. Idempotent.
 * @property {() => void} destroy
 *   detach() plus state/overlay reset. Idempotent.
 * @property {() => {scale: Object, viewport: Object, container: Object}} getViewportMapping
 *   Return cloned scale, viewport, and container geometry for host-owned
 *   input overlays.
 * @property {(nid: string|number) => ({nid: string, exists: boolean, rect: Object, streamSessionId: string, snapshotId: number}|null)} resolveNode
 *   Resolve an opaque PhantomStream nid to host-document geometry and stream
 *   identity. Missing or stale nids return null.
 * @property {(nid: string|number, options?: {label?: string}) => boolean} highlightNode
 *   Show or update a local host-document highlight for a resolved nid.
 *   Returns false for stale or missing nids.
 * @property {() => void} clearHighlight
 *   Hide the local node highlight. Idempotent.
 * @property {(nid: string|number, options?: {reason?: string}) => string|null} requestSubtree
 *   Request a bounded fresh subtree for an indexed truncated marker. Returns
 *   the generated requestId, or null when the nid is invalid, missing,
 *   already in flight, or the reserved BODY_NID (the body is a structural
 *   anchor, not a recoverable subtree).
 * @property {(kind: string, renderFn: (payload: *, anchorRect: ?Object, layer: Element) => void) => void} registerOverlay
 *   Register a custom overlay kind (delegates to the overlays registry --
 *   the host-facing extension seam from D-10).
 * @property {(eventName: 'state'|'health'|'loaded', handler: (event: Object) => void) => (() => void)} on
 *   Subscribe to host-facing lifecycle, health, and loaded events. Returns
 *   unsubscribe. 'state' and 'health' call the handler immediately with the
 *   current value; 'loaded' never replays loads that happened before the
 *   subscription (see ViewerLoadedEvent).
 * @property {(payload: Object) => void} handleSnapshot
 *   Host-driven snapshot entry point. Accepts a bare SnapshotPayload or a
 *   { type, payload } envelope and behaves exactly like the STREAM.SNAPSHOT
 *   dispatch target (identity adopted synchronously, mirror document loaded
 *   later; subscribe to 'loaded' to learn when it is ready).
 */

/**
 * Payload of the viewer 'loaded' event: the stream identity active when a
 * snapshot's mirror document finished loading. Fired after the viewer has
 * flipped to streaming, once per loaded snapshot document, never for the
 * bare about:blank load, and never replayed to late subscribers.
 *
 * @typedef {Object} ViewerLoadedEvent
 * @property {string} streamSessionId
 * @property {number} snapshotId
 */

/**
 * Scale-to-fit math (pure). Port of dashboard.js:2859-2868 simplified to
 * the single fill-container mode per 02-UI-SPEC "Scale-to-fit": page
 * dimensions default to 1920x1080 and floor at 1; the scale factor is the
 * min of the two container/page ratios with a !isFinite/<=0 clamp to 1;
 * letterbox offsets center the scaled page and floor at 0.
 *
 * @param {number} pageW       Captured page width (0/undefined -> 1920)
 * @param {number} pageH       Captured page height (0/undefined -> 1080)
 * @param {number} containerW  Host container width in px
 * @param {number} containerH  Host container height in px
 * @returns {{s: number, offsetX: number, offsetY: number, pageW: number, pageH: number}}
 */
export function computeScale(pageW, pageH, containerW, containerH) {
  var w = Math.max(1, pageW || 1920);
  var h = Math.max(1, pageH || 1080);
  var s = Math.min(containerW / w, containerH / h);
  if (!isFinite(s) || s <= 0) s = 1;
  return {
    s: s,
    offsetX: Math.max(0, (containerW - w * s) / 2),
    offsetY: Math.max(0, (containerH - h * s) / 2),
    pageW: w,
    pageH: h
  };
}

/**
 * Create an embeddable viewer bound to a host container: sandboxed mirror
 * iframe, host-document overlay layer, transport message dispatch, scale-
 * to-fit, scroll mirroring, and the latched CONTROL.START resync path.
 * Auto-attaches on creation (D-01): calling this yields a live mirror as
 * soon as the first snapshot arrives.
 *
 * Factory-time validation is the ONLY place this module throws (capture
 * precedent); after creation every error routes to the injected logger.
 *
 * @param {ViewerOptions} options
 * @returns {ViewerHandle}
 */
export function createViewer(options) {
  var cfg = options || {};

  // Container resolution: `mount` is accepted as an alias for `container`
  // (the host-driven asset-gate path and embedders that think in "mount
  // points" use it). When the resolved container carries no ownerDocument,
  // cfg.document is the construction-document fallback (see `doc` below).
  var hostDriven = !cfg.container && !!cfg.mount; // mount alias == host-driven API
  var container = cfg.container || cfg.mount;
  if (!container || typeof container.appendChild !== 'function') {
    throw new Error('viewer-container-required');
  }
  // Transport requirement depends on the API style. The wire-driven API
  // (cfg.container) REQUIRES a complete transport -- the original contract,
  // and a partial { send } / { onMessage } still throws. The host-driven API
  // (cfg.mount) makes transport OPTIONAL: such viewers drive handleSnapshot
  // directly (Phase 12 asset path) and need no socket, so a no-op transport
  // keeps the dispatch wiring intact without one. A provided transport is
  // always validated regardless of style.
  var transport = cfg.transport;
  if (transport) {
    if (typeof transport.send !== 'function' || typeof transport.onMessage !== 'function') {
      throw new Error('viewer-transport-required');
    }
  } else if (hostDriven) {
    transport = {
      send: function () {},
      onMessage: function () { return function () {}; }
    };
  } else {
    throw new Error('viewer-transport-required');
  }
  var logger = cfg.logger || {
    info: function () { console.info.apply(console, arguments); },
    warn: function () { console.warn.apply(console, arguments); },
    error: function () { console.error.apply(console, arguments); }
  };
  var disconnectDelayMs = typeof cfg.disconnectDelayMs === 'number'
    ? Math.max(0, cfg.disconnectDelayMs)
    : 750;

  // Phase 12 asset-fetch posture (MSEC-01/MSEC-02). Validate mediaMode at
  // factory time -- the ONLY sanctioned throw site (capture precedent); an
  // invalid value is a host misconfiguration, not a per-message error.
  var mediaMode = cfg.mediaMode == null ? 'reference' : String(cfg.mediaMode);
  if (!VALID_MEDIA_MODES[mediaMode]) {
    throw new Error('viewer-mediamode-invalid');
  }
  var assetOriginPolicy = typeof cfg.assetOriginPolicy === 'function'
    ? cfg.assetOriginPolicy
    : null;
  var allowAssetOrigins = Array.isArray(cfg.allowAssetOrigins)
    ? cfg.allowAssetOrigins.slice()
    : null;
  // Phase 13 (MEDIA-05): onMediaBlocked is a CONFIG callback (the
  // assetOriginPolicy-hook family), NOT an on('state'|'health') subscription
  // (which throws on other names). Invoked with the element nid when a
  // programmatic play() rejects with NotAllowedError; its errors are contained
  // to the logger (never rethrown). mediaReconcileConfig overrides merge over
  // DEFAULT_MEDIA_RECONCILE_CONFIG (the reconciler tolerances stay tunable).
  var onMediaBlocked = typeof cfg.onMediaBlocked === 'function' ? cfg.onMediaBlocked : null;
  var mediaReconcileConfig = (cfg.mediaReconcileConfig && typeof cfg.mediaReconcileConfig === 'object')
    ? cfg.mediaReconcileConfig
    : DEFAULT_MEDIA_RECONCILE_CONFIG;
  // Phase 14 (MADPT-01/03): the adaptive-player config-callback family (the
  // onMediaBlocked/assetOriginPolicy family, NOT the throwing on() allowlist).
  // playerFactory is the host-provided HLS/DASH/Shaka player seam; absent, the
  // optional lazy hls.js path (or degrade-to-poster) handles HLS. onMediaUnavailable
  // is the degrade-reason callback (no-manifest|no-player|mse-opaque|drm); a non-
  // function is ignored (graceful absence). Both are contained -- a throwing host
  // callback can never wedge the mirror.
  var playerFactory = typeof cfg.playerFactory === 'function' ? cfg.playerFactory : null;
  var onMediaUnavailable = typeof cfg.onMediaUnavailable === 'function' ? cfg.onMediaUnavailable : null;
  // Per-viewer gate closure: every write site (snapshot string layer, diff
  // ADD/ATTR, subtree) calls this so the posture is applied uniformly and
  // fail-closed. kind defaults to 'image' (P12 image scope).
  function gateAsset(url, kind) {
    return gateAssetUrl(url, {
      mediaMode: mediaMode,
      allowAssetOrigins: allowAssetOrigins,
      assetOriginPolicy: assetOriginPolicy,
      kind: kind || 'image'
    });
  }

  // URL gate for parser-safe restores in LIVE documents (quick task
  // 261202-jwf). The snapshot string-layer gate never scans <ps-node>, and a
  // restored <img> in the live mirror would fetch as soon as its src is set,
  // before the post-parse gate runs. restoreParserSafePlaceholders therefore
  // asks this filter for src / srcset / data-ps-currentsrc on restored img,
  // input, source and track, and never sets a blocked value (null = drop).
  function restoreUrlFilter(tag, attr, value) {
    if (attr === 'srcset') return srcsetHasBlockedCandidate(value, gateAsset) ? null : value;
    var kind = tag === 'source' ? 'source' : (tag === 'track' ? 'media' : 'image');
    return gateAsset(value, kind).allow ? value : null;
  }

  /**
   * Build the renderer-owned dimensioned blocked-origin placeholder ELEMENT
   * (the DOM-fragment twin of snapshot.js's string placeholder; renderer-owned
   * per the project's duplicate-don't-couple style). Preserves the source
   * element's dimensions (rr_width/rr_height or width/height) so layout stays
   * stable; replacing an <img> 1:1 with this <div> keeps the positional nid
   * index consistent (the renderer pairs elements by the nodeIds sidecar
   * positionally, not by any live identity attribute -- Phase 7). No fetchable
   * attribute is set.
   * @param {Document} ownerDoc
   * @param {Element} el The blocked <img>.
   * @returns {Element}
   */
  function buildAssetPlaceholderEl(ownerDoc, el) {
    var ph = ownerDoc.createElement('div');
    ph.setAttribute('data-ps-asset-unavailable', 'blocked-origin');
    var w = (el.getAttribute && (el.getAttribute('rr_width') || el.getAttribute('width'))) || '';
    var h = (el.getAttribute && (el.getAttribute('rr_height') || el.getAttribute('height'))) || '';
    if (w) ph.setAttribute('rr_width', w);
    if (h) ph.setAttribute('rr_height', h);
    return ph;
  }

  /**
   * Pre-write asset gate over a PARSED, inert DOM subtree (defense-in-depth
   * for the post-parse mirror body and the authoritative gate for diff ADD /
   * subtree-response template content, which is inert and fires no fetch). For
   * each <img>: apply the ASST-03 currentSrc pin (effective src =
   * data-ps-currentsrc, neutralize srcset/sizes), then gateAsset the effective
   * src; blocked -> replace the <img> with the dimensioned placeholder. Safe
   * on any Document-owned root; contained per-element so one bad node never
   * aborts the pass.
   * @param {Node} rootNode A parsed fragment/body (template.content or mirror body).
   */
  function gateFragmentAssets(rootNode) {
    if (!rootNode || typeof rootNode.querySelectorAll !== 'function') return;
    var ownerDoc = rootNode.ownerDocument || (rootNode.nodeType === 9 ? rootNode : null);
    if (!ownerDoc) return;
    var imgs = rootNode.querySelectorAll('img');
    for (var i = 0; i < imgs.length; i++) {
      var el = imgs[i];
      try {
        var pinned = el.getAttribute('data-ps-currentsrc');
        var effective = el.getAttribute('src');
        if (pinned) {
          effective = pinned;
          el.setAttribute('src', pinned);
          el.removeAttribute('srcset');
          el.removeAttribute('sizes');
          el.removeAttribute('data-ps-currentsrc');
        }
        if (effective && !gateAsset(effective, 'image').allow) {
          var ph = buildAssetPlaceholderEl(ownerDoc, el);
          if (el.parentNode) el.parentNode.replaceChild(ph, el);
          continue;
        }
        // srcset gate (review WR-04): an <img srcset> with NO src (and no
        // currentsrc pin, which removes srcset above) is otherwise imported
        // with its blocked candidate intact, where the browser can fetch it.
        // Gate every candidate; if any is blocked, replace with the
        // placeholder when there is no allowed src, else strip srcset so only
        // the allowed src can fetch.
        var srcset = el.getAttribute('srcset');
        if (srcset && srcsetHasBlockedCandidate(srcset, gateAsset)) {
          if (!effective) {
            var phSrcset = buildAssetPlaceholderEl(ownerDoc, el);
            if (el.parentNode) el.parentNode.replaceChild(phSrcset, el);
          } else {
            el.removeAttribute('srcset');
          }
        }
      } catch (e) {
        logger.warn('[Renderer] asset gate pass failed for an element', {
          error: e && e.message ? e.message : String(e)
        });
      }
    }
    gateFragmentMedia(rootNode, ownerDoc);
  }

  /**
   * Post-parse media-asset gate (Phase 13 defense-in-depth + poster-mode
   * source neutralization). The STRING-layer gateSnapshotAssets is the
   * authoritative pre-parse control (the parser fetches during parse); this
   * pass covers the diff ADD/subtree inert-fragment path and re-asserts the
   * posture on the parsed body. For each <video>/<audio>:
   *   - gate src + poster; a blocked URL is removed (no fetchable attribute).
   *   - mediaMode 'poster': strip src and every child <source src> so NO media
   *     GET issues while the gated poster is kept (13-RESEARCH Open Q3).
   * For each standalone <source>: gate src; blocked or poster-mode -> removed.
   * @param {Node} rootNode
   * @param {Document} ownerDoc
   */
  function gateFragmentMedia(rootNode, ownerDoc) {
    var posterOnly = (mediaMode === 'poster');
    var media = rootNode.querySelectorAll('video, audio');
    for (var i = 0; i < media.length; i++) {
      var el = media[i];
      try {
        var src = el.getAttribute('src');
        if (src && (posterOnly || !gateAsset(src, 'media').allow)) {
          el.removeAttribute('src');
        }
        var poster = el.getAttribute('poster');
        if (poster && !gateAsset(poster, 'poster').allow) {
          el.removeAttribute('poster');
        }
        // Child <source> elements bind the playable source; in poster mode or
        // when blocked, neutralize their src so the element selects nothing.
        var childSources = el.querySelectorAll('source');
        for (var j = 0; j < childSources.length; j++) {
          var cs = childSources[j];
          var csSrc = cs.getAttribute('src');
          if (csSrc && (posterOnly || !gateAsset(csSrc, 'media').allow)) {
            cs.removeAttribute('src');
          }
        }
      } catch (e) {
        logger.warn('[Renderer] media gate pass failed for an element', {
          error: e && e.message ? e.message : String(e)
        });
      }
    }
    // Standalone <source> (not under a video/audio we already walked, e.g. a
    // detached fragment) -- gate defensively.
    var looseSources = rootNode.querySelectorAll('source');
    for (var k = 0; k < looseSources.length; k++) {
      var ls = looseSources[k];
      try {
        var lsSrc = ls.getAttribute('src');
        if (lsSrc && (posterOnly || !gateAsset(lsSrc, 'media').allow)) {
          ls.removeAttribute('src');
        }
      } catch (e2) { /* contained: one bad node never aborts the pass */ }
    }
  }

  // All DOM construction happens in the container's own document so the
  // viewer works in any window (host page, jsdom test, future multi-doc).
  var doc = container.ownerDocument || cfg.document;
  var win = doc.defaultView;

  // --- Viewer root: fills the container, clips the scaled mirror, and
  // carries the loopback recursion-guard marker (02-RESEARCH Pattern 4) so
  // a same-page capture can skipElement the entire viewer subtree. ---
  var root = doc.createElement('div');
  root.setAttribute('data-phantomstream-ui', 'viewer');
  root.style.position = 'relative';
  root.style.width = '100%';
  root.style.height = '100%';
  root.style.overflow = 'hidden';

  // Viewer chrome styles travel as ONE injected style element (zero-dep
  // constraint: hosts never import a stylesheet).
  var styleEl = doc.createElement('style');
  styleEl.textContent = OVERLAY_CSS;
  root.appendChild(styleEl);

  // --- Mirror iframe. Hidden until the first snapshot load so the host's
  // waiting placeholder behind it stays visible (02-RESEARCH Pattern 6). ---
  var iframe = doc.createElement('iframe');
  iframe.setAttribute('title', 'PhantomStream live mirror');
  iframe.style.position = 'absolute';
  iframe.style.zIndex = '1'; // overlay layer sits above at z 2
  iframe.style.transformOrigin = 'top left';
  iframe.style.display = 'none';

  // SANDBOX ASSERTION (phase criterion 3, threat T-02-08): the mirror
  // renders attacker-influenced HTML, so the sandbox must be EXACTLY
  // allow-same-origin -- same-origin access for diff applies and rect
  // reads, zero script execution. Read back and verify so a hostile or
  // broken environment fails loudly at creation instead of weakening the
  // sandbox silently.
  iframe.setAttribute('sandbox', 'allow-same-origin');
  var sandboxTokens = (iframe.getAttribute('sandbox') || '').trim().split(/\s+/);
  if (sandboxTokens.length !== 1 || sandboxTokens[0] !== 'allow-same-origin') {
    throw new Error('viewer-sandbox-invalid');
  }

  // POST-PARSE SCRUB (plan 03-02, threat T-03-09): the srcdoc string
  // cannot be fragment-scrubbed before the browser parses it -- string
  // scrubbing is the mXSS anti-pattern (scrub-then-reparse) -- so the
  // PARSED mirror document is scrubbed on every load instead. Registered
  // FIRST so the scrub runs before the streaming flip below; reads
  // contentDocument fresh per call (re-snapshots replace the document).
  // In jsdom this listener is inert against srcdoc content (jsdom never
  // parses srcdoc; the one about:blank load sees an empty body) -- the
  // loopback glue recipe + a deliberately re-fired load event exercise it
  // under test, and real browsers fire it on every srcdoc load. The
  // sandbox assertion below stays untouched (phase criterion 3).
  iframe.addEventListener('load', function () {
    try {
      var scrubDoc = iframe.contentDocument;
      if (scrubDoc && scrubDoc.body) {
        // Parser-safe restore (quick task 261202-jwf): right after the parse,
        // before the scrub and identity pairing, with the live-document URL gate.
        restoreParserSafePlaceholders(scrubDoc.body, { filterUrl: restoreUrlFilter });
        sanitizeFragment(scrubDoc.body, sanitizeCounters, logger);
        // DEFENSE-IN-DEPTH (MSEC-01): the authoritative snapshot gate already
        // ran at the string layer (handleSnapshot) so the parser never saw a
        // blocked URL; this post-parse pass re-gates the parsed mirror body to
        // catch any asset a future write path introduces and to keep the pin
        // consistent on the live mirror DOM.
        gateFragmentAssets(scrubDoc.body);
        if (lastSnapshotPayload) {
          resetIdentityIndex(scrubDoc, lastSnapshotPayload.nodeIds || [], lastSnapshotPayload.bodyNid);
          installStyleSources(scrubDoc, lastSnapshotPayload.styleSources || [], { kind: 'document' });
          installShadowRoots(scrubDoc, lastSnapshotPayload.shadowRoots || []);
          installFrames(scrubDoc, lastSnapshotPayload.frames || []);
          // Phase 13 (MEDIA-02, Pitfall 7): apply the snapshot media[] baseline
          // once now that nids are paired -- the INITIAL desired state -- then
          // defer to the reconciler. No-op in poster/off mode (no playback).
          applyMediaBaseline(lastSnapshotPayload.media);
        }
      }
    } catch (e) {
      logger.warn('[Renderer] post-parse scrub failed', e);
    }
  });

  // Snapshot-load completion handler, attached ONCE at creation (before the
  // iframe is ever connected) rather than re-assigned per snapshot like the
  // reference's iframe.onload. Divergence forced by jsdom (verified
  // empirically this session): jsdom 29 only queues the iframe's initial
  // about:blank load event when a load listener already exists at insertion
  // time, and never re-fires load on srcdoc writes -- a per-snapshot onload
  // assignment therefore never runs under test. In real browsers this
  // listener fires on every srcdoc load with identical behavior. Guarded on
  // a pending snapshot so the bare about:blank load (before any snapshot)
  // leaves the viewer waiting.
  iframe.addEventListener('load', function () {
    if (!lastSnapshotPayload) return;
    updateScale();
    try {
      iframe.contentWindow.scrollTo(
        lastSnapshotPayload.scrollX || 0,
        lastSnapshotPayload.scrollY || 0
      );
    } catch (e) { /* ignore: scroll restore is best-effort */ }
    viewerState = 'streaming';
    iframe.style.display = '';
    // The 'loaded' event exists because handleSnapshot adopts the new
    // identity synchronously while the mirror document loads later, and
    // mutations sent before this load are dropped (or miss against the
    // cleared identity index). Hosts that drive snapshots themselves (the
    // player) wait for this event before sending that snapshot's
    // mutations. It is the LAST statement so the viewer is already
    // streaming and un-hidden when handlers run.
    notifyLoaded();
  });
  root.appendChild(iframe);

  // --- Overlay layer (host document, above the iframe, never inside the
  // mirror). createOverlays pre-registers the glow/progress/dialog parity
  // built-ins through the same registry custom kinds use. ---
  var overlays = createOverlays({ document: doc, logger: logger });
  root.appendChild(overlays.layer);

  // --- Phase 14 (MADPT-01/03): the parent-realm adaptive media player. Runs
  // ENTIRELY in this (host/parent) realm; the mirror iframe stays exactly
  // sandbox="allow-same-origin" (no allow-scripts). attach() binds an HLS/DASH
  // manifest to the inert in-iframe <video> (native-HLS-first -> playerFactory
  // -> optional lazy hls.js -> degrade-to-poster); the single degrade(nid,reason)
  // sink shows the media-unavailable overlay + invokes onMediaUnavailable. The
  // onMediaUnavailable host callback is wrapped in the same containment as
  // onMediaBlocked (safeInvokeMediaHook) so a throwing host hook can never wedge
  // the mirror; a throwing playerFactory is contained by the player's degrade
  // sink. Plan 03 routes STREAM.MEDIA_HINT to attach() and calls destroyAll() on
  // a re-snapshot (Pattern 2 -- teardown on new identity). gateAsset reuses the
  // Phase 12 fail-closed gate so a manifest/segment URL is re-gated at the viewer
  // (defense in depth -- a hint is attacker-influenced). win is the PARENT realm
  // (the MSE feature-detect surface), NOT iframe.contentWindow. ---
  var mediaPlayer = createMediaPlayer({
    doc: doc,
    win: win,
    gateAsset: gateAsset,
    logger: logger,
    playerFactory: playerFactory,
    onMediaUnavailable: function (nid, reason) {
      safeInvokeMediaHook(function (n) {
        if (onMediaUnavailable) onMediaUnavailable(n, reason);
      }, nid);
    },
    showOverlay: function (kind, payload, ctx) { return overlays.show(kind, payload, ctx); },
    resolveNidRect: resolveNidRect,
    ensurePlaying: ensurePlaying
  });
  // Page-scope adaptive hints awaiting an MSE-opaque element to play (most-
  // recent-wins per kind). An element-scope hint binds immediately; a page-scope
  // hint sits here until handleMedia sees a source-less element start, then is
  // consumed (14-RESEARCH "manifest->element correlation": never block on perfect
  // correlation). Cleared on every new stream identity in handleSnapshot.
  var pendingHints = new Map();
  // nids that have already consumed/bound an adaptive hint this generation, so a
  // page hint is attached at most once per element (idempotent consumption).
  var hintBoundNids = new Set();

  // Auto-attach (D-01): creation yields a live, ready-to-stream mirror.
  container.appendChild(root);

  // --- Viewer state (reference module state -> factory closure state) ---
  var viewerState = 'waiting'; // 'waiting' | 'streaming' minimal gate
  var publicState = 'connecting'; // 'connecting' | 'live' | 'stale' | 'disconnected'
  var publicStateEvent = {
    state: publicState,
    reason: 'viewer-created',
    ts: Date.now()
  };
  var stateListeners = new Set();
  var healthListeners = new Set();
  var loadedListeners = new Set(); // 'loaded' subscribers; never replayed
  var disconnectTimer = null;
  var active = { streamSessionId: '', snapshotId: 0 };
  var lastScroll = { x: 0, y: 0 };
  var counters = { staleMisses: 0, applyFailures: 0 };
  // Sanitization strip counters -- PER-SESSION lifecycle (03-RESEARCH
  // Pitfall 3, deliberate divergence from the per-snapshot miss counters
  // above): misses measure per-generation drift and reset in
  // handleSnapshot; these measure a sustained strip rate across the whole
  // viewer session, so they reset ONLY in destroy(). Mutated in place by
  // sanitizeFragment (post-parse scrub) and the diff applier via
  // hooks.sanitizeCounters.
  var sanitizeCounters = {
    strippedHandlers: 0, blockedUrls: 0, droppedSubtrees: 0, cssScrubs: 0
  };
  var resyncPending = false; // latch: at most one resync in flight per generation
  var receivedByType = {};
  var sentByType = {};
  var lastFrameAt = 0;
  var lastSnapshotAt = 0;
  var lastMutationAt = 0;
  var lastTransportStatus = {};
  var lastSnapshotPayload = null;
  var scaleState = computeScale(1920, 1080, container.clientWidth, container.clientHeight);
  var detached = false;
  var destroyed = false;
  var nidToNode = new Map();
  var nodeToNid = new WeakMap();
  // Phase 13 (Pitfall 7): nids whose snapshot media[] baseline has been applied
  // once. The baseline is the INITIAL desired state; after first bind control
  // passes to the reconciler (subsequent STREAM.MEDIA), so the baseline never
  // re-fights live drift on a re-snapshot. Reset per snapshot identity.
  var mediaFirstBind = new Set();
  var frameLoadHandlers = new WeakMap();
  var nodeHighlightEl = null;
  var pendingSubtreeRequests = new Map();
  var nextSubtreeRequestId = 1;

  function incrementCounter(counter, type) {
    var key = typeof type === 'string' && type ? type : 'unknown';
    counter[key] = (counter[key] || 0) + 1;
  }

  function copyCounters(counter) {
    var out = {};
    for (var key in counter) {
      if (Object.prototype.hasOwnProperty.call(counter, key)) out[key] = counter[key];
    }
    return out;
  }

  function copyErrors(errors) {
    if (!Array.isArray(errors)) return [];
    return errors.map(function (entry) {
      var e = entry || {};
      return {
        code: typeof e.code === 'string' ? e.code : '',
        reason: typeof e.reason === 'string' ? e.reason : '',
        ts: typeof e.ts === 'number' ? e.ts : 0
      };
    });
  }

  function sanitizeTransportStatus(status) {
    var s = status || {};
    return {
      state: typeof s.state === 'string' ? s.state : (typeof s.status === 'string' ? s.status : ''),
      reason: typeof s.reason === 'string' ? s.reason : '',
      readyState: typeof s.readyState === 'number' ? s.readyState : null,
      bufferedAmount: typeof s.bufferedAmount === 'number' ? s.bufferedAmount : 0,
      drops: typeof s.drops === 'number' ? s.drops : 0,
      errors: copyErrors(s.errors),
      lastCloseAt: typeof s.lastCloseAt === 'number' ? s.lastCloseAt : 0,
      lastSendAt: typeof s.lastSendAt === 'number' ? s.lastSendAt : 0,
      lastReceiveAt: typeof s.lastReceiveAt === 'number' ? s.lastReceiveAt : 0,
      closeCode: typeof s.closeCode === 'number' ? s.closeCode : null,
      closeReason: typeof s.closeReason === 'string' ? s.closeReason : '',
      sentByType: copyCounters(s.sentByType || {}),
      receivedByType: copyCounters(s.receivedByType || {})
    };
  }

  function currentTransportHealth() {
    var live = {};
    if (transport && typeof transport.getHealth === 'function') {
      try {
        live = sanitizeTransportStatus(transport.getHealth());
      } catch (err) {
        logger.error('[Renderer] transport health failed', err);
      }
    }
    return Object.assign(sanitizeTransportStatus(lastTransportStatus), live);
  }

  function cloneStateEvent(event) {
    return {
      state: event.state,
      reason: event.reason,
      ts: event.ts
    };
  }

  function healthSnapshot() {
    return {
      state: publicState,
      ts: Date.now(),
      lastFrameAt: lastFrameAt,
      lastSnapshotAt: lastSnapshotAt,
      lastMutationAt: lastMutationAt,
      receivedByType: copyCounters(receivedByType),
      sentByType: copyCounters(sentByType),
      staleMisses: counters.staleMisses,
      applyFailures: counters.applyFailures,
      resyncPending: resyncPending,
      sanitizer: copyCounters(sanitizeCounters),
      transport: currentTransportHealth()
    };
  }

  function notifyState() {
    var event = cloneStateEvent(publicStateEvent);
    stateListeners.forEach(function (handler) {
      try {
        handler(cloneStateEvent(event));
      } catch (err) {
        logger.error('[Renderer] event handler failed', 'state', err);
      }
    });
  }

  /**
   * Tell 'loaded' subscribers that the current snapshot's mirror document
   * finished loading. Each handler gets its own fresh payload copy; a
   * throwing handler is contained to the logger and never starves the
   * others. Iterates a copy so a handler may unsubscribe itself.
   */
  function notifyLoaded() {
    var event = {
      streamSessionId: active.streamSessionId || '',
      snapshotId: active.snapshotId || 0
    };
    Array.from(loadedListeners).forEach(function (handler) {
      try {
        handler({ streamSessionId: event.streamSessionId, snapshotId: event.snapshotId });
      } catch (err) {
        logger.error('[Renderer] event handler failed', 'loaded', err);
      }
    });
  }

  function notifyHealth() {
    var event = healthSnapshot();
    healthListeners.forEach(function (handler) {
      try {
        handler(healthSnapshot());
      } catch (err) {
        logger.error('[Renderer] event handler failed', 'health', err);
      }
    });
    return event;
  }

  function clearDisconnectTimer() {
    if (!disconnectTimer) return;
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
  }

  function setPublicState(state, reason) {
    if (state !== 'connecting' && state !== 'live' &&
        state !== 'stale' && state !== 'disconnected') {
      return;
    }
    if (state !== 'stale') clearDisconnectTimer();
    if (publicState === state) return;
    publicState = state;
    publicStateEvent = {
      state: state,
      reason: reason || '',
      ts: Date.now()
    };
    notifyState();
    notifyHealth();
  }

  function scheduleDisconnected(reason) {
    clearDisconnectTimer();
    disconnectTimer = setTimeout(function () {
      disconnectTimer = null;
      if (detached || destroyed || publicState !== 'stale') return;
      setPublicState('disconnected', reason || 'transport-closed');
    }, disconnectDelayMs);
  }

  function on(eventName, handler) {
    if ((eventName !== 'state' && eventName !== 'health' && eventName !== 'loaded') ||
        typeof handler !== 'function') {
      throw new Error('viewer-event-unsupported');
    }
    if (eventName === 'loaded') {
      // No immediate call: 'loaded' reports future document loads only and
      // never replays loads that happened before the subscription.
      loadedListeners.add(handler);
      return function unsubscribeViewerEvent() {
        loadedListeners.delete(handler);
      };
    }
    var listeners = eventName === 'state' ? stateListeners : healthListeners;
    listeners.add(handler);
    try {
      handler(eventName === 'state' ? cloneStateEvent(publicStateEvent) : healthSnapshot());
    } catch (err) {
      logger.error('[Renderer] event handler failed', eventName, err);
    }
    return function unsubscribeViewerEvent() {
      listeners.delete(handler);
    };
  }

  /**
   * Deliver one CONTROL message through the injected transport. Capture-
   * precedent containment: synchronous try/catch plus a rejection handler
   * on any returned promise; failures route to the logger, never throw.
   * @param {string} type
   * @param {Object} payload
   */
  function safeSend(type, payload) {
    incrementCounter(sentByType, type);
    notifyHealth();
    try {
      var result = transport.send(type, payload);
      if (result && typeof result.catch === 'function') {
        result.catch(function (err) {
          logger.error('[Renderer] transport send failed', err);
        });
      }
    } catch (err) {
      logger.error('[Renderer] transport send failed', err);
    }
  }

  /**
   * Latched resync request (D-08 via 02-RESEARCH Pattern 2): the resync
   * message IS CONTROL.START -- the capture host responds by starting a
   * fresh session whose snapshot resets this generation's counters AND
   * releases the latch (the only release site). Reference parity:
   * requestPreviewResync, dashboard.js:248-278, with the FSB status
   * refresh and recovery-watchdog chrome dropped.
   * @param {string} reason   Lowercase-hyphen reason from the diff applier
   * @param {Object} [details] Miss details (logged upstream; not sent)
   */
  function requestResync(reason, details) {
    if (resyncPending) return;
    resyncPending = true;
    setPublicState('stale', reason || 'preview-resync');
    safeSend(CONTROL.START, {
      trigger: 'preview-resync',
      reason: reason || 'unknown'
    });
  }

  function clearSubtreeLatch(payload) {
    var p = payload || {};
    if (p.nid === undefined || p.nid === null || p.requestId === undefined || p.requestId === null) {
      return false;
    }
    var key = String(p.nid);
    var requestId = String(p.requestId);
    var pending = pendingSubtreeRequests.get(key);
    if (!pending || pending.requestId !== requestId) return false;
    pendingSubtreeRequests.delete(key);
    return true;
  }

  function requestSubtree(nid, options) {
    if (nid === undefined || nid === null) return null;
    var key = String(nid);
    if (!key) return null;
    // The body is a structural anchor, not a recoverable subtree (capture
    // answers a body request content-free 'untracked'); hosts that need a
    // full refresh call stop() then start() on the capture.
    if (key === BODY_NID) return null;
    var target = resolveIndexedNode(key);
    if (!target) return null;
    if (pendingSubtreeRequests.has(key)) return null;

    var opts = options || {};
    var reason = typeof opts === 'string'
      ? opts
      : (opts.reason || 'truncated-region');
    var requestId = 'subtree_' + Date.now().toString(36) + '_' + nextSubtreeRequestId++;
    pendingSubtreeRequests.set(key, { requestId: requestId });
    safeSend(CONTROL.SUBTREE_REQUEST, {
      requestId: requestId,
      nid: key,
      streamSessionId: active.streamSessionId || '',
      snapshotId: active.snapshotId || 0,
      reason: reason || 'truncated-region'
    });
    return requestId;
  }

  function markLive(reason) {
    setPublicState('live', reason || 'frame');
  }

  function handleTransportStatus(status) {
    if (detached) return;
    lastTransportStatus = sanitizeTransportStatus(status);
    var before = publicState;
    var s = status && (status.state || status.status);
    if (s === 'closed') {
      setPublicState('stale', 'transport-closed');
      scheduleDisconnected('transport-closed');
    } else if (s === 'reconnecting' || s === 'error') {
      setPublicState('stale', 'transport-' + s);
    } else if (s === 'open' || s === 'connected') {
      if (viewerState === 'streaming' || lastSnapshotPayload) {
        markLive('transport-open');
      } else {
        setPublicState('connecting', 'transport-open');
      }
    } else if (s === 'connecting') {
      if (publicState !== 'live') setPublicState('connecting', 'transport-connecting');
    }
    if (before === publicState) notifyHealth();
  }

  function handleStreamState(payload) {
    var p = payload || {};
    var state = p.state || p.status;
    if (state !== 'connecting' && state !== 'live' &&
        state !== 'stale' && state !== 'disconnected') {
      return;
    }
    setPublicState(state, p.reason || 'stream-state');
  }

  /**
   * Recompute scale-to-fit from the container box and the last snapshot's
   * page size (viewportWidth || pageWidth || 1920 and viewportHeight ||
   * 1080, per dashboard.js:2834-2835), then apply the iframe geometry:
   * unscaled page-size box, letterbox offsets, top-left scale transform.
   */
  function updateScale() {
    var p = lastSnapshotPayload || {};
    scaleState = computeScale(
      p.viewportWidth || p.pageWidth || 1920,
      p.viewportHeight || 1080,
      container.clientWidth,
      container.clientHeight
    );
    iframe.style.width = scaleState.pageW + 'px';
    iframe.style.height = scaleState.pageH + 'px';
    iframe.style.left = scaleState.offsetX + 'px';
    iframe.style.top = scaleState.offsetY + 'px';
    iframe.style.transform = 'scale(' + scaleState.s + ')';
  }

  function getViewportMapping() {
    return {
      scale: {
        s: scaleState.s,
        offsetX: scaleState.offsetX,
        offsetY: scaleState.offsetY,
        pageW: scaleState.pageW,
        pageH: scaleState.pageH
      },
      viewport: {
        width: scaleState.pageW,
        height: scaleState.pageH
      },
      container: {
        width: container.clientWidth || 0,
        height: container.clientHeight || 0
      }
    };
  }

  function clearIdentityIndex() {
    nidToNode.clear();
    nodeToNid = new WeakMap();
  }

  function elementsInSubtree(root) {
    var elements = [];
    if (!root) return elements;
    if (root.nodeType === 1) elements.push(root);
    if (root.querySelectorAll) {
      var descendants = root.querySelectorAll('*');
      for (var i = 0; i < descendants.length; i++) elements.push(descendants[i]);
    }
    return elements;
  }

  function pairIdentityElements(elements, nodeIds, scope) {
    var ids = Array.isArray(nodeIds) ? nodeIds : [];
    if (elements.length !== ids.length) {
      logger.warn('[Renderer] identity sidecar mismatch', {
        scope: scope || '',
        elements: elements.length,
        nodeIds: ids.length
      });
    }
    for (var i = 0; i < elements.length && i < ids.length; i++) {
      if (ids[i] === undefined || ids[i] === null) continue;
      var nid = String(ids[i]);
      nidToNode.set(nid, elements[i]);
      nodeToNid.set(elements[i], nid);
    }
  }

  function resetIdentityIndex(targetDoc, nodeIds, bodyNid) {
    clearIdentityIndex();
    if (!targetDoc || !targetDoc.body) return;
    pairIdentityElements(
      Array.prototype.slice.call(targetDoc.body.querySelectorAll('*')),
      nodeIds,
      'snapshot'
    );
    // Reserved main-body identity (quick task 261127-u5c): body-level add ops
    // use it as their parent and body attr ops as their target. Captures older
    // than that fix send no bodyNid and index exactly as before. Sidecar
    // pairing stays authoritative: a non-conforming payload whose bodyNid
    // reuses an already paired nid never re-points that nid at the body.
    if (bodyNid !== undefined && bodyNid !== null && bodyNid !== ''
        && !nidToNode.has(String(bodyNid))) {
      nidToNode.set(String(bodyNid), targetDoc.body);
      nodeToNid.set(targetDoc.body, String(bodyNid));
    }
  }

  function resolveIndexedNode(nid) {
    if (nid === undefined || nid === null) return null;
    return nidToNode.get(String(nid)) || null;
  }

  function indexSubtree(root, nodeIds) {
    pairIdentityElements(elementsInSubtree(root), nodeIds, 'add');
  }

  function removeIndexedSubtree(root) {
    var elements = elementsInSubtree(root);
    for (var i = 0; i < elements.length; i++) {
      var nid = nodeToNid.get(elements[i]);
      if (nid) nidToNode.delete(nid);
      nodeToNid.delete(elements[i]);
    }
  }

  function cssEscapeIdent(value) {
    var input = String(value || '');
    if (win && win.CSS && typeof win.CSS.escape === 'function') {
      return win.CSS.escape(input);
    }
    return input.replace(/[^a-zA-Z0-9_-]/g, function (ch) {
      return '\\' + ch.charCodeAt(0).toString(16) + ' ';
    });
  }

  function hasDangerousStylesheetUrl(value) {
    if (!value || typeof value !== 'string') return false;
    var compact = value.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
    return compact.indexOf('javascript:') === 0
      || compact.indexOf('vbscript:') === 0
      || compact.indexOf('data:text/html') === 0;
  }

  function setScopedStyleText(styleEl, cssText) {
    styleEl.textContent = scrubCssText(String(cssText || ''));
  }

  function findStyleSourceElement(rootNode, sourceId) {
    if (!rootNode || !rootNode.querySelector) return null;
    try {
      return rootNode.querySelector('[data-ps-style-source-id="' + cssEscapeIdent(sourceId) + '"]');
    } catch (err) {
      var nodes = rootNode.querySelectorAll ? rootNode.querySelectorAll('[data-ps-style-source-id]') : [];
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i].getAttribute('data-ps-style-source-id') === String(sourceId || '')) return nodes[i];
      }
      return null;
    }
  }

  // First DIRECT child of rootNode that is an installed style source with a
  // numeric data-ps-style-order greater than order, or null (append). Children
  // without a parsable order, such as string-level snapshot tags before the
  // load-time re-install, are skipped.
  function nextStyleSourceByOrder(rootNode, order) {
    for (var child = rootNode.firstElementChild; child; child = child.nextElementSibling) {
      if (!child.hasAttribute('data-ps-style-source-id')) continue;
      var raw = child.getAttribute('data-ps-style-order');
      if (raw === null || raw === '') continue;
      var childOrder = Number(raw);
      if (isFinite(childOrder) && childOrder > order) return child;
    }
    return null;
  }

  function installOneStyleSource(targetDoc, rootNode, source) {
    var s = source || {};
    if (!targetDoc || !rootNode || !s.sourceId) return false;
    var existing = findStyleSourceElement(rootNode, s.sourceId);
    var el = null;
    if (s.href && !hasDangerousStylesheetUrl(s.href)) {
      el = targetDoc.createElement('link');
      el.setAttribute('rel', 'stylesheet');
      el.setAttribute('href', String(s.href || ''));
    } else {
      el = targetDoc.createElement('style');
      setScopedStyleText(el, s.cssText || '');
    }
    var order = typeof s.order === 'number' ? s.order : 0;
    el.setAttribute('data-ps-style-source-id', String(s.sourceId));
    el.setAttribute('data-ps-style-order', String(order));
    if (s.media) el.setAttribute('media', String(s.media));
    if (s.disabled) el.setAttribute('data-ps-style-disabled', 'true');
    // Cascade order (quick task 261202-jwf, D 1.5). Capture sends only the
    // sources that changed, so a replaced source keeps its position and a new
    // source goes before the first source in this root with a greater order.
    if (existing && existing.parentNode) {
      existing.parentNode.insertBefore(el, existing);
      existing.parentNode.removeChild(existing);
    } else {
      rootNode.insertBefore(el, nextStyleSourceByOrder(rootNode, order));
    }
    // A disabled source must not apply in the mirror -- the diagnostic
    // attribute above is not enough. Disable the sheet itself, set after
    // insertion so the StyleSheet object exists to be disabled.
    if (s.disabled) {
      try { el.disabled = true; } catch (err) { /* CSSOM disabled unsupported */ }
    }
    return true;
  }

  function installStyleSources(targetDoc, styleSources, scopeContext) {
    var sources = Array.isArray(styleSources) ? styleSources.slice() : [];
    if (!targetDoc) return false;
    var scope = scopeContext || { kind: 'document' };
    var rootNode = null;
    if (scope.kind === 'document') {
      rootNode = targetDoc.head || targetDoc.documentElement;
    } else if (scope.kind === 'shadow') {
      var host = resolveIndexedNode(scope.hostNid);
      rootNode = host && host.shadowRoot ? host.shadowRoot : null;
    } else if (scope.kind === 'frame') {
      rootNode = targetDoc.head || targetDoc.documentElement;
    }
    if (!rootNode) {
      logger.warn('[Renderer] style source scope missing', {
        scopeKind: scope.kind || '',
        reason: 'stale-style-scope'
      });
      return false;
    }
    sources.sort(function (a, b) {
      return (a && typeof a.order === 'number' ? a.order : 0)
        - (b && typeof b.order === 'number' ? b.order : 0);
    });
    for (var i = 0; i < sources.length; i++) {
      var source = sources[i] || {};
      var sourceScope = source.scope || {};
      if (sourceScope.kind !== scope.kind) continue;
      if (scope.kind === 'shadow' && String(sourceScope.hostNid || '') !== String(scope.hostNid || '')) continue;
      if (scope.kind === 'frame' && String(sourceScope.frameNid || '') !== String(scope.frameNid || '')) continue;
      installOneStyleSource(targetDoc, rootNode, source);
    }
    return true;
  }

  function rootForStyleScope(targetDoc, scope) {
    var s = scope || {};
    if (!targetDoc) return null;
    if (s.kind === 'document') return { doc: targetDoc, root: targetDoc.head || targetDoc.documentElement };
    if (s.kind === 'shadow') {
      var host = resolveIndexedNode(s.hostNid);
      if (!host || !host.shadowRoot) return null;
      return { doc: targetDoc, root: host.shadowRoot };
    }
    if (s.kind === 'frame') {
      var frameEl = resolveIndexedNode(s.frameNid);
      var frameDoc = null;
      try {
        frameDoc = frameEl && frameEl.contentDocument;
      } catch (err) {
        frameDoc = null;
      }
      if (!frameDoc || !frameDoc.head) return null;
      return { doc: frameDoc, root: frameDoc.head };
    }
    return null;
  }

  function applyStyleSource(action, sourceId, scope, source) {
    var targetDoc = iframe.contentDocument;
    var resolved = rootForStyleScope(targetDoc, scope);
    if (!resolved || !resolved.root) {
      logger.warn('[Renderer] style source scope missing', {
        sourceId: sourceId || '',
        scopeKind: scope && scope.kind ? scope.kind : '',
        reason: 'stale-style-scope'
      });
      return false;
    }
    // installOneStyleSource replaces an existing node in place (cascade order).
    return installOneStyleSource(resolved.doc, resolved.root, source || {});
  }

  function removeStyleSource(sourceId, scope) {
    var targetDoc = iframe.contentDocument;
    var resolved = rootForStyleScope(targetDoc, scope);
    if (!resolved || !resolved.root) {
      logger.warn('[Renderer] style source scope missing', {
        sourceId: sourceId || '',
        scopeKind: scope && scope.kind ? scope.kind : '',
        reason: 'stale-style-scope'
      });
      return false;
    }
    var existing = findStyleSourceElement(resolved.root, sourceId);
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    return true;
  }

  function installOneShadowRoot(targetDoc, payload) {
    var p = payload || {};
    if (!targetDoc || !p.hostNid) return false;
    if (p.mode && p.mode !== 'open') return false;
    var host = resolveIndexedNode(p.hostNid);
    if (!host) {
      logger.warn('[Renderer] shadow root host missing', { hostNid: p.hostNid || '' });
      return false;
    }
    var shadowRoot = host.shadowRoot || null;
    if (!shadowRoot) {
      if (typeof host.attachShadow !== 'function') {
        logger.warn('[Renderer] shadow root unsupported', { hostNid: p.hostNid || '' });
        return false;
      }
      try {
        shadowRoot = host.attachShadow({ mode: 'open' });
      } catch (err) {
        logger.warn('[Renderer] shadow root attach failed', {
          hostNid: p.hostNid || '',
          error: err && err.message ? err.message : String(err)
        });
        return false;
      }
    }

    removeIndexedSubtree(shadowRoot);
    while (shadowRoot.firstChild) shadowRoot.removeChild(shadowRoot.firstChild);

    var tpl = targetDoc.createElement('template');
    tpl.innerHTML = p.html || '';
    restoreParserSafePlaceholders(tpl.content);
    sanitizeFragment(tpl.content, sanitizeCounters, logger);
    shadowRoot.appendChild(targetDoc.importNode(tpl.content, true));
    installStyleSources(targetDoc, p.styleSources || [], { kind: 'shadow', hostNid: p.hostNid });
    pairIdentityElements(
      Array.prototype.slice.call(shadowRoot.querySelectorAll('*')),
      p.nodeIds || [],
      'shadow'
    );
    return true;
  }

  function installShadowRoots(targetDoc, shadowRoots) {
    if (!Array.isArray(shadowRoots)) return;
    for (var i = 0; i < shadowRoots.length; i++) {
      installOneShadowRoot(targetDoc, shadowRoots[i]);
    }
  }

  function setFrameLoadHandler(frameEl, handler) {
    if (!frameEl || typeof frameEl.addEventListener !== 'function') return;
    var existing = frameLoadHandlers.get(frameEl);
    if (existing && typeof frameEl.removeEventListener === 'function') {
      frameEl.removeEventListener('load', existing);
    }
    frameEl.addEventListener('load', handler);
    frameLoadHandlers.set(frameEl, handler);
  }

  function indexFrameDocument(frameEl, framePayload) {
    var p = framePayload || {};
    try {
      var frameDoc = frameEl && frameEl.contentDocument;
      if (!frameDoc || !frameDoc.documentElement || !frameDoc.body) return false;
      removeIndexedSubtree(frameDoc.documentElement);
      // Parser-safe restore before the scrub and pairing. This also runs from
      // the frame load handler; repeating it is harmless.
      restoreParserSafePlaceholders(frameDoc.body, { filterUrl: restoreUrlFilter });
      sanitizeFragment(frameDoc.body, sanitizeCounters, logger);
      if (p.htmlNid) {
        nidToNode.set(String(p.htmlNid), frameDoc.documentElement);
        nodeToNid.set(frameDoc.documentElement, String(p.htmlNid));
      }
      if (p.bodyNid) {
        nidToNode.set(String(p.bodyNid), frameDoc.body);
        nodeToNid.set(frameDoc.body, String(p.bodyNid));
      }
      installStyleSources(frameDoc, p.styleSources || [], { kind: 'frame', frameNid: p.frameNid });
      pairIdentityElements(
        Array.prototype.slice.call(frameDoc.body.querySelectorAll('*')),
        p.nodeIds || [],
        'frame'
      );
      installShadowRoots(frameDoc, p.shadowRoots || []);
      installFrames(frameDoc, p.frames || []);
      return true;
    } catch (err) {
      logger.warn('[Renderer] frame document index failed', {
        frameNid: p.frameNid || ''
      });
      return false;
    }
  }

  function installOneFrame(targetDoc, framePayload) {
    var p = framePayload || {};
    if (!targetDoc || !p.frameNid) return false;
    var frameEl = resolveIndexedNode(p.frameNid);
    if (!frameEl) {
      logger.warn('[Renderer] frame host missing', { frameNid: p.frameNid || '' });
      return false;
    }
    if (!frameEl.tagName || String(frameEl.tagName).toLowerCase() !== 'iframe') {
      logger.warn('[Renderer] frame host is not iframe', { frameNid: p.frameNid || '' });
      return false;
    }

    frameEl.removeAttribute('src');
    frameEl.setAttribute('sandbox', 'allow-same-origin');

    if (p.kind === 'same-origin') {
      setFrameLoadHandler(frameEl, function() {
        indexFrameDocument(frameEl, p);
      });
      frameEl.setAttribute('srcdoc', buildSnapshotHtml(p));
      indexFrameDocument(frameEl, p);
      return true;
    }

    if (p.kind === 'cross-origin') {
      setFrameLoadHandler(frameEl, function() {
        try {
          var placeholderDoc = frameEl.contentDocument;
          if (placeholderDoc && placeholderDoc.body) {
            sanitizeFragment(placeholderDoc.body, sanitizeCounters, logger);
          }
        } catch (err) {
          logger.warn('[Renderer] frame placeholder sanitize failed', {
            frameNid: p.frameNid || ''
          });
        }
      });
      frameEl.setAttribute('srcdoc', buildFramePlaceholderHtml(p));
      return true;
    }

    logger.warn('[Renderer] frame kind unsupported', {
      frameNid: p.frameNid || '',
      kind: p.kind || ''
    });
    return false;
  }

  function installFrames(targetDoc, frames) {
    if (!Array.isArray(frames)) return;
    for (var i = 0; i < frames.length; i++) {
      installOneFrame(targetDoc, frames[i]);
    }
  }

  function hostRectForElement(el) {
    var rect = el.getBoundingClientRect();
    return mapRectToHost(
      { x: rect.left, y: rect.top, w: rect.width, h: rect.height },
      scaleState
    );
  }

  /**
   * Resolve a captured node id to a host-document overlay rect. Reads the
   * mirror contentDocument FRESH per call (never cached -- re-snapshots
   * replace the document). Client rects inside the iframe are already
   * viewport-relative and unaffected by the host-side CSS transform
   * (02-RESEARCH Pattern 5), so mapRectToHost applies scale + offsets.
   * @param {number|string} nid
   * @returns {?{top: number, left: number, width: number, height: number}}
   */
  function resolveNidRect(nid) {
    try {
      var el = resolveIndexedNode(nid);
      if (!el) return null;
      return hostRectForElement(el);
    } catch (err) {
      // Containment: a malformed nid (selector syntax) or a torn-down
      // mirror must never break the overlay kind loop.
      logger.warn('[Renderer] nid rect resolution failed', nid, err);
      return null;
    }
  }

  function resolveNode(nid) {
    if (nid === undefined || nid === null) return null;
    var key = String(nid);
    try {
      var el = resolveIndexedNode(key);
      if (!el) return null;
      var rect = hostRectForElement(el);
      return {
        nid: key,
        exists: true,
        rect: {
          top: rect.top,
          left: rect.left,
          width: rect.width,
          height: rect.height
        },
        streamSessionId: active.streamSessionId || '',
        snapshotId: active.snapshotId || 0
      };
    } catch (err) {
      logger.warn('[Renderer] node resolution failed', key, err);
      return null;
    }
  }

  function ensureNodeHighlight() {
    if (nodeHighlightEl && nodeHighlightEl.parentNode === overlays.layer) {
      return nodeHighlightEl;
    }
    nodeHighlightEl = doc.createElement('div');
    nodeHighlightEl.className = 'ps-node-highlight';
    nodeHighlightEl.setAttribute('aria-hidden', 'true');
    nodeHighlightEl.style.zIndex = '15';
    nodeHighlightEl.style.display = 'none';
    overlays.layer.appendChild(nodeHighlightEl);
    return nodeHighlightEl;
  }

  function clearHighlight() {
    if (!nodeHighlightEl) return;
    nodeHighlightEl.hidden = true;
    nodeHighlightEl.style.display = 'none';
    nodeHighlightEl.textContent = '';
  }

  function highlightNode(nid, options) {
    var resolved = resolveNode(nid);
    if (!resolved) return false;
    var el = ensureNodeHighlight();
    var rect = resolved.rect;
    el.hidden = false;
    el.style.top = rect.top + 'px';
    el.style.left = rect.left + 'px';
    el.style.width = rect.width + 'px';
    el.style.height = rect.height + 'px';
    el.style.display = 'block';
    el.textContent = '';
    var opts = options || {};
    if (opts.label !== undefined && opts.label !== null && String(opts.label) !== '') {
      var label = doc.createElement('div');
      label.className = 'ps-node-highlight-label';
      label.textContent = String(opts.label);
      el.appendChild(label);
    }
    return true;
  }

  /**
   * STREAM.SNAPSHOT handler (dashboard.js:2723-2829). Snapshots are NEVER
   * staleness-checked -- they DEFINE the new identity (2742-2756). Missing
   * html keeps the last good frame (no state change; logger only -- the
   * reference's error-state UI is FSB chrome). Sequence: adopt identity ->
   * reset generation state (counters + latch, 200-204) -> reset overlays
   * (2762-2764) -> store scroll (2758-2759) -> write srcdoc; the creation-
   * time load listener (above) then runs scale, initial scrollTo, marks
   * streaming, and un-hides the iframe.
   * @param {Object} payload
   */
  function handleSnapshot(payload) {
    var p = payload || {};
    // Accept either a bare SnapshotPayload (the dispatch() path passes
    // payload directly) or a full { type, payload } message envelope (the
    // host-driven handleSnapshot entry point on the returned handle). Unwrap
    // the envelope so both call shapes resolve the same payload.
    if (typeof p.html !== 'string' && p.payload && typeof p.payload === 'object') {
      p = p.payload;
    }
    if (typeof p.html !== 'string') {
      logger.error('[Renderer] snapshot missing html');
      return;
    }
    active.streamSessionId = p.streamSessionId || '';
    active.snapshotId = p.snapshotId || 0;
    counters.staleMisses = 0;
    counters.applyFailures = 0;
    resyncPending = false; // the latch's ONLY release site
    pendingSubtreeRequests.clear();
    lastSnapshotAt = Date.now();
    overlays.resetOverlays();
    clearHighlight();
    lastScroll.x = p.scrollX || 0;
    lastScroll.y = p.scrollY || 0;
    lastSnapshotPayload = p;
    clearIdentityIndex();
    mediaFirstBind.clear(); // new identity: re-bind media baseline on next load
    // Phase 14 (Pattern 2 -- teardown on new identity / Pitfall 2 -- object-URL
    // leak): a new stream identity tears down EVERY live adaptive player before
    // the new mirror document replaces the prior child elements, revoking parent-
    // realm object URLs and freeing buffers so a re-snapshot never orphans a
    // player bound to a now-dead element. It also invalidates any stored page hint
    // and the per-element bound set (a prior page's manifest must never bind a new
    // page's element).
    mediaPlayer.destroyAll();
    pendingHints.clear();
    hintBoundNids.clear();
    // PRE-WRITE FETCH GATE (MSEC-01, THE timing rule -- 12-RESEARCH Pitfall 1):
    // rewrite blocked <img> assets to the dimensioned blocked-origin
    // placeholder and apply the ASST-03 currentSrc pin at the STRING layer,
    // BEFORE buildSnapshotHtml assembles the srcdoc, so a real browser's
    // parser never sees a blocked URL and never issues the GET. Operates on a
    // shallow payload copy (the wire payload object stays intact for the
    // post-parse scrub's nodeIds/styleSources re-read). This rewrites typed
    // values we are emitting -- NOT a scrub-then-reparse of sanitized HTML
    // (snapshot.js header lines 14-19 invariant preserved). The post-parse
    // DOM gate below is defense-in-depth for diffs/robustness.
    var gatedPayload = Object.assign({}, p, {
      html: gateSnapshotAssets(p.html, gateAsset)
    });
    iframe.srcdoc = buildSnapshotHtml(gatedPayload);
    markLive('snapshot');
  }

  /**
   * STREAM.MUTATIONS handler (dashboard.js:3209-3356). Gated on streaming
   * (mutations before the first load are dropped -- Pitfall 4 parity; the
   * resync path self-heals any resulting drift) AND stream identity. The
   * contentDocument is read FRESH per call (never cached); the last known
   * scroll is re-applied exactly ONCE per batch (3340-3342), never per op.
   * @param {Object} payload
   */
  function handleMutations(payload) {
    if (viewerState !== 'streaming') return;
    if (!isCurrentStream(payload, active)) return;
    lastMutationAt = Date.now();
    var cd = iframe.contentDocument;
    applyMutations(cd, payload.mutations, counters, {
      logger: logger,
      requestResync: requestResync,
      sanitizeCounters: sanitizeCounters,
      identity: {
        resolve: resolveIndexedNode,
        indexSubtree: indexSubtree,
        removeSubtree: removeIndexedSubtree,
        installShadowRoot: function(hostNid, payload) {
          var opPayload = Object.assign({}, payload || {}, { hostNid: hostNid });
          installOneShadowRoot(cd, opPayload);
        },
        installFrames: function(frames) {
          installFrames(cd, frames || []);
        },
        applyStyleSource: applyStyleSource,
        removeStyleSource: removeStyleSource,
        // Phase 12 (MSEC-01) pre-write asset gate hooks for the diff applier:
        // ADD template content is gated as an inert fragment; ATTR src/poster
        // is gated per-URL before setAttribute.
        gateFragmentAssets: gateFragmentAssets,
        gateAssetUrl: gateAsset
      }
    });
    if (!resyncPending) markLive('mutations');
    try {
      iframe.contentWindow.scrollTo(lastScroll.x, lastScroll.y);
    } catch (e) { /* ignore: scroll maintenance is best-effort */ }
  }

  function handleSubtreeResponse(payload) {
    var p = payload || {};
    if (!isCurrentStream(p, active)) {
      clearSubtreeLatch(p);
      return;
    }
    if (!clearSubtreeLatch(p)) return;
    if (p.status !== 'ok') return;

    var target = resolveIndexedNode(p.nid);
    if (!target || !target.parentNode || typeof target.getAttribute !== 'function') return;
    if (target.getAttribute('data-phantomstream-truncated') !== 'true') return;
    var targetDoc = target.ownerDocument || iframe.contentDocument;
    if (!targetDoc || !targetDoc.createElement) return;

    var tpl = targetDoc.createElement('template');
    tpl.innerHTML = p.html || '';
    restoreParserSafePlaceholders(tpl.content);
    sanitizeFragment(tpl.content, sanitizeCounters, logger);
    // PRE-WRITE FETCH GATE (MSEC-01): template content is inert (no fetch), so
    // gating here -- before importNode -- is pre-write and safe.
    gateFragmentAssets(tpl.content);
    var newNode = tpl.content.firstElementChild;
    if (!newNode) {
      logger.warn('[Renderer] subtree response dropped: html parsed to no element', {
        nid: p.nid || ''
      });
      return;
    }
    var imported = targetDoc.importNode(newNode, true);
    removeIndexedSubtree(target);
    target.parentNode.replaceChild(imported, target);
    indexSubtree(imported, p.nodeIds || []);
    installShadowRoots(targetDoc, p.shadowRoots || []);
    installFrames(targetDoc, p.frames || []);
    lastMutationAt = Date.now();
    markLive('subtree');
  }

  /**
   * STREAM.SCROLL handler (dashboard.js:3358-3372). Store FIRST so the
   * post-mutation re-apply always uses the freshest captured position,
   * then follow with a smooth scroll only while streaming (read-only
   * follow this phase, D-14/D-15).
   * @param {Object} payload
   */
  function handleScroll(payload) {
    if (!isCurrentStream(payload, active)) return;
    lastScroll.x = (payload && payload.scrollX) || 0;
    lastScroll.y = (payload && payload.scrollY) || 0;
    if (viewerState !== 'streaming') return;
    markLive('scroll');
    try {
      iframe.contentWindow.scrollTo({
        left: lastScroll.x,
        top: lastScroll.y,
        behavior: 'smooth'
      });
    } catch (e) { /* ignore: smooth follow is best-effort */ }
  }

  /**
   * STREAM.OVERLAY handler: streaming + identity gate, then registry
   * dispatch with the current scale state and the nid rect resolver.
   * @param {Object} payload
   */
  function handleOverlay(payload) {
    if (viewerState !== 'streaming') return;
    if (!isCurrentStream(payload, active)) return;
    overlays.handleOverlayMessage(payload, {
      scale: scaleState,
      resolveNidRect: resolveNidRect
    });
    markLive('overlay');
  }

  /**
   * STREAM.DIALOG handler: streaming gate + TOP-LEVEL identity check only.
   * Capture nests stream identity inside payload.dialog, so this check
   * finds no top-level identity and effectively always accepts -- the
   * ported reference quirk (Pitfall 8), kept deliberately and ledgered in
   * plan 02-04. Loopback has a single stream; revisit at Phase 4.
   * @param {Object} payload
   */
  function handleDialog(payload) {
    if (viewerState !== 'streaming') return;
    if (!isCurrentStream(payload, active)) return;
    overlays.handleDialogMessage(payload);
    markLive('dialog');
  }

  // --- Phase 13 media driver (MEDIA-01/05): the in-iframe <video>/<audio> is
  // inert (no allow-scripts); the PARENT realm is the only tier that can drive
  // it cross-realm. handleMedia resolves the nid, runs the pure reconciler, and
  // applies the action by calling methods on the in-iframe element. The element
  // is NEVER scripted; affordances live in the parent-realm overlay layer. ---

  /** Invoke a host hook in containment -> logger, never rethrow (T-13-12). */
  function safeInvokeMediaHook(fn, nid) {
    if (typeof fn !== 'function') return;
    try {
      fn(nid);
    } catch (err) {
      logger.error('[Renderer] onMediaBlocked hook failed', err);
    }
  }

  /**
   * Show the blocked-play affordance over the element rect and arm its onActivate
   * to re-issue play() (user-gesture-backed, so autoplay policy permits it). On
   * a successful re-play the affordance hides. Never wedges the mirror.
   * @param {Element} el
   * @param {number|string} nid
   */
  function showBlockedPlayAffordance(el, nid) {
    overlays.show('media-blocked', {
      nid: nid,
      onActivate: function () {
        try {
          var p = el.play();
          if (p !== undefined && typeof p.then === 'function') {
            p.then(function () { overlays.show('media-blocked', null); })
             .catch(function () { /* still blocked: keep the affordance up */ });
          } else {
            overlays.show('media-blocked', null);
          }
        } catch (e) { /* contained: a re-play failure keeps the affordance */ }
      }
    }, { anchorRect: resolveNidRect(nid) });
  }

  /**
   * Ensure the element is playing under autoplay policy. Sets muted=true before
   * the first programmatic play (muted autoplay is always allowed), then guards
   * play()'s return: jsdom (and very old browsers) return undefined, so the
   * `if (p !== undefined && typeof p.catch === 'function')` guard avoids a
   * TypeError; a NotAllowedError rejection shows the blocked-play affordance and
   * invokes onMediaBlocked(nid). Any other rejection falls through to the
   * Phase 12 load-error path (no affordance). (13-RESEARCH Example 4.)
   * @param {Element} el
   * @param {number|string} nid
   */
  function ensurePlaying(el, nid) {
    if (!el.paused) return;
    try { el.muted = true; } catch (e) { /* muted-autoplay default best-effort */ }
    var p;
    try {
      p = el.play();
    } catch (e) {
      return; // a synchronous play() throw is contained (never wedges)
    }
    if (p !== undefined && typeof p.catch === 'function') {
      p.catch(function (err) {
        if (err && err.name === 'NotAllowedError') {
          showBlockedPlayAffordance(el, nid);
          safeInvokeMediaHook(onMediaBlocked, nid);
        }
        // Any other rejection: defer to the Phase 12 load-error placeholder.
      });
    }
  }

  /**
   * Apply one reconciler action to the in-iframe element from the parent realm.
   * Driver guards (13-RESEARCH Example 4 + Pitfalls 4/6): hold while
   * element.seeking; only seek when readyState >= HAVE_METADATA (1); rejoin-edge
   * reads seekable.end only when seekable.length > 0 (else holds). All element
   * mutations are try/caught so one failure never wedges the mirror.
   * @param {Element} el
   * @param {{action: string, toTime?: number, rate?: number, revertRate?: number}} action
   * @param {number|string} nid
   */
  function applyMediaAction(el, action, nid) {
    if (!action || typeof action.action !== 'string') return;
    // Pitfall 6 driver guard: never apply a new seek while a seek is in flight.
    if (el.seeking) {
      // Still allow pause to flow even mid-seek; a new seek is the only thing held.
      if (action.action === 'pause') { try { el.pause(); } catch (e) {} }
      return;
    }
    switch (action.action) {
      case 'pause':
        try { el.pause(); } catch (e) { /* contained */ }
        break;
      case 'seek':
      case 'rejoin-edge': {
        var target;
        if (action.action === 'rejoin-edge') {
          // Live rejoin: seekable.end only when the range is non-empty (Pitfall 4).
          target = (el.seekable && el.seekable.length > 0)
            ? el.seekable.end(el.seekable.length - 1)
            : null;
        } else {
          target = action.toTime;
        }
        if (target != null && el.readyState >= 1 /* HAVE_METADATA */) {
          try { el.currentTime = target; } catch (e) { /* contained */ }
        }
        ensurePlaying(el, nid);
        break;
      }
      case 'nudge':
        try { el.playbackRate = action.rate; } catch (e) { /* contained */ }
        ensurePlaying(el, nid);
        break;
      case 'hold':
        // Restore the true rate if a nudge was active and drifted the rate.
        if (action.revertRate != null && el.playbackRate !== action.revertRate) {
          try { el.playbackRate = action.revertRate; } catch (e) { /* contained */ }
        }
        ensurePlaying(el, nid);
        break;
      default:
        break;
    }
  }

  /**
   * STREAM.MEDIA handler (MEDIA-01/05, MWIRE-01): the side-channel twin of
   * handleScroll/handleOverlay. Streaming + identity gate, then resolve the nid,
   * run the pure reconciler over the element's observed state, and drive the
   * in-iframe element cross-realm. After ensurePlaying, evaluate the unmute
   * trigger. In mediaMode 'poster'/'off' no source is bound and no driver runs
   * (the Task 1 string/fragment gate already neutralized the source) and no
   * affordance is surfaced. A viewer without this case (the dispatch default)
   * silently ignores the message (backward-compat).
   * @param {Object} payload
   */
  function handleMedia(payload) {
    if (viewerState !== 'streaming') return;
    if (!isCurrentStream(payload, active)) return;
    // poster/off: the source is neutralized at the gate; never drive playback or
    // surface a playback affordance (13-UI-SPEC State C: poster is a still frame).
    if (mediaMode !== 'reference') {
      // State C wire (13-UI-REVIEW Fix 1 -- the dead-code BLOCKER): in POSTER mode
      // a media element whose gated `poster` did NOT survive renders as an
      // unexplained blank, so drive the registered-but-never-shown media-poster
      // caption: show it IFF the element has no surviving poster, else hide it
      // (the poster image is the explanation). 'off' mode renders nothing.
      if (mediaMode === 'poster') {
        var posterNid = payload && payload.nid;
        var posterEl = resolveIndexedNode(posterNid);
        var hasPoster = !!(posterEl && posterEl.getAttribute && posterEl.getAttribute('poster'));
        if (posterEl && !hasPoster) {
          overlays.show('media-poster', { nid: posterNid }, { anchorRect: resolveNidRect(posterNid) });
        } else {
          overlays.show('media-poster', null);
        }
      }
      markLive('media');
      return;
    }
    var nid = payload && payload.nid;
    var el = resolveIndexedNode(nid);
    if (!el || typeof el.play !== 'function') return;

    // Phase 14 (MADPT-02 page correlation): an MSE-opaque element (no resolvable
    // source) that starts is the consumer for the most-recent stored page hint.
    // Consume at most once per element per generation, then let the player +
    // reconciler own it (the source-less element otherwise plays nothing).
    maybeConsumePageHint(el, nid);

    var localState = {
      currentTime: el.currentTime,
      paused: !!el.paused,
      playbackRate: el.playbackRate,
      seeking: !!el.seeking,
      readyState: el.readyState
    };
    var action = reconcileMediaDrift(localState, payload, Date.now(), mediaReconcileConfig);
    applyMediaAction(el, action, nid);
    evaluateUnmuteTrigger(el, payload, nid);
    markLive('media');
  }

  /**
   * Is this media element MSE-opaque / source-less -- i.e. it resolves to no
   * playable source the viewer can reference (no `src` attribute survived the
   * gate, no current child <source src>, and an empty currentSrc)? Such an
   * element is the candidate consumer for a page-scope adaptive hint (an
   * adaptive manifest never appears as a plain element src). All reads are
   * guarded so a hostile/odd element never wedges the media path.
   * @param {Element} el
   * @returns {boolean}
   */
  function mediaElementHasNoSource(el) {
    try {
      if (el.getAttribute && el.getAttribute('src')) return false;
      if (el.currentSrc) return false;
      if (typeof el.querySelector === 'function') {
        var sourced = el.querySelector('source[src]');
        if (sourced) return false;
      }
      return true;
    } catch (e) {
      return false; // unknowable -> do not consume (conservative)
    }
  }

  /**
   * Consume the most-recent stored page hint for an MSE-opaque element on play
   * (14-RESEARCH page-level correlation). Idempotent per nid per generation: an
   * element binds at most one page hint, and only when it is source-less. The
   * stored hint is removed once bound so a single page hint maps to a single
   * consumer. No-op when the element already has a source or no hint is pending.
   * @param {Element} el
   * @param {number|string} nid
   */
  function maybeConsumePageHint(el, nid) {
    if (pendingHints.size === 0) return;
    var key = String(nid);
    if (hintBoundNids.has(key)) return;
    if (!mediaElementHasNoSource(el)) return;
    // Most-recent-wins per kind: prefer 'hls' (the optional lazy path needs no
    // host player), else 'dash' (host playerFactory only). Either is correct;
    // pick the most-recently stored across kinds.
    var chosen = null;
    pendingHints.forEach(function (hint) {
      if (!chosen || hint.storedAt >= chosen.storedAt) chosen = hint;
    });
    if (!chosen) return;
    pendingHints.delete(chosen.kind);
    hintBoundNids.add(key);
    bindAdaptiveHint(el, key, chosen.manifestUrl, chosen.kind, chosen.contentType);
  }

  /**
   * Bind an adaptive manifest to an in-iframe element through the parent-realm
   * player. The manifestUrl was already re-gated by handleMediaHint before it
   * reached pendingHints (page scope) or before an element-scope bind; the
   * player re-gates a third time internally (defense in depth). attach() is
   * fire-and-forget (the native/factory/dash branches are synchronous; the lazy-
   * hls branch returns a promise the player self-contains) and never throws.
   * @param {Element} el
   * @param {number|string} nid
   * @param {string} manifestUrl
   * @param {'hls'|'dash'} kind
   * @param {?string} contentType
   */
  function bindAdaptiveHint(el, nid, manifestUrl, kind, contentType) {
    try {
      mediaPlayer.attach(el, manifestUrl, { nid: String(nid), kind: kind, contentType: contentType });
    } catch (e) {
      // attach() is contained internally, but guard the call site too so a
      // correlation bug never wedges the media dispatch.
      logger.warn('[Renderer] adaptive hint bind failed', { nid: String(nid) });
    }
  }

  /**
   * STREAM.MEDIA_HINT handler (MADPT-02 consumption): the adapter-originated
   * adaptive-manifest discovery op (a structural twin of STREAM.MEDIA; old
   * viewers ignore it via the dispatch default). Flow (14-RESEARCH hint-
   * consumption spec):
   *   1. streaming + identity gate (isCurrentStream) -- drop a stale/late hint
   *      from a prior page so it can never bind the wrong media (T-14-11).
   *   2. poster/off mode binds no adaptive player at all (no player surface).
   *   3. RE-GATE manifestUrl through gateAsset(url,'media') BEFORE any use -- the
   *      hint is attacker-influenced; a blocked origin degrades to poster and is
   *      NEVER fetched (T-14-10 / V12 SSRF defense in depth).
   *   4. element scope (payload.nid set, element resolves & is MSE-opaque) ->
   *      bind immediately via the player; page scope -> store most-recent-wins
   *      per kind for an opaque element to consume on play.
   * @param {Object} payload MediaHintPayload
   */
  function handleMediaHint(payload) {
    if (viewerState !== 'streaming') return;
    if (!isCurrentStream(payload, active)) return;
    // WR-03: an empty-identity hint bypasses isCurrentStream (the backward-compat
    // clause accepts any message with no identity). Before the first identity-
    // bearing snapshot establishes a generation (active.streamSessionId === ''),
    // such a hint could out-race the snapshot that defines its generation and be
    // consumed by an element it was never meant for. Do NOT accept a hint until a
    // current stream identity exists: drop an empty-identity hint that arrives in
    // the pre-snapshot window. Once a generation exists, isCurrentStream governs.
    if ((!payload || !payload.streamSessionId) && !active.streamSessionId) return;
    // Poster/off mode: no adaptive player surface (the source is neutralized at
    // the gate and poster is a still frame -- 13-UI-SPEC State C). Drop hints.
    if (mediaMode !== 'reference') { markLive('media'); return; }
    var p = payload || {};
    var manifestUrl = p.manifestUrl;
    if (!manifestUrl || typeof manifestUrl !== 'string') { markLive('media'); return; }
    var nid = (p.nid != null) ? p.nid : null;
    // RE-GATE at the viewer (defense in depth): a blocked manifest origin must
    // never be fetched -> degrade to poster instead.
    if (!gateAsset(manifestUrl, 'media').allow) {
      mediaPlayer.degrade(nid != null ? String(nid) : null, 'no-manifest');
      markLive('media');
      return;
    }
    var kind = (p.kind === 'hls' || p.kind === 'dash') ? p.kind : null;
    var scope = (p.scope === 'element') ? 'element' : (p.scope === 'page' ? 'page' : (nid != null ? 'element' : 'page'));
    if (scope === 'element' && nid != null) {
      var el = resolveIndexedNode(nid);
      // Element-scope: bind immediately when the element resolves and is MSE-
      // opaque (no resolvable source). A correlated element that already has a
      // playable source is left to the Phase 13 progressive path.
      if (el && typeof el.play === 'function' && mediaElementHasNoSource(el)) {
        hintBoundNids.add(String(nid));
        bindAdaptiveHint(el, nid, manifestUrl, kind, p.contentType);
      } else {
        // WR-05: the named element cannot take the adaptive stream -- either the
        // nid does not resolve (stale / wrong generation) or it resolves but is
        // not MSE-opaque (a resolved-but-sourced element stays with the
        // progressive path). Surface ONE concise diagnostic so a dropped hint is
        // observable instead of indistinguishable from "successfully handled".
        // Never throws (logger is advisory); the never-break contract holds.
        logger.warn('[Renderer] element-scope media hint dropped (unresolved or non-opaque nid)', {
          nid: String(nid),
          reason: el ? 'not-opaque' : 'unresolved'
        });
      }
      markLive('media');
      return;
    }
    // Page scope (nid omitted): store most-recent-wins per kind; consumed when an
    // MSE-opaque element next plays (handleMedia -> maybeConsumePageHint).
    pendingHints.set(kind || 'hls', {
      manifestUrl: manifestUrl,
      kind: kind || 'hls',
      contentType: p.contentType,
      storedAt: Date.now()
    });
    markLive('media');
  }

  /**
   * Unmute trigger (MEDIA-05, 13-UI-SPEC State B): after the muted-default play,
   * when the in-iframe element is muted but the source reports unmuted
   * (payload.muted === false) in mediaMode 'reference', SHOW the media-unmute
   * affordance; activating it sets muted=false + restores volume and hides the
   * affordance. When the source is still muted (or no muted field), hide/skip
   * the affordance (the null-payload contract).
   * @param {Element} el
   * @param {Object} payload
   * @param {number|string} nid
   */
  function evaluateUnmuteTrigger(el, payload, nid) {
    var sourceUnmuted = payload && payload.muted === false;
    if (el.muted === true && sourceUnmuted) {
      var vol = (payload && typeof payload.volume === 'number') ? payload.volume : null;
      overlays.show('media-unmute', {
        nid: nid,
        onActivate: function () {
          try { el.muted = false; } catch (e) { /* contained */ }
          if (vol != null) { try { el.volume = vol; } catch (e2) { /* contained */ } }
          overlays.show('media-unmute', null); // hide after activation
        }
      }, { anchorRect: resolveNidRect(nid) });
    } else {
      // Source muted / field absent / element already unmuted -> hide.
      overlays.show('media-unmute', null);
    }
  }

  /**
   * Apply the snapshot media[] baseline (Plan 02) once per element, on first
   * bind only (Pitfall 7: the baseline is the INITIAL desired state; after this,
   * live STREAM.MEDIA hands control to the reconciler so a re-snapshot never
   * jumps playback back). Each entry is nid-addressed; the seek is readyState-
   * gated (>= HAVE_METADATA) and contained. No-op in poster/off mode (the source
   * is neutralized; nothing plays). All element mutations are best-effort.
   * @param {Array<Object>} baseline payload.media (absent on media-free pages)
   */
  function applyMediaBaseline(baseline) {
    if (mediaMode !== 'reference') return;
    if (!Array.isArray(baseline) || baseline.length === 0) return;
    for (var i = 0; i < baseline.length; i++) {
      var entry = baseline[i];
      if (!entry || entry.nid == null) continue;
      var key = String(entry.nid);
      if (mediaFirstBind.has(key)) continue; // already bound -> reconciler owns it
      var el = resolveIndexedNode(key);
      if (!el || typeof el.play !== 'function') continue;
      mediaFirstBind.add(key);
      try {
        // Initial currentTime only when ready (live entries carry no duration).
        if (typeof entry.currentTime === 'number' && el.readyState >= 1) {
          el.currentTime = entry.currentTime;
        }
        if (typeof entry.playbackRate === 'number') el.playbackRate = entry.playbackRate;
        if (entry.paused === false) {
          ensurePlaying(el, key);
        }
      } catch (e) {
        logger.warn('[Renderer] media baseline apply failed', { nid: key });
      }
    }
  }

  /**
   * Transport message dispatch. The whole handler is containment-wrapped:
   * one malformed message routes to the logger and never kills the
   * subscription. Unknown types (STREAM.READY, STREAM.STATE, ...) are
   * ignored silently (forward-compatible).
   * @param {string} type
   * @param {Object} payload
   */
  function dispatch(type, payload) {
    if (detached) return;
    incrementCounter(receivedByType, type);
    lastFrameAt = Date.now();
    try {
      switch (type) {
        case STREAM.SNAPSHOT:
          handleSnapshot(payload);
          break;
        case STREAM.MUTATIONS:
          handleMutations(payload);
          break;
        case STREAM.SUBTREE_RESPONSE:
          handleSubtreeResponse(payload);
          break;
        case STREAM.SCROLL:
          handleScroll(payload);
          break;
        case STREAM.OVERLAY:
          handleOverlay(payload);
          break;
        case STREAM.DIALOG:
          handleDialog(payload);
          break;
        case STREAM.MEDIA:
          handleMedia(payload);
          break;
        case STREAM.MEDIA_HINT:
          handleMediaHint(payload);
          break;
        case STREAM.STATE:
          handleStreamState(payload);
          break;
        default:
          break;
      }
    } catch (err) {
      logger.error('[Renderer] message handler failed', type, err);
    }
    notifyHealth();
  }

  var unsubscribe = transport.onMessage(dispatch);
  var unsubscribeStatus = null;
  if (typeof transport.onStatus === 'function') {
    unsubscribeStatus = transport.onStatus(handleTransportStatus);
  }

  // --- Resize wiring (dashboard.js:3194-3207): window resize listener
  // plus a typeof-guarded ResizeObserver on the container (jsdom lacks
  // ResizeObserver -- Pitfall 5; the reference keeps both). Both gated on
  // streaming so the waiting placeholder never triggers geometry writes. ---
  function onWindowResize() {
    if (viewerState === 'streaming') updateScale();
  }
  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('resize', onWindowResize);
  }
  var resizeObserver = null;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(function () {
      if (viewerState === 'streaming') updateScale();
    });
    resizeObserver.observe(container);
  }

  /**
   * Unsubscribe from the transport, remove resize listeners, disconnect
   * the ResizeObserver, and remove the viewer root from the container.
   * Idempotent (02-RESEARCH Open Question 3 recommendation).
   */
  function detach() {
    if (detached) return;
    detached = true;
    try {
      if (typeof unsubscribe === 'function') unsubscribe();
    } catch (err) {
      logger.error('[Renderer] transport unsubscribe failed', err);
    }
    try {
      if (typeof unsubscribeStatus === 'function') unsubscribeStatus();
    } catch (err) {
      logger.error('[Renderer] transport status unsubscribe failed', err);
    }
    clearDisconnectTimer();
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('resize', onWindowResize);
    }
    if (resizeObserver) {
      try {
        resizeObserver.disconnect();
      } catch (err) { /* observer already torn down */ }
      resizeObserver = null;
    }
    if (root.parentNode) root.parentNode.removeChild(root);
  }

  /**
   * detach() plus state/overlay reset. Idempotent; safe after detach().
   */
  function destroy() {
    detach();
    if (destroyed) return;
    destroyed = true;
    overlays.resetOverlays();
    clearHighlight();
    nodeHighlightEl = null;
    clearIdentityIndex();
    frameLoadHandlers = new WeakMap();
    lastSnapshotPayload = null;
    active.streamSessionId = '';
    active.snapshotId = 0;
    counters.staleMisses = 0;
    counters.applyFailures = 0;
    // The ONLY sanitize-counter reset site (per-session lifecycle --
    // see the declaration comment; handleSnapshot never resets these).
    sanitizeCounters.strippedHandlers = 0;
    sanitizeCounters.blockedUrls = 0;
    sanitizeCounters.droppedSubtrees = 0;
    sanitizeCounters.cssScrubs = 0;
    resyncPending = false;
    pendingSubtreeRequests.clear();
    receivedByType = {};
    sentByType = {};
    lastFrameAt = 0;
    lastSnapshotAt = 0;
    lastMutationAt = 0;
    lastTransportStatus = {};
    stateListeners.clear();
    healthListeners.clear();
    loadedListeners.clear();
    viewerState = 'waiting';
  }

  /**
   * Register a custom overlay kind (delegates to the overlays registry --
   * the host-facing extension seam, D-10). Viewer state/health events live
   * on on(); semantic node addressing lives on resolveNode/highlightNode.
   * See overlays.register() for the
   * renderFn contract (raw payload, host rect or null, layer element).
   * @param {string} kind
   * @param {(payload: *, anchorRect: ?Object, layer: Element) => void} renderFn
   */
  function registerOverlay(kind, renderFn) {
    overlays.register(kind, renderFn);
  }

  return {
    detach: detach,
    destroy: destroy,
    clearHighlight: clearHighlight,
    getViewportMapping: getViewportMapping,
    highlightNode: highlightNode,
    on: on,
    registerOverlay: registerOverlay,
    requestSubtree: requestSubtree,
    resolveNode: resolveNode,
    // Host-driven snapshot entry point (Phase 12): viewers wired without a
    // wire transport (the asset-fetch-gate path) render a snapshot by calling
    // this directly. Identical to the dispatch() STREAM.SNAPSHOT target and
    // accepts either a bare payload or a { type, payload } envelope.
    handleSnapshot: handleSnapshot
  };
}

// Barrel re-exports: the renderer's full public surface through one module
// (package exports map "./renderer" -> this file in plan 02-05).
export { escapeAttribute, buildShellAttributeString, buildSnapshotHtml, buildFramePlaceholderHtml } from './snapshot.js';
export { applyMutations } from './diff.js';
export { createOverlays, mapRectToHost, mapHostPointToViewport, OVERLAY_CSS } from './overlays.js';
