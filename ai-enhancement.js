"use strict";

(() => {
  const MODEL_URL = "https://huggingface.co/Heliosoph/realesrgan-onnx/resolve/488e5dda07333179f229a6205d92135eea4c25e9/realesr-general-x4v3.onnx?download=true";
  const ORT_VERSION = "1.30.0";
  const SMALL_LONG_EDGE = 1600;
  const MAX_OUTPUT_EDGE = 8192;
  const MiB = 1024 * 1024;
  const $ = id => document.getElementById(id);

  const AIEnhancementEngine = Object.freeze({
    modelUrl: MODEL_URL,
    runtimeVersion: ORT_VERSION,
    tileCore: 128,
    halo: 16,
    smallLongEdge: SMALL_LONG_EDGE,
    maxOutputEdge: MAX_OUTPUT_EDGE,
    memoryBudgetBytes() {
      const gb = Number(navigator.deviceMemory) || 0;
      if (gb && gb <= 2) return 128 * MiB;
      if (gb >= 8) return 256 * MiB;
      if (gb >= 4) return 192 * MiB;
      return 128 * MiB;
    },
    dimensions(width, height, mode) {
      if (mode !== "small") return { width, height, scale: 1 };
      const scale = Math.min(1, SMALL_LONG_EDGE / Math.max(width, height));
      return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scale };
    },
    estimateBytes(width, height, sourceWidth = width, sourceHeight = height) {
      // Original capture + same-size comparison preview + processing bitmap + 2x result + runtime/model/tile reserve.
      return sourceWidth * sourceHeight * 4 + width * height * 28 + 64 * MiB;
    },
    exceedsCanvasLimit(width, height) {
      return width * 2 > MAX_OUTPUT_EDGE || height * 2 > MAX_OUTPUT_EDGE;
    },
    createWorker() {
      return new Worker(new URL("./ai-enhancement-worker.js", window.location.href), { type: "module", name: "pixelforge-ai-enhancer" });
    }
  });
  window.RealESRGANEnhancementEngine = AIEnhancementEngine;

  const UI = (() => {
    const els = {
      open: $("aiEnhance"), dialog: $("aiStudio"), close: $("aiClose"), size: $("aiSize"), estimate: $("aiEstimate"),
      info: $("aiInfo"), status: $("aiStatus"), progress: $("aiProgress"), run: $("aiRun"), cancel: $("aiCancel"),
      fit: $("aiFit"), jpg: $("aiJpg"), png: $("aiPng"), cmp: $("aiCmp"), wrap: $("aiCmpWrap"),
      original: $("aiOriginal"), result: $("aiResult"), split: $("aiSplit")
    };
    let source = null;
    let worker = null;
    let currentRun = 0;
    let busy = false;
    let hasResult = false;
    let originalReady = false;
    let zoom1 = false;
    let dragging = false;
    let outputInfo = null;

    function formatMB(bytes) { return (bytes / MiB).toFixed(0) + " MiB"; }
    function selectedDimensions() {
      if (!source) return null;
      return AIEnhancementEngine.dimensions(source.width, source.height, els.size.value);
    }
    function updateMemory() {
      if (!source) return;
      const dims = selectedDimensions();
      const estimate = AIEnhancementEngine.estimateBytes(dims.width, dims.height, source.width, source.height);
      const budget = AIEnhancementEngine.memoryBudgetBytes();
      const tooLarge = estimate > budget || AIEnhancementEngine.exceedsCanvasLimit(dims.width, dims.height) || !originalReady;
      const outputW = dims.width * 2, outputH = dims.height * 2;
      els.estimate.textContent = "Processing copy " + dims.width + "×" + dims.height + " → " + outputW + "×" + outputH +
        " (2×). Estimated peak " + formatMB(estimate) + "; conservative budget " + formatMB(budget) + ". " +
        (tooLarge ? "Choose the smaller processing copy before running." : "Estimate is within the app limit; actual browser/GPU memory varies.");
      els.estimate.classList.toggle("warn", tooLarge);
      els.run.disabled = busy || tooLarge || !source;
      els.size.querySelector('option[value="full"]').disabled =
        AIEnhancementEngine.estimateBytes(source.width, source.height, source.width, source.height) > budget ||
        AIEnhancementEngine.exceedsCanvasLimit(source.width, source.height);
    }
    function setProgress(value, text) {
      const pct = Math.max(0, Math.min(100, Math.round((value || 0) * 100)));
      els.progress.style.width = pct + "%";
      if (text) els.status.textContent = text;
    }
    function providerName(provider) {
      return provider === "webgpu" ? "WebGPU (WASM fallback for unsupported operations)" : "WASM";
    }
    function layout() {
      if (!source) return;
      const dims = outputInfo || selectedDimensions();
      if (!dims) return;
      const outputW = outputInfo ? dims.width : dims.width * 2;
      const outputH = outputInfo ? dims.height : dims.height * 2;
      let cw, ch;
      if (zoom1) {
        const dpr = window.devicePixelRatio || 1;
        cw = outputW / dpr; ch = outputH / dpr;
      } else {
        const k = Math.min((els.wrap.clientWidth - 8) / outputW, (els.wrap.clientHeight - 8) / outputH);
        cw = outputW * k; ch = outputH * k;
      }
      els.cmp.style.width = Math.max(1, cw) + "px";
      els.cmp.style.height = Math.max(1, ch) + "px";
      els.fit.textContent = zoom1 ? "Fit screen" : "View 1:1";
    }
    function copyOriginal(canvas, dims = { width: canvas.width, height: canvas.height }) {
      originalReady = false;
      els.original.width = dims.width;
      els.original.height = dims.height;
      const ctx = els.original.getContext("2d", { alpha: false });
      if (!ctx) throw new Error("Original comparison canvas is not available.");
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(canvas, 0, 0, canvas.width, canvas.height, 0, 0, dims.width, dims.height);
      originalReady = true;
      els.result.width = 0;
      els.result.height = 0;
      els.cmp.classList.remove("has");
      hasResult = false;
      outputInfo = null;
      els.info.textContent = "Original capture " + canvas.width + "×" + canvas.height + " px · comparison preview " + dims.width + "×" + dims.height + " px · source unchanged";
      els.jpg.disabled = els.png.disabled = true;
    }
    function open(canvas) {
      if (!canvas || !canvas.width || !canvas.height) return;
      closeWorker(false);
      source = canvas;
      zoom1 = false;
      els.size.value = "full";
      const fullBudget = AIEnhancementEngine.memoryBudgetBytes();
      if (AIEnhancementEngine.estimateBytes(canvas.width, canvas.height, canvas.width, canvas.height) > fullBudget ||
          AIEnhancementEngine.exceedsCanvasLimit(canvas.width, canvas.height)) els.size.value = "small";
      els.dialog.classList.add("on");
      try { copyOriginal(source, selectedDimensions()); }
      catch (error) { statusError(error.message); }
      updateMemory();
      layout();
      setProgress(0, "Ready. Real-ESRGAN x4v3 inference will create a separate 2× output.");
      window.addEventListener("resize", layout);
    }
    function finishUI() {
      busy = false;
      els.cancel.hidden = true;
      els.close.disabled = false;
      els.size.disabled = false;
      els.run.textContent = "Run AI enhancement (2×)";
      updateMemory();
    }
    function clearOutput() {
      els.result.width = 0;
      els.result.height = 0;
      els.cmp.classList.remove("has");
      hasResult = false;
      outputInfo = null;
      els.jpg.disabled = els.png.disabled = true;
      els.info.textContent = source ? "Original " + source.width + "×" + source.height + " px · original capture remains unchanged" : "";
    }
    function statusError(message) {
      setProgress(0, "AI enhancement failed: " + message);
    }
    function closeWorker(cancel) {
      if (!worker) return;
      const old = worker;
      worker = null;
      if (cancel) {
        try { old.postMessage({ type: "cancel", runId: currentRun }); } catch (_) {}
      }
      setTimeout(() => { try { old.terminate(); } catch (_) {} }, cancel ? 300 : 0);
    }
    async function makeBitmap(canvas, dims) {
      if (dims.width === canvas.width && dims.height === canvas.height) return createImageBitmap(canvas);
      const copy = document.createElement("canvas");
      copy.width = dims.width; copy.height = dims.height;
      const ctx = copy.getContext("2d", { alpha: false });
      if (!ctx) throw new Error("Could not create the smaller processing copy.");
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(canvas, 0, 0, dims.width, dims.height);
      const bitmap = await createImageBitmap(copy);
      copy.width = 0; copy.height = 0;
      return bitmap;
    }
    async function run() {
      if (busy || !source || !originalReady) return;
      const dims = selectedDimensions();
      const estimated = AIEnhancementEngine.estimateBytes(dims.width, dims.height, source.width, source.height);
      if (estimated > AIEnhancementEngine.memoryBudgetBytes() || AIEnhancementEngine.exceedsCanvasLimit(dims.width, dims.height)) {
        updateMemory(); return;
      }
      busy = true;
      hasResult = false;
      els.run.disabled = true;
      els.run.textContent = "Preparing…";
      els.cancel.hidden = false;
      els.close.disabled = true;
      els.size.disabled = true;
      els.jpg.disabled = els.png.disabled = true;
      clearOutput();
      setProgress(0.01, "Preparing read-only processing copy…");
      const runId = ++currentRun;
      try {
        const bitmap = await makeBitmap(source, dims);
        if (runId !== currentRun || !els.dialog.classList.contains("on")) { bitmap.close(); return; }
        worker = AIEnhancementEngine.createWorker();
        const activeWorker = worker;
        activeWorker.onmessage = event => {
          if (runId !== currentRun || worker !== activeWorker) return;
          const message = event.data || {};
          if (message.type === "progress") {
            const provider = message.provider ? " · " + providerName(message.provider) : "";
            setProgress(message.progress, (message.detail || "Processing…") + provider);
          } else if (message.type === "provider") {
            setProgress(0.18, message.detail + " · WASM");
          } else if (message.type === "ready") {
            try {
              els.result.width = message.outputWidth;
              els.result.height = message.outputHeight;
              outputInfo = { width: message.outputWidth, height: message.outputHeight };
              const ctx = els.result.getContext("2d", { alpha: false, willReadFrequently: false });
              if (!ctx) throw new Error("Could not allocate the 2× result canvas.");
              ctx.clearRect(0, 0, message.outputWidth, message.outputHeight);
              els.info.textContent = "AI result " + message.outputWidth + "×" + message.outputHeight + " px · " + providerName(message.provider) +
                " · " + message.total + " serial tiles";
              layout();
              setProgress(0.2, "Enhancing tile 0 of " + message.total + " · " + providerName(message.provider));
            } catch (error) {
              statusError(error.message);
              closeWorker(true);
              finishUI();
            }
          } else if (message.type === "tile") {
            try {
              const pixels = new Uint8ClampedArray(message.buffer);
              const image = new ImageData(pixels, message.width, message.height);
              els.result.getContext("2d").putImageData(image, message.x, message.y);
            } catch (error) {
              statusError("Could not write an enhanced tile: " + error.message);
              closeWorker(true); finishUI();
            }
          } else if (message.type === "reset") {
            if (outputInfo) els.result.getContext("2d").clearRect(0, 0, outputInfo.width, outputInfo.height);
            setProgress(0.2, message.detail + " · WASM");
          } else if (message.type === "complete") {
            hasResult = true;
            els.cmp.classList.add("has");
            els.jpg.disabled = els.png.disabled = false;
            els.info.textContent = "Original " + source.width + "×" + source.height + " → AI 2× " + message.outputWidth + "×" + message.outputHeight +
              " · " + providerName(message.provider) + " · original preserved";
            setProgress(1, "AI enhancement complete · " + providerName(message.provider) + " · drag the divider to compare");
            closeWorker(false); finishUI(); layout();
          } else if (message.type === "cancelled") {
            closeWorker(false); finishUI();
            setProgress(0, "AI enhancement cancelled. The original photo is unchanged.");
          } else if (message.type === "error") {
            statusError((message.provider ? providerName(message.provider) + ": " : "") + message.message);
            clearOutput(); closeWorker(false); finishUI();
          }
        };
        activeWorker.onerror = event => {
          if (runId !== currentRun || worker !== activeWorker) return;
          statusError(event.message || "AI worker failed to start. Check HTTPS, CDN/model access, and browser support.");
          clearOutput(); closeWorker(false); finishUI();
        };
        activeWorker.postMessage({ type: "run", runId, bitmap }, [bitmap]);
        els.run.textContent = "Enhancing…";
      } catch (error) {
        if (runId === currentRun) {
          statusError(error.message || String(error));
          finishUI();
        }
      }
    }
    async function download(format) {
      if (!hasResult || !els.result.width || !window.PixelforgeExportEngine) return;
      try {
        await window.PixelforgeExportEngine.download(els.result,
          "pixelforge-ai-2x-" + els.result.width + "x" + els.result.height + "-" + Date.now() + (format === "png" ? ".png" : ".jpg"), format);
      } catch (error) { setProgress(1, "AI export failed: " + error.message); }
    }
    function close() {
      currentRun++;
      closeWorker(true);
      window.removeEventListener("resize", layout);
      els.dialog.classList.remove("on");
      els.original.width = els.original.height = 0;
      els.result.width = els.result.height = 0;
      els.cmp.classList.remove("has");
      source = null; outputInfo = null; hasResult = false; zoom1 = false;
      originalReady = false;
      els.jpg.disabled = els.png.disabled = true;
      busy = false;
      els.cancel.hidden = true;
      els.close.disabled = false;
      els.size.disabled = false;
      els.run.disabled = false;
    }

    els.size.addEventListener("change", () => {
      if (source) {
        try {
          copyOriginal(source, selectedDimensions());
          clearOutput();
          layout();
          setProgress(0, "Ready. Real-ESRGAN x4v3 inference will create a separate 2× output.");
        } catch (error) { statusError(error.message); }
      }
      updateMemory();
    });
    els.run.addEventListener("click", run);
    els.close.addEventListener("click", close);
    els.cancel.addEventListener("click", () => {
      if (!busy) return;
      currentRun++;
      closeWorker(true);
      clearOutput();
      busy = false;
      els.cancel.hidden = true;
      els.close.disabled = false;
      els.size.disabled = false;
      els.run.textContent = "Run AI enhancement (2×)";
      updateMemory();
      setProgress(0, "Cancellation requested. The original photo is unchanged.");
    });
    els.fit.addEventListener("click", () => { zoom1 = !zoom1; layout(); });
    els.jpg.addEventListener("click", () => download("jpeg"));
    els.png.addEventListener("click", () => download("png"));
    els.split.addEventListener("pointerdown", event => { dragging = true; els.split.setPointerCapture(event.pointerId); });
    els.split.addEventListener("pointermove", event => {
      if (!dragging) return;
      const rect = els.cmp.getBoundingClientRect();
      if (!rect.width) return;
      els.cmp.style.setProperty("--p", Math.max(0, Math.min(100, (event.clientX - rect.left) / rect.width * 100)) + "%");
    });
    ["pointerup", "pointercancel"].forEach(name => els.split.addEventListener(name, () => { dragging = false; }));
    els.open.addEventListener("click", () => {
      const canvas = window.PixelforgeCurrentCapture && window.PixelforgeCurrentCapture();
      if (canvas) open(canvas);
    });
    window.addEventListener("pagehide", close);

    if (!window.PixelforgeExportEngine || !window.createImageBitmap || typeof Worker === "undefined") {
      els.open.disabled = true;
      els.open.title = "AI enhancement requires a modern HTTPS browser with Web Workers and ImageBitmap.";
      els.status.textContent = "AI enhancement is unavailable in this browser.";
    } else {
      els.open.disabled = false;
    }
    return { open, close };
  })();

  window.PixelforgeAIStudio = UI;
})();
