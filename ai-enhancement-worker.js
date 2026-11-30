import * as ort from "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/ort.webgpu.bundle.min.mjs";

const MODEL_URL = "https://huggingface.co/Heliosoph/realesrgan-onnx/resolve/488e5dda07333179f229a6205d92135eea4c25e9/realesr-general-x4v3.onnx?download=true";
const MODEL_SHA256 = "09b757accd747d7e423c1d352b3e8f23e77cc5742d04bae958d4eb8082b76fa4";
const TILE_CORE = 128;
const HALO = 16;
const PATCH = TILE_CORE + HALO * 2;
const ORT_ASSET_BASE = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/";
let cancelled = false;
let activeSession = null;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const post = (message, transfer = []) => self.postMessage(message, transfer);

async function loadModelBytes() {
  const response = await fetch(MODEL_URL, { mode: "cors", cache: "force-cache" });
  if (!response.ok) throw new Error("Model download failed (HTTP " + response.status + ").");
  const expected = Number(response.headers.get("content-length")) || 0;
  let bytes;
  if (!response.body) {
    bytes = new Uint8Array(await response.arrayBuffer());
    post({ type: "progress", phase: "model", progress: 0.16, detail: "Model downloaded" });
  } else {
    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;
    while (true) {
      if (cancelled) throw new Error("Cancelled");
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.byteLength;
      const ratio = expected ? clamp(received / expected, 0, 1) : 0;
      post({ type: "progress", phase: "model", progress: 0.04 + ratio * 0.12,
        detail: "Downloading model " + (expected ? Math.round(ratio * 100) + "%" : Math.round(received / 1048576 * 10) / 10 + " MB") });
    }
    bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  }
  if (!self.crypto || !self.crypto.subtle) throw new Error("Secure model checksum verification is unavailable in this browser context.");
  const digest = new Uint8Array(await self.crypto.subtle.digest("SHA-256", bytes));
  const sha256 = Array.from(digest, value => value.toString(16).padStart(2, "0")).join("");
  if (sha256 !== MODEL_SHA256) throw new Error("Downloaded model failed its pinned SHA-256 integrity check.");
  post({ type: "progress", phase: "model", progress: 0.17, detail: "Pinned model checksum verified" });
  return bytes;
}

async function chooseProvider() {
  try {
    if (!navigator.gpu || typeof navigator.gpu.requestAdapter !== "function") return "wasm";
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "low-power" });
    return adapter ? "webgpu" : "wasm";
  } catch (_) { return "wasm"; }
}

async function createSession(bytes, provider) {
  ort.env.wasm.wasmPaths = ORT_ASSET_BASE;
  ort.env.wasm.numThreads = 1;
  const providers = provider === "webgpu" ? ["webgpu", "wasm"] : ["wasm"];
  return ort.InferenceSession.create(bytes, { executionProviders: providers });
}

function edgePaddedTile(bitmap, sourceWidth, sourceHeight, coreX, coreY, coreWidth, coreHeight) {
  const requestX = coreX - HALO;
  const requestY = coreY - HALO;
  const sourceX = Math.max(0, requestX);
  const sourceY = Math.max(0, requestY);
  const sourceRight = Math.min(sourceWidth, coreX + coreWidth + HALO);
  const sourceBottom = Math.min(sourceHeight, coreY + coreHeight + HALO);
  const sourceW = sourceRight - sourceX;
  const sourceH = sourceBottom - sourceY;
  const destX = sourceX - requestX;
  const destY = sourceY - requestY;

  const canvas = new OffscreenCanvas(PATCH, PATCH);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Could not create a tile canvas.");
  ctx.clearRect(0, 0, PATCH, PATCH);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(bitmap, sourceX, sourceY, sourceW, sourceH, destX, destY, sourceW, sourceH);
  const rgba = ctx.getImageData(0, 0, PATCH, PATCH);
  const pixels = rgba.data;
  const x0 = destX, x1 = destX + sourceW - 1;
  const y0 = destY, y1 = destY + sourceH - 1;
  for (let y = 0; y < PATCH; y++) {
    const sy = clamp(y, y0, y1);
    for (let x = 0; x < PATCH; x++) {
      if (x >= x0 && x <= x1 && y >= y0 && y <= y1) continue;
      const sx = clamp(x, x0, x1);
      const from = (sy * PATCH + sx) * 4;
      const to = (y * PATCH + x) * 4;
      pixels[to] = pixels[from];
      pixels[to + 1] = pixels[from + 1];
      pixels[to + 2] = pixels[from + 2];
      pixels[to + 3] = 255;
    }
  }
  return pixels;
}

function toNchw(rgba) {
  const plane = PATCH * PATCH;
  const tensor = new Float32Array(plane * 3);
  for (let i = 0, p = 0; i < plane; i++, p += 4) {
    tensor[i] = rgba[p] / 255;
    tensor[plane + i] = rgba[p + 1] / 255;
    tensor[plane * 2 + i] = rgba[p + 2] / 255;
  }
  return tensor;
}

function downsampleCore(output, dims, coreWidth, coreHeight) {
  const [batch, channels, outH, outW] = dims;
  if (batch !== 1 || channels !== 3 || outW !== PATCH * 4 || outH !== PATCH * 4) {
    throw new Error("Unexpected model output shape: " + dims.join("×") + ". Expected 4× RGB output.");
  }
  const resultW = coreWidth * 2;
  const resultH = coreHeight * 2;
  const rgba = new Uint8ClampedArray(resultW * resultH * 4);
  const channelSize = outW * outH;
  const startX = HALO * 4;
  const startY = HALO * 4;
  for (let y = 0; y < resultH; y++) {
    const sy = startY + y * 2;
    for (let x = 0; x < resultW; x++) {
      const sx = startX + x * 2;
      const i00 = sy * outW + sx;
      const i01 = i00 + 1;
      const i10 = i00 + outW;
      const i11 = i10 + 1;
      const dest = (y * resultW + x) * 4;
      for (let c = 0; c < 3; c++) {
        const base = c * channelSize;
        const value = (output[base + i00] + output[base + i01] + output[base + i10] + output[base + i11]) * 63.75;
        rgba[dest + c] = clamp(value, 0, 255);
      }
      rgba[dest + 3] = 255;
    }
  }
  return rgba;
}

async function runTiles(bitmap, session, provider, runId) {
  const sourceWidth = bitmap.width;
  const sourceHeight = bitmap.height;
  const outputWidth = sourceWidth * 2;
  const outputHeight = sourceHeight * 2;
  const columns = Math.ceil(sourceWidth / TILE_CORE);
  const rows = Math.ceil(sourceHeight / TILE_CORE);
  const total = columns * rows;
  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];
  let done = 0;
  post({ type: "ready", runId, provider, sourceWidth, sourceHeight, outputWidth, outputHeight, total });

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < columns; col++) {
      if (cancelled) throw new Error("Cancelled");
      const coreX = col * TILE_CORE;
      const coreY = row * TILE_CORE;
      const coreWidth = Math.min(TILE_CORE, sourceWidth - coreX);
      const coreHeight = Math.min(TILE_CORE, sourceHeight - coreY);
      const rgba = edgePaddedTile(bitmap, sourceWidth, sourceHeight, coreX, coreY, coreWidth, coreHeight);
      const tensorData = toNchw(rgba);
      const inputTensor = new ort.Tensor("float32", tensorData, [1, 3, PATCH, PATCH]);
      let result;
      try { result = await session.run({ [inputName]: inputTensor }); }
      finally { inputTensor.dispose?.(); }
      if (cancelled) throw new Error("Cancelled");
      const output = result[outputName];
      let tile;
      try { tile = downsampleCore(output.data, output.dims, coreWidth, coreHeight); }
      finally { for (const name of Object.keys(result)) result[name].dispose?.(); }
      const tileX = coreX * 2;
      const tileY = coreY * 2;
      post({ type: "tile", runId, x: tileX, y: tileY, width: coreWidth * 2, height: coreHeight * 2,
        buffer: tile.buffer, done: done + 1, total, provider }, [tile.buffer]);
      done++;
      post({ type: "progress", runId, phase: "inference", progress: 0.2 + 0.8 * done / total,
        detail: "Tile " + done + " of " + total, provider });
    }
  }
  post({ type: "complete", runId, provider, outputWidth, outputHeight, total });
}

self.onmessage = async event => {
  const message = event.data || {};
  if (message.type === "cancel") { cancelled = true; return; }
  if (message.type !== "run") return;
  cancelled = false;
  const { bitmap, runId } = message;
  let provider = "wasm";
  try {
    post({ type: "progress", runId, phase: "runtime", progress: 0.02, detail: "ONNX Runtime Web 1.30.0 ready" });
    const bytes = await loadModelBytes();
    if (cancelled) throw new Error("Cancelled");
    post({ type: "progress", runId, phase: "model", progress: 0.18, detail: "Loading Real-ESRGAN General x4v3" });
    provider = await chooseProvider();
    try {
      activeSession = await createSession(bytes, provider);
    } catch (gpuError) {
      if (provider !== "webgpu") throw gpuError;
      provider = "wasm";
      post({ type: "provider", runId, provider, detail: "WebGPU setup failed; switching to WASM" });
      activeSession = await createSession(bytes, provider);
    }
    try {
      await runTiles(bitmap, activeSession, provider, runId);
    } catch (inferenceError) {
      if (provider !== "webgpu" || cancelled || inferenceError.message === "Cancelled") throw inferenceError;
      try { await activeSession.release(); } catch (_) {}
      activeSession = null;
      provider = "wasm";
      const reason = String(inferenceError && inferenceError.message || inferenceError).slice(0, 180);
      post({ type: "reset", runId, provider, detail: "WebGPU inference failed (" + reason + "); restarting all tiles on WASM" });
      activeSession = await createSession(bytes, provider);
      await runTiles(bitmap, activeSession, provider, runId);
    }
  } catch (error) {
    if (error && error.message === "Cancelled") post({ type: "cancelled", runId });
    else post({ type: "error", runId, provider, message: error && error.message ? error.message : String(error) });
  } finally {
    try { if (activeSession) await activeSession.release(); } catch (_) {}
    activeSession = null;
    try { if (bitmap) bitmap.close(); } catch (_) {}
  }
};
