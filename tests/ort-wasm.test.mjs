// End-to-end pipeline test on the real ONNX Runtime Web 1.30.0 WASM backend (running in Node, not a phone).
// Model: tests/fixtures/nn4x-160.onnx — a deterministic nearest-neighbour 4× stand-in with the same I/O shape as Real-ESRGAN x4v3
// (input 1×3×160×160 → output 1×3×640×640). With it, the correct 2× output is exactly the source repeated 2×2,
// so any seam, offset, overlap or edge-handling error shows up as a pixel mismatch.
import assert from "node:assert/strict";
import fs from "node:fs";
import * as ort from "onnxruntime-web";
import { test, done } from "./harness.mjs";
import * as T from "../tile-core.mjs";

ort.env.wasm.numThreads = 1;
const model = fs.readFileSync(new URL("./fixtures/nn4x-160.onnx", import.meta.url));

function makeImage(w, h) { const d = new Uint8ClampedArray(w * h * 4); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; d[i] = (x * 5 + y) % 256; d[i + 1] = (y * 3 + x * 2) % 256; d[i + 2] = (x ^ y) % 256; d[i + 3] = 255; } return d; }

async function enhance(img, w, h, session, tileTimes) {
  const out = new Uint8ClampedArray(w * 2 * h * 2 * 4);
  const input = new Float32Array(T.PATCH * T.PATCH * 3);            // reused for every tile, as in the worker
  const patch = new Uint8ClampedArray(T.PATCH * T.PATCH * 4);
  const name = session.inputNames[0], outName = session.outputNames[0];
  for (const tile of T.planTiles(w, h).tiles) {
    const t0 = performance.now();
    const r = T.tileRegion(tile, w, h); patch.fill(0);
    for (let y = 0; y < r.sourceHeight; y++) for (let x = 0; x < r.sourceWidth; x++) {
      const from = ((r.sourceY + y) * w + r.sourceX + x) * 4, to = ((r.destY + y) * T.PATCH + r.destX + x) * 4;
      patch[to] = img[from]; patch[to + 1] = img[from + 1]; patch[to + 2] = img[from + 2]; patch[to + 3] = 255;
    }
    T.padPatchEdges(patch, r); T.toNchw(patch, input);
    const tensor = new ort.Tensor("float32", input, [1, 3, T.PATCH, T.PATCH]);
    const res = await session.run({ [name]: tensor }); tensor.dispose?.();
    const o = res[outName];
    const px = T.downsampleCore(o.data, o.dims, tile.coreWidth, tile.coreHeight);
    for (const k of Object.keys(res)) res[k].dispose?.();
    for (let y = 0; y < tile.coreHeight * 2; y++) out.set(px.subarray(y * tile.coreWidth * 8, (y + 1) * tile.coreWidth * 8), ((tile.coreY * 2 + y) * w * 2 + tile.coreX * 2) * 4);
    tileTimes.push(performance.now() - t0);
  }
  return out;
}
function expected2x(img, w, h) {
  const out = new Uint8ClampedArray(w * 2 * h * 2 * 4);
  for (let y = 0; y < h * 2; y++) for (let x = 0; x < w * 2; x++) { const s = ((y >> 1) * w + (x >> 1)) * 4, d = (y * w * 2 + x) * 4; out[d] = img[s]; out[d + 1] = img[s + 1]; out[d + 2] = img[s + 2]; out[d + 3] = 255; }
  return out;
}

console.log("ONNX Runtime Web " + ort.env.versions.web + " · WASM execution provider · Node " + process.version);
for (const [label, opts] of [["default options", {}], ["low-memory options (enableCpuMemArena/enableMemPattern off)", { enableCpuMemArena: false, enableMemPattern: false }]]) {
  await test("WASM session creates with " + label, async () => {
    const s = await ort.InferenceSession.create(model, { executionProviders: ["wasm"], ...opts });
    assert.deepEqual(s.inputNames, ["input"]); assert.deepEqual(s.outputNames, ["output"]); await s.release();
  });
  await test("1059×1600 → 2118×3200 (117 serial tiles) is pixel-exact vs reference, " + label, async () => {
    const s = await ort.InferenceSession.create(model, { executionProviders: ["wasm"], ...opts });
    const w = 1059, h = 1600, img = makeImage(w, h), times = [];
    const out = await enhance(img, w, h, s, times), ref = expected2x(img, w, h);
    let bad = 0; for (let i = 0; i < out.length; i++) if (out[i] !== ref[i]) bad++;
    console.log("        output " + w * 2 + "×" + h * 2 + ", tiles " + times.length + ", mismatching bytes " + bad + ", avg tile " + (times.reduce((a, b) => a + b, 0) / times.length).toFixed(1) + " ms (stand-in model; NOT Real-ESRGAN speed)");
    assert.equal(bad, 0); assert.equal(times.length, 117); await s.release();
  });
}
await test("odd sizes incl. 1×1, 127×129, 161×33 stay exact (partial tiles + clamped edges)", async () => {
  const s = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
  for (const [w, h] of [[1, 1], [127, 129], [161, 33], [300, 7]]) {
    const img = makeImage(w, h), out = await enhance(img, w, h, s, []), ref = expected2x(img, w, h);
    assert.deepEqual(Buffer.from(out), Buffer.from(ref), w + "×" + h);
  }
  await s.release();
});
await test("original input image is never modified by the pipeline", async () => {
  const s = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
  const w = 300, h = 200, img = makeImage(w, h), copy = Uint8ClampedArray.from(img);
  await enhance(img, w, h, s, []); assert.deepEqual(Buffer.from(img), Buffer.from(copy)); await s.release();
});
await test("a model with the wrong output shape fails with a clear error (not silent garbage)", async () => {
  assert.throws(() => T.downsampleCore(new Float32Array(3 * 160 * 160), [1, 3, 160, 160], 128, 128), /Unexpected model output shape/);
});
done();
