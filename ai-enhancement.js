"use strict";

(() => {
  const MODEL_URL = "https://huggingface.co/Heliosoph/realesrgan-onnx/resolve/488e5dda07333179f229a6205d92135eea4c25e9/realesr-general-x4v3.onnx?download=true";
  const ORT_VERSION = "1.30.0";
  const APP_VERSION = "v0.4.1";
  const SMALL_LONG_EDGE = 1600;
  const MP = window.PixelforgeMemory;           // memory-profile.js (loaded before this file)
  const MiB = 1024 * 1024;
  const MAX_OUTPUT_EDGE = MP ? MP.MAX_OUTPUT_EDGE : 8192;
  const $ = id => document.getElementById(id);
  const store = (() => { try { return window.sessionStorage; } catch (_) { return null; } })();

  const AIEnhancementEngine = Object.freeze({
    modelUrl: MODEL_URL,
    runtimeVersion: ORT_VERSION,
    tileCore: 128,
    halo: 16,
    smallLongEdge: SMALL_LONG_EDGE,
    maxOutputEdge: MAX_OUTPUT_EDGE,
    memoryBudgetBytes() { return MP.budgetBytes(navigator.deviceMemory); },
    // Legacy modes ("full"/"small") kept for compatibility; profile ids (p512, p800, p1024, p1600) are the v0.4.1 way.
    dimensions(width, height, mode) {
      if (mode === "full") return { width, height, scale: 1 };
      const profile = MP.PROFILES.find(p => p.id === mode) || MP.PROFILES.find(p => p.id === "p1600");
      return MP.dimensionsFor(profile, width, height);
    },
    estimateBytes(width, height, sourceWidth = width, sourceHeight = height) { return MP.estimateBytes(width, height, sourceWidth, sourceHeight); },
    exceedsCanvasLimit(width, height) { return MP.exceedsCanvasLimit(width, height); },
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
      original: $("aiOriginal"), result: $("aiResult"), split: $("aiSplit"), backend: $("aiBackend"), diag: $("aiDiag")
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
    let plan = null;              // MemoryProfile plan for the open capture
    let runInfo = null;           // { longEdge, id } of the run in progress
    let lastRunDiag = null, lastError = null;
    const startupNote = (() => {
      const edge = MP ? MP.recoverInterruptedRun(store) : null;
      return edge ? "The previous AI run did not finish (the browser or Android probably ran out of memory at " + edge + " px). Sizes of " + edge + " px and above are blocked for the rest of this session." : "";
    })();

    function formatMB(bytes) { return (bytes / MiB).toFixed(0) + " MiB"; }
    function buildPlan() {
      plan = MP.plan(source.width, source.height, { budget: AIEnhancementEngine.memoryBudgetBytes(), capLongEdge: MP.readFailureCap(store) });
    }
    function selectedOption() { return plan && plan.options.find(o => o.id === els.size.value) || null; }
    function selectedDimensions() {
      const o = selectedOption();
      return o ? { width: o.width, height: o.height, scale: o.scale } : null;
    }
    function populateOptions(keepId) {
      els.size.textContent = "";
      for (const o of plan.options) {
        const el = document.createElement("option");
        el.value = o.id;
        el.disabled = !o.allowed;
        el.textContent = o.label + " · " + o.width + "×" + o.height + " → " + o.outputWidth + "×" + o.outputHeight + " · ~" + formatMB(o.estimate.total) +
          (o.allowed ? (o.id === plan.recommendedId ? " · recommended" : "") : " · too large for this device");
        els.size.appendChild(el);
      }
      const keep = plan.options.find(o => o.id === keepId && o.allowed);
      els.size.value = keep ? keep.id : (plan.recommendedId || plan.options[0].id);
    }
    function updateMemory() {
      if (!source || !plan) return;
      const budget = plan.budget;
      const o = selectedOption();
      let text, warn;
      if (!plan.recommendedId) {
        const smallest = plan.options[0];
        text = "No processing size fits this device's memory budget (the smallest, " + smallest.width + "×" + smallest.height + ", needs about " + formatMB(smallest.estimate.total) +
          " against a " + formatMB(budget) + " budget). AI enhancement stays disabled; the memory check is not bypassed. Try a smaller capture.";
        warn = true;
      } else {
        const outputW = o.outputWidth, outputH = o.outputHeight;
        warn = !o.allowed || !originalReady;
        text = "Processing copy " + o.width + "×" + o.height + " → " + outputW + "×" + outputH + " (2×). Estimated peak " + formatMB(o.estimate.total) + "; conservative budget " + formatMB(budget) + ". " +
          (o.allowed ? "Within the app limit; actual browser memory varies, so the app does not assume today's free RAM stays free." : o.reason + " Choose a smaller size.");
      }
      els.estimate.textContent = text;
      els.estimate.classList.toggle("warn", warn);
      els.run.disabled = busy || !source || !originalReady || !o || !o.allowed;
      renderDiag();
    }
    function renderDiag() {
      if (!els.diag) return;
      const L = ["PIXELFORGE AI " + APP_VERSION + " diagnostics",
        "Device memory (navigator.deviceMemory, coarse): " + (navigator.deviceMemory || "not reported") + " GB · CPU threads: " + (navigator.hardwareConcurrency || "?") +
          " · cross-origin isolated: " + !!window.crossOriginIsolated + " · WebGPU API: " + !!navigator.gpu,
        "Browser: " + navigator.userAgent];
      if (source && plan) {
        const o = selectedOption();
        const cap = MP.readFailureCap(store);
        L.push("Capture: " + source.width + "×" + source.height + " · budget " + formatMB(plan.budget) + " · recommended: " + (plan.recommendedId || "none") +
          (isFinite(cap) ? " · failure cap this session: " + cap + " px" : ""));
        if (o) {
          L.push("Selected: " + o.id + " " + o.width + "×" + o.height + " → " + o.outputWidth + "×" + o.outputHeight + " · estimate " + formatMB(o.estimate.total) + " (" + (o.allowed ? "allowed" : "blocked") + ")");
          for (const it of o.estimate.items) L.push("   " + it.label + ": " + (it.bytes / MiB).toFixed(1) + " MiB");
        }
        L.push("Backend setting: " + els.backend.value + (els.backend.value === "wasm" ? " (WASM only)" : " (WebGPU if available, else WASM)"));
      }
      if (lastRunDiag) {
        const d = lastRunDiag;
        L.push("Last run: " + d.provider.toUpperCase() + " · " + d.runtime + " · " + d.tiles + " tiles · model " + (d.modelBytes / MiB).toFixed(1) + " MiB in " + d.modelMs + " ms · session " + d.sessionMs + " ms" +
          " · tiles first/avg/max " + d.firstTileMs + "/" + d.avgTileMs + "/" + d.maxTileMs + " ms · total " + d.totalTileSeconds + " s" +
          (d.jsHeapUsedMiB != null ? " · JS heap " + d.jsHeapUsedMiB + " MiB" : "") + (d.lowMemoryOptions ? " · low-memory session options" : ""));
      }
      if (lastError) L.push("Last error: [" + lastError.stage + " / " + lastError.kind + "] " + lastError.message);
      els.diag.textContent = L.join("\n");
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
      lastRunDiag = null; lastError = null;
      buildPlan();
      populateOptions(null);
      els.dialog.classList.add("on");
      try { copyOriginal(source, selectedDimensions()); }
      catch (error) { statusError(error.message); }
      updateMemory();
      layout();
      setProgress(0, startupNote || (plan.recommendedId ? "Ready. Real-ESRGAN x4v3 inference will create a separate 2× output." : "AI enhancement is disabled for this capture: no processing size fits the memory budget."));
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
      // Safety check is re-evaluated at click time against a fresh plan (budget + session failure cap); it is never skipped.
      const chosenId = els.size.value;
      buildPlan();
      const chosen = plan.options.find(o => o.id === chosenId);
      if (!chosen || !chosen.allowed) { populateOptions(null); updateMemory(); return; }
      const dims = { width: chosen.width, height: chosen.height, scale: chosen.scale };
      runInfo = { id: chosen.id, longEdge: chosen.longEdge };
      lastRunDiag = null; lastError = null;
      MP.markRunStart(store, chosen.longEdge);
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
              closeWorker(true);
              failRun({ stage: "result-canvas", stageLabel: "allocating the 2× result canvas", kind: /allocat|memory|size/i.test(error.message) ? "out-of-memory" : "unknown", provider: message.provider, message: error.message });
            }
          } else if (message.type === "tile") {
            try {
              const pixels = new Uint8ClampedArray(message.buffer);
              const image = new ImageData(pixels, message.width, message.height);
              els.result.getContext("2d").putImageData(image, message.x, message.y);
            } catch (error) {
              closeWorker(true);
              failRun({ stage: "tile-write", stageLabel: "writing an enhanced tile", kind: "unknown", provider: message.provider, message: "Could not write an enhanced tile: " + error.message });
            }
          } else if (message.type === "reset") {
            if (outputInfo) els.result.getContext("2d").clearRect(0, 0, outputInfo.width, outputInfo.height);
            setProgress(0.2, message.detail + " · WASM");
          } else if (message.type === "complete") {
            MP.markRunEnd(store); lastRunDiag = message.diag || null;
            hasResult = true;
            els.cmp.classList.add("has");
            els.jpg.disabled = els.png.disabled = false;
            els.info.textContent = "Original " + source.width + "×" + source.height + " → AI 2× " + message.outputWidth + "×" + message.outputHeight +
              " · " + providerName(message.provider) + " · original preserved";
            setProgress(1, "AI enhancement complete · " + providerName(message.provider) + " · drag the divider to compare");
            closeWorker(false); finishUI(); layout();
          } else if (message.type === "cancelled") {
            MP.markRunEnd(store);
            closeWorker(false); finishUI();
            setProgress(0, "AI enhancement cancelled. The original photo is unchanged.");
          } else if (message.type === "error") {
            failRun({ stage: message.stage, stageLabel: message.stageLabel, kind: message.kind, provider: message.provider, message: message.message });
          }
        };
        activeWorker.onerror = event => {
          if (runId !== currentRun || worker !== activeWorker) return;
          failRun({ stage: "worker-start", stageLabel: "starting the AI worker", kind: "unknown", provider: "",
            message: (event && event.message) || "The AI worker could not start. Check HTTPS, CDN/model access and browser support (module workers)." });
        };
        activeWorker.onmessageerror = () => {
          if (runId !== currentRun || worker !== activeWorker) return;
          failRun({ stage: "worker-message", stageLabel: "receiving data from the AI worker", kind: "unknown", provider: "", message: "A message from the AI worker could not be read." });
        };
        activeWorker.postMessage({ type: "run", runId, bitmap, backend: els.backend.value, lowMemory: plan.budget <= 128 * MiB }, [bitmap]);
        els.run.textContent = "Enhancing…";
      } catch (error) {
        if (runId === currentRun) {
          const text = String(error && error.message || error);
          failRun({ stage: "prepare", stageLabel: "preparing the processing copy", kind: /memory|allocation|array/i.test(text) ? "out-of-memory" : "unknown", provider: "", message: text });
        }
      }
    }
    // One place that turns every failure into a specific message, records out-of-memory against the size that failed, and cleans up.
    function failRun(f) {
      MP.markRunEnd(store);
      lastError = { stage: f.stage, kind: f.kind, message: f.message };
      let text = "AI enhancement failed while " + f.stageLabel + (f.provider ? " (" + providerName(f.provider) + ")" : "") + ": " + f.message;
      if (!/[.!?]$/.test(text)) text += ".";
      if (f.kind === "out-of-memory" && runInfo) {
        MP.recordFailure(store, runInfo.longEdge);
        text += " The browser ran out of memory at " + runInfo.longEdge + " px, so that size and larger are blocked for this session. Pick a smaller size.";
      } else if (f.kind === "network") text += " Check the connection: the model and ONNX Runtime download from Hugging Face and jsDelivr.";
      else if (f.kind === "integrity") text += " The file was rejected and not used.";
      setProgress(0, text);
      clearOutput(); closeWorker(false); finishUI();
      if (source) { const keep = els.size.value; buildPlan(); populateOptions(keep); updateMemory(); }
    }
    async function download(format) {
      if (!hasResult || !els.result.width || !window.PixelforgeExportEngine) return;
      try {
        await window.PixelforgeExportEngine.download(els.result,
          "pixelforge-ai-2x-" + els.result.width + "x" + els.result.height + "-" + Date.now() + (format === "png" ? ".png" : ".jpg"), format);
      } catch (error) { setProgress(1, "AI export failed: " + error.message); }
    }
    function close() {
      MP.markRunEnd(store);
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
      MP.markRunEnd(store);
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

    // WASM-only is the default on low-memory devices: WebGPU buffers are not covered by the byte estimate. ?backend=wasm|auto overrides.
    (() => {
      const q = new URLSearchParams(window.location.search).get("backend");
      const low = MP && AIEnhancementEngine.memoryBudgetBytes() <= 128 * MiB;
      els.backend.value = q === "wasm" || q === "auto" ? q : (low ? "wasm" : "auto");
      els.backend.addEventListener("change", renderDiag);
    })();
    if (!MP) {
      els.open.disabled = true;
      els.open.title = "memory-profile.js did not load, so the memory safety check is unavailable.";
      els.status.textContent = "AI enhancement is disabled: the memory safety module (memory-profile.js) failed to load.";
    } else if (!window.PixelforgeExportEngine || !window.createImageBitmap || typeof Worker === "undefined") {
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
