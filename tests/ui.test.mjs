// Drives the REAL ai-enhancement.js + memory-profile.js against the REAL markup from index.html inside jsdom.
// The Worker, createImageBitmap and canvas 2D context are stubs — this tests UI/safety logic, not rendering or inference.
import assert from "node:assert/strict";
import fs from "node:fs";
import { JSDOM } from "jsdom";
import { test, done } from "./harness.mjs";

const root = new URL("../", import.meta.url);
const html = fs.readFileSync(new URL("index.html", root), "utf8");
const memorySrc = fs.readFileSync(new URL("memory-profile.js", root), "utf8");
const aiSrc = fs.readFileSync(new URL("ai-enhancement.js", root), "utf8");
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

class FakeWorker {
  static last = null;
  constructor(url, opts) { this.url = String(url); this.opts = opts; this.sent = []; this.terminated = false; FakeWorker.last = this; }
  postMessage(m) { this.sent.push(m); }
  terminate() { this.terminated = true; }
  emit(data) { this.onmessage && this.onmessage({ data }); }
}

function boot({ deviceMemory = 2, search = "", seed = {}, withMemoryModule = true } = {}) {
  const dom = new JSDOM(html, { url: "https://pixelforge.test/" + search, runScripts: "outside-only", pretendToBeVisual: true,
    beforeParse(w) { for (const [k, v] of Object.entries(seed)) w.sessionStorage.setItem(k, v); } });
  const w = dom.window;
  Object.defineProperty(w.navigator, "deviceMemory", { value: deviceMemory, configurable: true });
  const calls = { getContext: [], bitmaps: [] };
  w.HTMLCanvasElement.prototype.getContext = function () {
    calls.getContext.push(this.id || "(anon)");
    return { drawImage() {}, clearRect() {}, putImageData() {}, imageSmoothingEnabled: true, imageSmoothingQuality: "high" };
  };
  w.ImageData = class { constructor(d, width, height) { this.data = d; this.width = width; this.height = height; } };
  w.createImageBitmap = async c => { const b = { width: c.width, height: c.height, closed: false, close() { this.closed = true; } }; calls.bitmaps.push(b); return b; };
  w.PixelforgeExportEngine = { download: async () => {} };
  w.Worker = FakeWorker;
  const capture = w.document.createElement("canvas");
  w.PixelforgeCurrentCapture = () => capture;
  if (withMemoryModule) w.eval(memorySrc);
  w.eval(aiSrc);
  const $ = id => w.document.getElementById(id);
  return { w, $, calls, capture, setCapture(width, height) { capture.width = width; capture.height = height; } };
}
const openStudio = async ctx => { ctx.$("aiEnhance").click(); await tick(); };
const opts = ctx => [...ctx.$("aiSize").options].map(o => ({ id: o.value, disabled: o.disabled, text: o.textContent }));

console.log("UI behaviour (jsdom, stubbed worker/canvas)");
await test("itel-like device (2 GB class), 2118×3200 capture: p1024 recommended+selected, p1600/full disabled, Run enabled, WASM default", async () => {
  const c = boot(); c.setCapture(2118, 3200); await openStudio(c);
  const o = opts(c); console.log("        " + o.map(x => x.id + (x.disabled ? "(blocked)" : "")).join("  ") + "  → selected " + c.$("aiSize").value);
  assert.deepEqual(o.map(x => x.id), ["p512", "p800", "p1024", "p1600", "full"]);
  assert.deepEqual(o.filter(x => x.disabled).map(x => x.id), ["p1600", "full"]);
  assert.equal(c.$("aiSize").value, "p1024"); assert.match(o.find(x => x.id === "p1024").text, /recommended/);
  assert.equal(c.$("aiRun").disabled, false); assert.equal(c.$("aiBackend").value, "wasm");
  assert.match(c.$("aiEstimate").textContent, /678×1024 → 1356×2048.*Estimated peak 108 MiB.*budget 128 MiB/);
  assert.match(c.$("aiDiag").textContent, /Device memory.*: 2 GB/); assert.match(c.$("aiDiag").textContent, /Original capture \(read-only\): 25\.9 MiB/);
});
await test("a blocked size can't be run: forcing the select to p1600 then clicking Run does not start a worker", async () => {
  const c = boot(); c.setCapture(2118, 3200); await openStudio(c); FakeWorker.last = null;
  c.$("aiSize").querySelector('option[value="p1600"]').disabled = false;       // simulate a tampered/stale UI
  c.$("aiSize").value = "p1600"; c.$("aiRun").disabled = false; c.$("aiRun").click(); await tick(20);
  assert.equal(FakeWorker.last, null); assert.equal(c.$("aiSize").value, "p1024");
});
await test("capture too large for every profile: Run disabled with a plain explanation (no bypass)", async () => {
  const c = boot(); c.setCapture(5000, 5000); await openStudio(c);
  assert.equal(c.$("aiRun").disabled, true); assert.match(c.$("aiEstimate").textContent, /No processing size fits.*not bypassed/);
  assert.ok(opts(c).every(x => x.disabled));
});
await test("smaller-than-1600 capture (1059×1600) offers full resolution as the recommended size", async () => {
  const c = boot(); c.setCapture(1059, 1600); await openStudio(c);
  assert.equal(c.$("aiSize").value, "full"); assert.equal(c.$("aiRun").disabled, false);
});
await test("8 GB-class device keeps a larger budget (256 MiB) and allows 1600 px for the same capture", async () => {
  const c = boot({ deviceMemory: 8 }); c.setCapture(2118, 3200); await openStudio(c);
  assert.equal(c.$("aiSize").value, "p1600"); assert.equal(c.$("aiBackend").value, "auto");
});
await test("?backend=wasm|auto overrides the default", async () => {
  assert.equal(boot({ deviceMemory: 8, search: "?backend=wasm" }).$("aiBackend").value, "wasm");
  assert.equal(boot({ deviceMemory: 2, search: "?backend=auto" }).$("aiBackend").value, "auto");
});
await test("Run: worker gets WASM backend, lowMemory flag and a 678×1024 bitmap; original canvas untouched; success enables downloads and shows diagnostics", async () => {
  const c = boot(); c.setCapture(2118, 3200); await openStudio(c); c.calls.getContext.length = 0;
  c.$("aiRun").click(); await tick(20);
  const wk = FakeWorker.last; assert.ok(wk, "worker created"); assert.match(wk.opts.type, /module/);
  const run = wk.sent.find(m => m.type === "run");
  assert.equal(run.backend, "wasm"); assert.equal(run.lowMemory, true); assert.equal(run.bitmap.width, 678); assert.equal(run.bitmap.height, 1024);
  assert.equal(c.capture.width, 2118); assert.equal(c.capture.height, 3200);
  wk.emit({ type: "ready", provider: "wasm", outputWidth: 1356, outputHeight: 2048, total: 56 });
  wk.emit({ type: "tile", x: 0, y: 0, width: 256, height: 256, buffer: new ArrayBuffer(256 * 256 * 4) });
  wk.emit({ type: "complete", provider: "wasm", outputWidth: 1356, outputHeight: 2048, total: 56,
    diag: { provider: "wasm", runtime: "wasm bundle", tiles: 56, modelMs: 900, sessionMs: 700, modelBytes: 4900000, firstTileMs: 800, avgTileMs: 650, maxTileMs: 900, totalTileSeconds: 36.4, jsHeapUsedMiB: 41.2, lowMemoryOptions: true } });
  assert.equal(c.$("aiJpg").disabled, false); assert.equal(c.$("aiPng").disabled, false);
  assert.match(c.$("aiStatus").textContent, /complete · WASM/); assert.match(c.$("aiInfo").textContent, /original preserved/);
  assert.match(c.$("aiDiag").textContent, /Last run: WASM.*56 tiles.*first\/avg\/max 800\/650\/900 ms/);
  assert.equal(c.w.sessionStorage.getItem("pf_ai_run_edge"), null);
  assert.equal(c.calls.bitmaps[0].closed, false);   // ownership was transferred to the (fake) worker, which closes it
});
await test("out-of-memory from the worker: stage + cause shown, size recorded, p1024 blocked, p800 selected next", async () => {
  const c = boot(); c.setCapture(2118, 3200); await openStudio(c); c.$("aiRun").click(); await tick(20);
  assert.equal(c.w.sessionStorage.getItem("pf_ai_run_edge"), "1024");       // run marker set while running
  FakeWorker.last.emit({ type: "error", stage: "inference", stageLabel: "running tiles", kind: "out-of-memory", provider: "wasm", message: "memory access out of bounds" });
  const s = c.$("aiStatus").textContent; console.log("        status: " + s);
  assert.match(s, /failed while running tiles \(WASM\): memory access out of bounds\. The browser ran out of memory at 1024 px/);
  assert.equal(c.w.sessionStorage.getItem("pf_ai_fail_edge"), "1024"); assert.equal(c.w.sessionStorage.getItem("pf_ai_run_edge"), null);
  assert.equal(opts(c).find(x => x.id === "p1024").disabled, true); assert.equal(c.$("aiSize").value, "p800");
  assert.equal(c.$("aiRun").disabled, false); assert.match(c.$("aiDiag").textContent, /Last error: \[inference \/ out-of-memory\]/);
});
await test("model download / integrity / runtime-import errors are reported with their own stage text", async () => {
  for (const [stage, label, kind, msg, expect] of [
    ["model-download", "downloading the model", "network", "Failed to fetch", /downloading the model.*Failed to fetch.*Check the connection/],
    ["integrity", "verifying the model", "integrity", "Downloaded model failed its pinned SHA-256 integrity check.", /verifying the model.*SHA-256.*rejected and not used/],
    ["session-create", "creating the inference session", "unknown", "no available backend found", /creating the inference session.*no available backend/]]) {
    const c = boot(); c.setCapture(2118, 3200); await openStudio(c); c.$("aiRun").click(); await tick(20);
    FakeWorker.last.emit({ type: "error", stage, stageLabel: label, kind, provider: "wasm", message: msg });
    assert.match(c.$("aiStatus").textContent, expect); assert.equal(c.w.sessionStorage.getItem("pf_ai_fail_edge"), null);   // non-memory errors don't shrink sizes
  }
});
await test("worker fails to start (e.g. module worker / CDN blocked): clear message, UI recovers", async () => {
  const c = boot(); c.setCapture(2118, 3200); await openStudio(c); c.$("aiRun").click(); await tick(20);
  FakeWorker.last.onerror({ message: "" });
  assert.match(c.$("aiStatus").textContent, /starting the AI worker.*module workers/); assert.equal(c.$("aiRun").disabled, false); assert.equal(c.$("aiClose").disabled, false);
});
await test("interrupted previous run (tab killed mid-run) caps sizes on the next load and tells the user", async () => {
  const c = boot({ seed: { pf_ai_run_edge: "1024" } }); c.setCapture(2118, 3200); await openStudio(c);
  assert.match(c.$("aiStatus").textContent, /previous AI run did not finish.*1024 px/);
  assert.equal(opts(c).find(x => x.id === "p1024").disabled, true); assert.equal(c.$("aiSize").value, "p800");
});
await test("cancel and close clear the in-progress marker and terminate the worker", async () => {
  const c = boot(); c.setCapture(2118, 3200); await openStudio(c); c.$("aiRun").click(); await tick(20);
  c.$("aiCancel").click(); assert.equal(c.w.sessionStorage.getItem("pf_ai_run_edge"), null); await tick(350); assert.equal(FakeWorker.last.terminated, true);
  c.$("aiRun").click(); await tick(20); assert.equal(c.w.sessionStorage.getItem("pf_ai_run_edge"), "1024");
  c.$("aiClose").disabled = false; c.$("aiClose").click(); assert.equal(c.w.sessionStorage.getItem("pf_ai_run_edge"), null);
});
await test("if memory-profile.js fails to load, AI Enhance stays disabled with an explanation (check can't be skipped)", async () => {
  const c = boot({ withMemoryModule: false });
  assert.equal(c.$("aiEnhance").disabled, true); assert.match(c.$("aiStatus").textContent, /memory safety module/);
});
await test("v0.3 pieces still present in index.html: camera, Photo Studio, export, capture hooks", async () => {
  for (const id of ["shutter", "flip", "retake", "download", "sApply", "sJpg", "sPng", "sPanel", "pvMode", "infoBtn", "tRear", "tFront", "tRaw"]) assert.ok(html.includes('id="' + id + '"'), id);
  for (const needle of ["CameraEngine", "CaptureEngine", "ExportEngine", "Camera Controls Engine (v0.2)", "Photo Studio worker (v0.3)", "window.PixelforgeCurrentCapture"]) assert.ok(html.includes(needle), needle);
});
done();
