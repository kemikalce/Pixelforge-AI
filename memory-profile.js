"use strict";
/* PIXELFORGE AI v0.4.1 — memory estimator + adaptive processing profiles.
 * Classic script (window.PixelforgeMemory) that also loads under Node for tests.
 * The estimator is the v0.4 formula, itemised. It is NOT loosened: same bytes, same budget.
 * Adaptive behaviour comes from choosing a smaller processing copy, never from skipping the check. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PixelforgeMemory = factory();
})(typeof self !== "undefined" ? self : this, function () {
  const MiB = 1024 * 1024;
  const MAX_OUTPUT_EDGE = 8192;
  const RUNTIME_RESERVE = 64 * MiB;   // model + ONNX Runtime + tile buffers (v0.4 value; not yet measured on device)

  // Initial profiles; the numbers are starting points, "subject to actual testing".
  const PROFILES = Object.freeze([
    Object.freeze({ id: "p512", longEdge: 512, label: "512 px (lowest memory)" }),
    Object.freeze({ id: "p800", longEdge: 800, label: "800 px" }),
    Object.freeze({ id: "p1024", longEdge: 1024, label: "1024 px" }),
    Object.freeze({ id: "p1600", longEdge: 1600, label: "1600 px" }),
    Object.freeze({ id: "full", longEdge: Infinity, label: "Full resolution" })
  ]);

  /** Same thresholds as v0.4. navigator.deviceMemory is coarse (a 2.79 GiB phone reports 2), so unknown/low → smallest budget. */
  function budgetBytes(deviceMemoryGB) {
    const gb = Number(deviceMemoryGB) || 0;
    if (gb && gb <= 2) return 128 * MiB;
    if (gb >= 8) return 256 * MiB;
    if (gb >= 4) return 192 * MiB;
    return 128 * MiB;
  }

  /** Itemised estimate. Sum is identical to v0.4: source*4 + processing*28 + 64 MiB. */
  function estimate(width, height, sourceWidth = width, sourceHeight = height) {
    const px = width * height;
    const items = [
      { key: "source", label: "Original capture (read-only)", bytes: sourceWidth * sourceHeight * 4 },
      { key: "comparison", label: "Comparison copy of processing image", bytes: px * 4 },
      { key: "bitmap", label: "Processing bitmap sent to worker", bytes: px * 4 },
      { key: "result", label: "2× result canvas", bytes: px * 4 * 4 },
      { key: "headroom", label: "Tile transfer / compositing headroom", bytes: px * 4 },
      { key: "runtime", label: "Model + ONNX Runtime + tile reserve", bytes: RUNTIME_RESERVE }
    ];
    return { total: items.reduce((s, i) => s + i.bytes, 0), items };
  }
  const estimateBytes = (w, h, sw, sh) => estimate(w, h, sw, sh).total;

  const exceedsCanvasLimit = (w, h) => w * 2 > MAX_OUTPUT_EDGE || h * 2 > MAX_OUTPUT_EDGE;

  function dimensionsFor(profile, width, height) {
    const longEdge = Math.max(width, height);
    const scale = Math.min(1, profile.longEdge / longEdge);
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scale };
  }

  /**
   * Evaluate every profile for a source image.
   * opts.budget: bytes. opts.capLongEdge: processing long edges >= this are blocked (set after a failure this session).
   * Returns { budget, options[], recommendedId|null }. A profile is `allowed` only if its estimate is within budget.
   */
  function plan(sourceWidth, sourceHeight, opts = {}) {
    const budget = opts.budget || budgetBytes(opts.deviceMemory);
    const cap = opts.capLongEdge || Infinity;
    const options = [];
    for (const profile of PROFILES) {
      const dims = dimensionsFor(profile, sourceWidth, sourceHeight);
      if (profile.id !== "full" && dims.scale === 1) continue;            // source already smaller: "full" covers it
      const est = estimate(dims.width, dims.height, sourceWidth, sourceHeight);
      const longEdge = Math.max(dims.width, dims.height);
      let reason = "";
      if (exceedsCanvasLimit(dims.width, dims.height)) reason = "2× output would exceed the " + MAX_OUTPUT_EDGE + " px canvas limit.";
      else if (est.total > budget) reason = "Estimated " + Math.round(est.total / MiB) + " MiB exceeds the " + Math.round(budget / MiB) + " MiB budget.";
      else if (longEdge >= cap) reason = "A run at this size failed earlier in this browser session; choose a smaller size.";
      options.push({
        id: profile.id, label: profile.id === "full" ? "Full resolution" : profile.label,
        width: dims.width, height: dims.height, scale: dims.scale, longEdge,
        outputWidth: dims.width * 2, outputHeight: dims.height * 2,
        estimate: est, allowed: reason === "", reason
      });
    }
    let best = null;
    for (const o of options) if (o.allowed && (!best || o.width * o.height > best.width * best.height)) best = o;
    return { budget, options, recommendedId: best ? best.id : null };
  }

  // ---- session-scoped failure memory (injectable storage so tests need no browser) ----
  const FAIL_KEY = "pf_ai_fail_edge", RUN_KEY = "pf_ai_run_edge";
  function safe(fn) { try { return fn(); } catch (_) { return undefined; } }
  function recordFailure(storage, longEdge) {
    safe(() => { const cur = Number(storage.getItem(FAIL_KEY)) || Infinity; storage.setItem(FAIL_KEY, String(Math.min(cur, longEdge))); });
  }
  function readFailureCap(storage) { const v = Number(safe(() => storage.getItem(FAIL_KEY))); return v > 0 ? v : Infinity; }
  function markRunStart(storage, longEdge) { safe(() => storage.setItem(RUN_KEY, String(longEdge))); }
  function markRunEnd(storage) { safe(() => storage.removeItem(RUN_KEY)); }
  /** If a previous run never ended (tab killed by the OS), treat it as an out-of-memory failure at that size. */
  function recoverInterruptedRun(storage) {
    const edge = Number(safe(() => storage.getItem(RUN_KEY)));
    if (!(edge > 0)) return null;
    markRunEnd(storage); recordFailure(storage, edge);
    return edge;
  }

  return Object.freeze({ MiB, MAX_OUTPUT_EDGE, RUNTIME_RESERVE, PROFILES, budgetBytes, estimate, estimateBytes, exceedsCanvasLimit,
    dimensionsFor, plan, recordFailure, readFailureCap, markRunStart, markRunEnd, recoverInterruptedRun });
});
