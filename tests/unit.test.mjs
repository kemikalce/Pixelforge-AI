import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test, done } from "./harness.mjs";
import * as T from "../tile-core.mjs";
const MP = createRequire(import.meta.url)("../memory-profile.js");
const MiB = 1048576;
const legacyEstimate = (w, h, sw = w, sh = h) => sw * sh * 4 + w * h * 28 + 64 * MiB;   // v0.4 formula, verbatim
const mib = b => (b / MiB).toFixed(1);

console.log("Memory estimator / profiles");
await test("itemised estimator equals the v0.4 formula for 500 random sizes (not loosened)", () => {
  for (let i = 0; i < 500; i++) {
    const w = 1 + Math.floor(Math.random() * 4300), h = 1 + Math.floor(Math.random() * 4300);
    const sw = w + Math.floor(Math.random() * 3000), sh = h + Math.floor(Math.random() * 3000);
    assert.equal(MP.estimate(w, h, sw, sh).total, legacyEstimate(w, h, sw, sh));
    assert.equal(MP.estimate(w, h).total, legacyEstimate(w, h));
  }
});
await test("budget thresholds unchanged (0/unknown, 2, 3, 4, 8 GB)", () => {
  assert.equal(MP.budgetBytes(undefined), 128 * MiB); assert.equal(MP.budgetBytes(0.5), 128 * MiB);
  assert.equal(MP.budgetBytes(2), 128 * MiB);         assert.equal(MP.budgetBytes(3), 128 * MiB);
  assert.equal(MP.budgetBytes(4), 192 * MiB);         assert.equal(MP.budgetBytes(8), 256 * MiB);
});
await test("itel A665L case: 1059×1600 processing / 2118×3200 output (source ≈2118×3200)", () => {
  const rejected = legacyEstimate(1059, 1600, 2118, 3200);
  console.log("        v0.4 estimate for 1059×1600 with a 2118×3200 source = " + mib(rejected) + " MiB (budget 128.0) → rejected");
  assert.ok(rejected > 128 * MiB);
  // The processing copy alone fits when source == processing; so the rejection comes from the source term.
  console.log("        same processing size when source == processing        = " + mib(legacyEstimate(1059, 1600)) + " MiB → would pass");
  assert.ok(legacyEstimate(1059, 1600) < 128 * MiB);
  const p = MP.plan(2118, 3200, { budget: 128 * MiB });
  for (const o of p.options) console.log("        " + o.id.padEnd(5) + " " + o.width + "×" + o.height + " est " + mib(o.estimate.total) + " MiB " + (o.allowed ? "ALLOWED" : "blocked: " + o.reason));
  assert.equal(p.options.find(o => o.id === "p1600").allowed, false);
  assert.equal(p.recommendedId, "p1024");
  assert.ok(p.options.find(o => o.id === "p1024").estimate.total <= 128 * MiB);
});
await test("v0.4 dead end is gone: some option stays selectable whenever any size fits", () => {
  const p = MP.plan(2118, 3200, { budget: 128 * MiB });
  assert.ok(p.options.filter(o => o.allowed).length >= 3);
});
await test("plan invariants over 2,000 random sources: allowed ⇒ within budget & canvas limit; recommended is the largest allowed", () => {
  for (let i = 0; i < 2000; i++) {
    const w = 64 + Math.floor(Math.random() * 6000), h = 64 + Math.floor(Math.random() * 6000);
    const budget = [128, 192, 256][i % 3] * MiB;
    const p = MP.plan(w, h, { budget });
    let best = null;
    for (const o of p.options) {
      if (o.allowed) { assert.ok(o.estimate.total <= budget); assert.ok(!MP.exceedsCanvasLimit(o.width, o.height)); if (!best || o.width * o.height > best.width * best.height) best = o; }
      else assert.ok(o.reason.length > 0);
      assert.equal(o.outputWidth, o.width * 2); assert.equal(o.outputHeight, o.height * 2);
    }
    assert.equal(p.recommendedId, best ? best.id : null);
  }
});
await test("check is never bypassed: a source too large for every profile yields no recommendation", () => {
  const p = MP.plan(5000, 5000, { budget: 128 * MiB });
  console.log("        5000×5000 source, smallest profile needs " + mib(p.options[0].estimate.total) + " MiB vs 128 MiB budget");
  assert.equal(p.recommendedId, null); assert.ok(p.options.every(o => !o.allowed));
});
await test("canvas limit still blocks 2× outputs beyond 8192 px", () => {
  assert.ok(MP.exceedsCanvasLimit(4097, 100)); assert.ok(!MP.exceedsCanvasLimit(4096, 4096));
  const p = MP.plan(9000, 1000, { budget: 1024 * MiB });
  assert.equal(p.options.find(o => o.id === "full").allowed, false);
});
await test("small sources collapse to a single 'full' option (no duplicate sizes)", () => {
  const p = MP.plan(1059, 1600, { budget: 128 * MiB });
  assert.deepEqual(p.options.map(o => o.id), ["p512", "p800", "p1024", "full"]);
  assert.equal(p.recommendedId, "full");
});
await test("failure cap blocks the failed size and everything larger", () => {
  const p = MP.plan(2118, 3200, { budget: 128 * MiB, capLongEdge: 1024 });
  assert.equal(p.options.find(o => o.id === "p1024").allowed, false);
  assert.equal(p.recommendedId, "p800");
});
await test("session failure memory + interrupted-run recovery (fake storage)", () => {
  const s = new Map(); const st = { getItem: k => s.has(k) ? s.get(k) : null, setItem: (k, v) => s.set(k, v), removeItem: k => s.delete(k) };
  assert.equal(MP.readFailureCap(st), Infinity);
  MP.markRunStart(st, 1024);
  assert.equal(MP.recoverInterruptedRun(st), 1024);        // tab died mid-run
  assert.equal(MP.readFailureCap(st), 1024);
  assert.equal(MP.recoverInterruptedRun(st), null);        // marker consumed
  MP.recordFailure(st, 1600); assert.equal(MP.readFailureCap(st), 1024);   // keeps the smaller cap
  MP.markRunStart(st, 800); MP.markRunEnd(st); assert.equal(MP.recoverInterruptedRun(st), null);   // clean finish leaves no cap change
  const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); }, removeItem() { throw new Error("denied"); } };
  MP.recordFailure(broken, 512); assert.equal(MP.readFailureCap(broken), Infinity);   // storage blocked → no crash
});

console.log("\nTile maths (overlap, edges, 2× output)");
await test("1059×1600 → 9×13 = 117 tiles; each pixel covered exactly once", () => {
  const { columns, rows, total, tiles } = T.planTiles(1059, 1600);
  assert.deepEqual([columns, rows, total], [9, 13, 117]);
  for (const [w, h] of [[1059, 1600], [1, 1], [128, 128], [129, 129], [127, 300], [512, 384]]) {
    const cover = new Uint8Array(w * h);
    for (const t of T.planTiles(w, h).tiles) for (let y = 0; y < t.coreHeight; y++) for (let x = 0; x < t.coreWidth; x++) cover[(t.coreY + y) * w + t.coreX + x]++;
    assert.ok(cover.every(v => v === 1), w + "×" + h);
  }
  assert.equal(tiles.at(-1).coreWidth, 1059 - 8 * 128); assert.equal(tiles.at(-1).coreHeight, 1600 - 12 * 128);
});
function makeImage(w, h) { const d = new Uint8ClampedArray(w * h * 4); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; d[i] = x % 251; d[i + 1] = y % 241; d[i + 2] = (x * 7 + y * 3) % 256; d[i + 3] = 255; } return d; }
function buildPatch(img, w, h, tile) {
  const r = T.tileRegion(tile, w, h), patch = new Uint8ClampedArray(T.PATCH * T.PATCH * 4);
  for (let y = 0; y < r.sourceHeight; y++) for (let x = 0; x < r.sourceWidth; x++) {
    const from = ((r.sourceY + y) * w + r.sourceX + x) * 4, to = ((r.destY + y) * T.PATCH + r.destX + x) * 4;
    patch[to] = img[from]; patch[to + 1] = img[from + 1]; patch[to + 2] = img[from + 2]; patch[to + 3] = 255;
  }
  return T.padPatchEdges(patch, r);
}
await test("every tile patch = source sampled with clamped (edge-replicated) coordinates, incl. 1059×1600 right/bottom edges", () => {
  for (const [w, h] of [[1059, 1600], [37, 19], [128, 128], [300, 5]]) {
    const img = makeImage(w, h);
    for (const tile of T.planTiles(w, h).tiles) {
      const patch = buildPatch(img, w, h, tile);
      for (let y = 0; y < T.PATCH; y++) for (let x = 0; x < T.PATCH; x++) {
        const sx = Math.min(w - 1, Math.max(0, tile.coreX - T.HALO + x)), sy = Math.min(h - 1, Math.max(0, tile.coreY - T.HALO + y));
        const a = (y * T.PATCH + x) * 4, b = (sy * w + sx) * 4;
        if (patch[a] !== img[b] || patch[a + 1] !== img[b + 1] || patch[a + 2] !== img[b + 2] || patch[a + 3] !== 255) assert.fail("mismatch " + w + "×" + h + " tile " + tile.col + "," + tile.row + " @" + x + "," + y);
      }
    }
  }
});
await test("toNchw layout/normalisation and buffer reuse", () => {
  const rgba = new Uint8ClampedArray(T.PATCH * T.PATCH * 4); rgba[0] = 255; rgba[1] = 51; rgba[2] = 0;
  const buf = new Float32Array(T.PATCH * T.PATCH * 3), out = T.toNchw(rgba, buf);
  assert.equal(out, buf); assert.equal(out[0], 1); assert.ok(Math.abs(out[T.PATCH * T.PATCH] - 0.2) < 1e-6); assert.equal(out[2 * T.PATCH * T.PATCH], 0);
});
await test("downsampleCore: 2×2 box average, halo discarded, clamped, alpha 255", () => {
  const O = T.PATCH * 4, plane = O * O, out = new Float32Array(3 * plane);
  for (let c = 0; c < 3; c++) for (let y = 0; y < O; y++) for (let x = 0; x < O; x++) out[c * plane + y * O + x] = ((x >> 2) % 2 ? 1 : 0) * (c === 0) + (c === 1 ? 0.5 : 0) + (c === 2 ? 2 : 0);   // c2 > 1 must clamp
  const px = T.downsampleCore(out, [1, 3, O, O], 128, 128);
  assert.equal(px.length, 256 * 256 * 4); assert.equal(px[3], 255);
  assert.equal(px[1], 128);                              // 0.5*255 = 127.5 → 128
  assert.equal(px[2], 255);                              // clamped
  assert.equal(px[0], 0); assert.equal(px[2 * 4], 255);  // pattern flips every 4 model px = 2 output px, starting at core offset 16 model-tiles (even)
  const edge = T.downsampleCore(out, [1, 3, O, O], 37, 5); assert.equal(edge.length, 74 * 10 * 4);
});
await test("downsampleCore rejects a wrong model output shape with a clear message", () => {
  assert.throws(() => T.downsampleCore(new Float32Array(1), [1, 3, 320, 320], 128, 128), /Unexpected model output shape: 1×3×320×320/);
  assert.throws(() => T.downsampleCore(new Float32Array(1), [1, 4, 640, 640], 128, 128), /Expected 4× RGB output/);
});
await test("classifyFailure separates out-of-memory / network / integrity / unknown", () => {
  assert.equal(T.classifyFailure(new RangeError("Array buffer allocation failed"), "inference").kind, "out-of-memory");
  assert.equal(T.classifyFailure(new Error("memory access out of bounds"), "inference").kind, "out-of-memory");
  assert.equal(T.classifyFailure(new TypeError("Failed to fetch"), "model-download").kind, "network");
  assert.equal(T.classifyFailure(new Error("Downloaded model failed its pinned SHA-256 integrity check."), "integrity").kind, "integrity");
  assert.equal(T.classifyFailure(new Error("something else"), "session-create").kind, "unknown");
});
done();
