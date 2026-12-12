// PIXELFORGE AI v0.4.1 — tile maths shared by the AI worker and the Node tests.
// Pure functions only (no DOM, no ONNX Runtime), so they can be tested without a browser.
// Behaviour is intentionally identical to the v0.4 worker: 128 px core tiles, 16 px halo (overlap),
// edge-replicated padding, 4× model output reduced to 2× by exact 2×2 box averaging.

export const TILE_CORE = 128;
export const HALO = 16;
export const PATCH = TILE_CORE + HALO * 2;   // 160 px model input
export const MODEL_SCALE = 4;                // Real-ESRGAN x4v3
export const OUTPUT_SCALE = 2;               // what PIXELFORGE delivers

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Row-major list of core tiles covering the image exactly once. */
export function planTiles(width, height) {
  const columns = Math.ceil(width / TILE_CORE);
  const rows = Math.ceil(height / TILE_CORE);
  const tiles = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < columns; col++) {
      const coreX = col * TILE_CORE, coreY = row * TILE_CORE;
      tiles.push({
        col, row, coreX, coreY,
        coreWidth: Math.min(TILE_CORE, width - coreX),
        coreHeight: Math.min(TILE_CORE, height - coreY)
      });
    }
  }
  return { columns, rows, total: tiles.length, tiles };
}

/** Which source rectangle to read for a tile (core + halo, clipped to the image) and where it lands in the 160×160 patch. */
export function tileRegion(tile, width, height) {
  const requestX = tile.coreX - HALO, requestY = tile.coreY - HALO;
  const sourceX = Math.max(0, requestX), sourceY = Math.max(0, requestY);
  const sourceRight = Math.min(width, tile.coreX + tile.coreWidth + HALO);
  const sourceBottom = Math.min(height, tile.coreY + tile.coreHeight + HALO);
  return {
    sourceX, sourceY,
    sourceWidth: sourceRight - sourceX, sourceHeight: sourceBottom - sourceY,
    destX: sourceX - requestX, destY: sourceY - requestY
  };
}

/** Fill every patch pixel outside the drawn region by replicating the nearest edge pixel (in place). */
export function padPatchEdges(pixels, region) {
  const x0 = region.destX, x1 = region.destX + region.sourceWidth - 1;
  const y0 = region.destY, y1 = region.destY + region.sourceHeight - 1;
  for (let y = 0; y < PATCH; y++) {
    const sy = clamp(y, y0, y1);
    for (let x = 0; x < PATCH; x++) {
      if (x >= x0 && x <= x1 && y >= y0 && y <= y1) continue;
      const sx = clamp(x, x0, x1);
      const from = (sy * PATCH + sx) * 4, to = (y * PATCH + x) * 4;
      pixels[to] = pixels[from]; pixels[to + 1] = pixels[from + 1]; pixels[to + 2] = pixels[from + 2]; pixels[to + 3] = 255;
    }
  }
  return pixels;
}

/** RGBA bytes → planar float32 NCHW in [0,1]. Pass `out` to reuse one buffer for every tile. */
export function toNchw(rgba, out) {
  const plane = PATCH * PATCH;
  const tensor = out || new Float32Array(plane * 3);
  for (let i = 0, p = 0; i < plane; i++, p += 4) {
    tensor[i] = rgba[p] / 255;
    tensor[plane + i] = rgba[p + 1] / 255;
    tensor[plane * 2 + i] = rgba[p + 2] / 255;
  }
  return tensor;
}

/** 4× model output → 2× RGBA for the tile core only (halo discarded), by exact 2×2 box average. */
export function downsampleCore(output, dims, coreWidth, coreHeight) {
  const [batch, channels, outH, outW] = dims;
  if (batch !== 1 || channels !== 3 || outW !== PATCH * MODEL_SCALE || outH !== PATCH * MODEL_SCALE) {
    throw new Error("Unexpected model output shape: " + dims.join("×") + ". Expected 4× RGB output.");
  }
  const resultW = coreWidth * OUTPUT_SCALE, resultH = coreHeight * OUTPUT_SCALE;
  const rgba = new Uint8ClampedArray(resultW * resultH * 4);
  const channelSize = outW * outH;
  const start = HALO * MODEL_SCALE;
  for (let y = 0; y < resultH; y++) {
    const sy = start + y * 2;
    for (let x = 0; x < resultW; x++) {
      const sx = start + x * 2;
      const i00 = sy * outW + sx, i01 = i00 + 1, i10 = i00 + outW, i11 = i10 + 1;
      const dest = (y * resultW + x) * 4;
      for (let c = 0; c < 3; c++) {
        const base = c * channelSize;
        rgba[dest + c] = clamp((output[base + i00] + output[base + i01] + output[base + i10] + output[base + i11]) * 63.75, 0, 255);
      }
      rgba[dest + 3] = 255;
    }
  }
  return rgba;
}

/** Turn a thrown value into { kind, message } so the UI can say what actually went wrong. */
export function classifyFailure(error, stage) {
  const message = error && error.message ? String(error.message) : String(error);
  if (/out of memory|oom\b|memory access out of bounds|allocation failed|array buffer allocation|invalid array length|cannot allocate|failed to allocate|could not allocate|std::bad_alloc|WebAssembly\.Memory/i.test(message) ||
      (error && error.name === "RangeError")) return { kind: "out-of-memory", message };
  if (stage === "integrity") return { kind: "integrity", message };
  if ((stage === "runtime-import" || stage === "model-download") && /failed to fetch|networkerror|load failed|HTTP \d+|dynamically imported module|importing a module script/i.test(message)) return { kind: "network", message };
  return { kind: "unknown", message };
}
