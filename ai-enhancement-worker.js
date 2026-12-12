// PIXELFORGE AI v0.4.1 — Real-ESRGAN worker. Tile maths live in tile-core.mjs (shared with the Node tests).
import { PATCH, planTiles, tileRegion, padPatchEdges, toNchw, downsampleCore, classifyFailure } from "./tile-core.mjs";

const MODEL_URL = "https://huggingface.co/Heliosoph/realesrgan-onnx/resolve/488e5dda07333179f229a6205d92135eea4c25e9/realesr-general-x4v3.onnx?download=true";
const MODEL_SHA256 = "09b757accd747d7e423c1d352b3e8f23e77cc5742d04bae958d4eb8082b76fa4";
const ORT_BASE = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/";
// The WebGPU bundle pulls the 26.8 MB asyncify .wasm even for the WASM provider; the WASM-only bundle pulls the 14.2 MB one.
const ORT_BUNDLES = { wasm: ORT_BASE + "ort.wasm.bundle.min.mjs", webgpu: ORT_BASE + "ort.webgpu.bundle.min.mjs" };

let cancelled = false;
let activeSession = null;
let stage = "start";               // reported with every error so the UI can say what failed
const post = (message, transfer = []) => self.postMessage(message, transfer);
const stageLabel = s => ({ "runtime-import": "loading ONNX Runtime", "model-download": "downloading the model", integrity: "verifying the model",
  "session-create": "creating the inference session", inference: "running tiles", start: "starting" }[s] || s);

async function loadModelBytes() {
  stage = "model-download";
  const response = await fetch(MODEL_URL, { mode: "cors", cache: "force-cache" });
  if (!response.ok) throw new Error("Model download failed (HTTP " + response.status + ").");
  const expected = Number(response.headers.get("content-length")) || 0;
  let bytes;
  if (!response.body) {
    bytes = new Uint8Array(await response.arrayBuffer());
  } else {
    const reader = response.body.getReader();
    let chunks = [], received = 0;
    while (true) {
      if (cancelled) throw new Error("Cancelled");
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); received += value.byteLength;
      const ratio = expected ? Math.min(1, received / expected) : 0;
      post({ type: "progress", phase: "model", progress: 0.04 + ratio * 0.12,
        detail: "Downloading model " + (expected ? Math.round(ratio * 100) + "%" : Math.round(received / 104857.6) / 10 + " MB") });
    }
    bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    chunks = null;                  // drop the chunk list now; only the joined copy stays
  }
  stage = "integrity";
  if (!self.crypto || !self.crypto.subtle) throw new Error("Secure model checksum verification is unavailable in this browser context.");
  const digest = new Uint8Array(await self.crypto.subtle.digest("SHA-256", bytes));
  const sha256 = Array.from(digest, v => v.toString(16).padStart(2, "0")).join("");
  if (sha256 !== MODEL_SHA256) throw new Error("Downloaded model failed its pinned SHA-256 integrity check.");
  post({ type: "progress", phase: "model", progress: 0.17, detail: "Pinned model checksum verified" });
  return bytes;
}

async function chooseProvider(backend) {
  if (backend === "wasm") return "wasm";
  try {
    if (!navigator.gpu || typeof navigator.gpu.requestAdapter !== "function") return "wasm";
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "low-power" });
    return adapter ? "webgpu" : "wasm";
  } catch (_) { return "wasm"; }
}

let ort = null, ortBundle = "";
async function loadRuntime(provider) {
  stage = "runtime-import";
  if (ort && (provider === "wasm" || ortBundle === "webgpu")) return;     // reuse what is loaded (WASM EP is inside the WebGPU bundle)
  ortBundle = provider === "webgpu" ? "webgpu" : "wasm";
  ort = await import(ORT_BUNDLES[ortBundle]);
  ort.env.wasm.wasmPaths = ORT_BASE;
  ort.env.wasm.numThreads = 1;
}

async function createSession(bytes, provider, lowMemory) {
  stage = "session-create";
  await loadRuntime(provider);
  stage = "session-create";
  const options = { executionProviders: provider === "webgpu" ? ["webgpu", "wasm"] : ["wasm"] };
  if (lowMemory && provider === "wasm") { options.enableCpuMemArena = false; options.enableMemPattern = false; }   // trade a little speed for less retained memory
  return ort.InferenceSession.create(bytes, options);
}

async function runTiles(bitmap, session, provider, runId, stats) {
  stage = "inference";
  const sourceWidth = bitmap.width, sourceHeight = bitmap.height;
  const outputWidth = sourceWidth * 2, outputHeight = sourceHeight * 2;
  const { total, tiles } = planTiles(sourceWidth, sourceHeight);
  const inputName = session.inputNames[0], outputName = session.outputNames[0];
  // One canvas and one input buffer for the whole run (v0.4 allocated a new canvas + Float32Array per tile).
  const canvas = new OffscreenCanvas(PATCH, PATCH);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Could not create a tile canvas.");
  ctx.imageSmoothingEnabled = false;
  const input = new Float32Array(PATCH * PATCH * 3);
  let done = 0;
  stats.tileMs = [];
  post({ type: "ready", runId, provider, sourceWidth, sourceHeight, outputWidth, outputHeight, total });
  try {
    for (const tile of tiles) {                                   // strictly sequential: one tile in memory at a time
      if (cancelled) throw new Error("Cancelled");
      const t0 = performance.now();
      const region = tileRegion(tile, sourceWidth, sourceHeight);
      ctx.clearRect(0, 0, PATCH, PATCH);
      ctx.drawImage(bitmap, region.sourceX, region.sourceY, region.sourceWidth, region.sourceHeight, region.destX, region.destY, region.sourceWidth, region.sourceHeight);
      const pixels = padPatchEdges(ctx.getImageData(0, 0, PATCH, PATCH).data, region);
      toNchw(pixels, input);
      const inputTensor = new ort.Tensor("float32", input, [1, 3, PATCH, PATCH]);
      let result;
      try { result = await session.run({ [inputName]: inputTensor }); }
      finally { inputTensor.dispose?.(); }
      if (cancelled) throw new Error("Cancelled");
      const output = result[outputName];
      let tilePixels;
      try { tilePixels = downsampleCore(output.data, output.dims, tile.coreWidth, tile.coreHeight); }
      finally { for (const name of Object.keys(result)) result[name].dispose?.(); }     // free the 4.9 MB output tensor immediately
      post({ type: "tile", runId, x: tile.coreX * 2, y: tile.coreY * 2, width: tile.coreWidth * 2, height: tile.coreHeight * 2,
        buffer: tilePixels.buffer, done: done + 1, total, provider }, [tilePixels.buffer]);
      done++;
      stats.tileMs.push(performance.now() - t0);
      post({ type: "progress", runId, phase: "inference", progress: 0.2 + 0.8 * done / total, detail: "Tile " + done + " of " + total, provider });
    }
  } finally { canvas.width = canvas.height = 0; }
  post({ type: "complete", runId, provider, outputWidth, outputHeight, total, diag: summarise(stats, provider, total) });
}

function summarise(stats, provider, total) {
  const ms = stats.tileMs || [], sum = ms.reduce((a, b) => a + b, 0);
  const heap = self.performance && performance.memory ? performance.memory : null;
  return {
    provider, runtime: ortBundle + " bundle", tiles: total,
    modelMs: Math.round(stats.modelMs || 0), sessionMs: Math.round(stats.sessionMs || 0), modelBytes: stats.modelBytes || 0,
    firstTileMs: ms.length ? Math.round(ms[0]) : 0, avgTileMs: ms.length ? Math.round(sum / ms.length) : 0, maxTileMs: ms.length ? Math.round(Math.max(...ms)) : 0,
    totalTileSeconds: Math.round(sum / 100) / 10,
    jsHeapUsedMiB: heap ? Math.round(heap.usedJSHeapSize / 104857.6) / 10 : null,
    lowMemoryOptions: !!stats.lowMemory
  };
}

self.onmessage = async event => {
  const message = event.data || {};
  if (message.type === "cancel") { cancelled = true; return; }
  if (message.type !== "run") return;
  cancelled = false; stage = "start";
  const { bitmap, runId, backend = "auto", lowMemory = false } = message;
  const stats = { lowMemory };
  let provider = "wasm", bytes = null;
  try {
    post({ type: "progress", runId, phase: "runtime", progress: 0.02, detail: "Starting AI worker" });
    let t = performance.now();
    bytes = await loadModelBytes();
    stats.modelMs = performance.now() - t; stats.modelBytes = bytes.byteLength;
    if (cancelled) throw new Error("Cancelled");
    post({ type: "progress", runId, phase: "model", progress: 0.18, detail: "Loading Real-ESRGAN General x4v3" });
    provider = await chooseProvider(backend);
    t = performance.now();
    try {
      activeSession = await createSession(bytes, provider, lowMemory);
    } catch (gpuError) {
      if (provider !== "webgpu") throw gpuError;
      provider = "wasm";
      post({ type: "provider", runId, provider, detail: "WebGPU setup failed; switching to WASM" });
      activeSession = await createSession(bytes, provider, lowMemory);
    }
    stats.sessionMs = performance.now() - t;
    if (provider === "wasm") bytes = null;                       // ONNX Runtime holds its own copy; keep ours only for a WebGPU→WASM fallback
    post({ type: "progress", runId, phase: "runtime", progress: 0.19, detail: "Inference session ready · " + provider.toUpperCase() });
    try {
      await runTiles(bitmap, activeSession, provider, runId, stats);
    } catch (inferenceError) {
      if (provider !== "webgpu" || cancelled || inferenceError.message === "Cancelled") throw inferenceError;
      try { await activeSession.release(); } catch (_) {}
      activeSession = null;
      provider = "wasm";
      const reason = String(inferenceError && inferenceError.message || inferenceError).slice(0, 180);
      post({ type: "reset", runId, provider, detail: "WebGPU inference failed (" + reason + "); restarting all tiles on WASM" });
      activeSession = await createSession(bytes, provider, lowMemory);
      bytes = null;
      await runTiles(bitmap, activeSession, provider, runId, stats);
    }
  } catch (error) {
    if (error && error.message === "Cancelled") post({ type: "cancelled", runId });
    else {
      const failure = classifyFailure(error, stage);
      post({ type: "error", runId, provider, stage, stageLabel: stageLabel(stage), kind: failure.kind, message: failure.message });
    }
  } finally {
    bytes = null;
    try { if (activeSession) await activeSession.release(); } catch (_) {}
    activeSession = null;
    try { if (bitmap) bitmap.close(); } catch (_) {}
  }
};
