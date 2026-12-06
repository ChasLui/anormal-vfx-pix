/**
 * GitHub Pages interactive live playground for Anormal VFX Pix.
 * Imports the pure-ESM SDK directly via relative URLs (zero backend, subpath-safe, CSP-clean).
 */
import { createRegistry } from "./sdk/assets/registry.js";
import { compileVfxFile } from "./sdk/core/vfx-file.js";
import { renderClip } from "./sdk/core/pipeline.js";
import { bakeClipAudio } from "./sdk/audio/clip-audio.js";
import { derivePaletteColors } from "./sdk/core/palette-derive.js";
import { inspectVfxRender } from "./sdk/core/inspector.js";
import { remixVfxFile } from "./sdk/core/remix.js";
import {
  composeRenderFramesRgba,
  encodeGifRgbaFrames,
  encodeApngRgbaFrames,
  encodePngRgba,
  packSpriteSheet,
  formatAsepriteJson,
  formatGodotTres,
  formatPhaserAtlas,
  formatUnityAtlas,
  formatCssKeyframes
} from "./sdk/export/index.js";
import { isWasmPixelReady } from "./sdk/core/wasm-pixel.js";
import { getWasmNoisePng } from "./sdk/core/wasm-noise.js";
import { HAS_WASM_AUDIO } from "./sdk/audio/wasm-audio.js";
import { exportMc3dPackZip } from "./sdk/mc3d/pack-builder.js";

const registry = createRegistry([]);

const stageBox = document.getElementById("stage-box");
const canvas = document.getElementById("stage-canvas");
const ctx = canvas.getContext("2d");
const waveCanvas = document.getElementById("wave-canvas");
const wctx = waveCanvas.getContext("2d");
const framesBar = document.getElementById("frames-bar");
const frameReadout = document.getElementById("frame-readout");
const statusPill = document.getElementById("status-pill");
const tplTitle = document.getElementById("tpl-title");
const tplMeta = document.getElementById("tpl-meta");
const tplCount = document.getElementById("tpl-count");
const tplList = document.getElementById("tpl-list");
const paletteGrid = document.getElementById("palette-grid");
const elementGrid = document.getElementById("element-grid");
const mixerCard = document.getElementById("mixer-card");
const perfEngineBadge = document.getElementById("perf-engine-badge");
const btnRunBench = document.getElementById("btn-run-bench");
const btnCancelBench = document.getElementById("btn-cancel-bench");
const benchStatus = document.getElementById("bench-status");
const benchProgressFill = document.getElementById("bench-progress-fill");
const benchEngineEl = document.getElementById("bench-engine");
const benchTotalMsEl = document.getElementById("bench-total-ms");
const benchPixelMsEl = document.getElementById("bench-pixel-ms");
const benchAudioMsEl = document.getElementById("bench-audio-ms");
const benchThroughputEl = document.getElementById("bench-throughput");
const benchAvgMsEl = document.getElementById("bench-avg-ms");
const telGradeEl = document.getElementById("tel-grade");
const telCovEl = document.getElementById("tel-cov");
const telPeakEl = document.getElementById("tel-peak");
const telWarnsEl = document.getElementById("tel-warns");
const hueShiftRange = document.getElementById("hue-shift-range");
const hueShiftVal = document.getElementById("hue-shift-val");
const hueSwatchStrip = document.getElementById("hue-swatch-strip");
const btnOpenInStudio = document.getElementById("btn-open-in-studio");
const btnExpMc3d = document.getElementById("btn-exp-mc3d");

const state = {
  templates: [],
  templateCache: new Map(),
  activeTemplateFile: "",
  baseFileObj: null,
  activeFileObj: null,
  paletteOverride: "",
  elementOverride: "__keep__",
  hueShift: 0,
  remixSeed: 1337,
  remixActive: false,
  whitebox: false,
  scale: 3,
  bg: "checker",
  playing: true,
  audioOn: true,
  dryAudio: false,
  frame: 0,
  accum: 0,
  render: null,
  baked: null,
  inspection: null,
  impactFrames: new Set(),
  audioBuffer: null,
  peaks: null,
  benchmarkRunning: false
};

const ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" };
const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ESC_MAP[ch]);

let audioCtx = null;
let curSrc = null;
let playSeq = 0;
let scratchBuf = null;
let scratchImg = null;
let scratchW = 0;
let scratchH = 0;
let loadSeq = 0;
let benchRunId = 0;

// @section get_engine_caps | 检测浏览器 WASM SIMD128 状态
function getEngineCaps() {
  const pixel = Boolean(isWasmPixelReady());
  const audio = Boolean(HAS_WASM_AUDIO);
  const noise = Boolean(getWasmNoisePng());
  const activeParts = [];
  if (pixel) activeParts.push("Pixel");
  if (audio) activeParts.push("Audio");
  if (noise) activeParts.push("Noise");
  const allWasm = pixel && audio && noise;
  const anyWasm = activeParts.length > 0;
  const shortLabel = pixel && audio
    ? "WASM SIMD128"
    : (anyWasm ? `WASM 混合 (${activeParts.join("/")})` : "纯 JS 回退");
  const detailLabel = anyWasm
    ? `WASM SIMD128 (${activeParts.join("/")})`
    : "纯 JS 回退";
  return { pixel, audio, noise, allWasm, anyWasm, activeParts, shortLabel, detailLabel };
}

// @section render_engine_badge | 渲染性能区浏览器实时 WASM 能力徽标
function renderEngineBadge() {
  const caps = getEngineCaps();
  if (perfEngineBadge) {
    perfEngineBadge.textContent = caps.anyWasm
      ? `当前浏览器：${caps.detailLabel} 已启用`
      : "当前浏览器：纯 JS 回退模式（无 SIMD128）";
  }
  if (benchEngineEl && benchEngineEl.textContent === "—") {
    benchEngineEl.textContent = caps.detailLabel;
  }
}

// @section set_status | 更新页面顶部状态徽标与语义样式
function setStatus(text, kind = "") {
  statusPill.textContent = text;
  statusPill.classList.toggle("ok", kind === "ok");
  statusPill.classList.toggle("err", kind === "err");
}

// @section set_bench_status | 更新性能实测卡片状态徽标与语义样式
function setBenchStatus(text, kind = "") {
  if (!benchStatus) return;
  benchStatus.textContent = text;
  benchStatus.classList.toggle("ok", kind === "ok");
  benchStatus.classList.toggle("err", kind === "err");
}

// @section yield_frame | 让出主线程一帧以保持浏览器基准测试界面流畅
function yieldFrame() {
  return new Promise(resolve => {
    requestAnimationFrame(() => setTimeout(resolve, 0));
  });
}

// @section ensure_audio | 按需创建并恢复浏览器 WebAudio 上下文
function ensureAudio() {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 44100 });
    if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    return audioCtx;
  } catch {
    return null;
  }
}

// @section stop_sfx | 停止当前音效源并断开音频连接
function stopSfx() {
  playSeq += 1;
  if (!curSrc) return;
  const src = curSrc;
  curSrc = null;
  try { src.onended = null; } catch {}
  try { src.stop(); } catch {}
  try { src.disconnect(); } catch {}
}

// @section play_sfx | 播放当前烘焙好的立体声程序化音效
function playSfx() {
  if (!state.audioOn || !state.audioBuffer || state.benchmarkRunning) return;
  const ac = ensureAudio();
  if (!ac) return;
  stopSfx();
  const token = ++playSeq;
  const startNow = () => {
    if (!state.audioOn || !state.audioBuffer || state.benchmarkRunning || token !== playSeq || ac.state !== "running") return;
    try {
      const src = ac.createBufferSource();
      src.buffer = state.audioBuffer;
      src.connect(ac.destination);
      src.onended = () => {
        try { src.disconnect(); } catch {}
        if (curSrc === src) curSrc = null;
      };
      src.start();
      curSrc = src;
    } catch {}
  };
  if (ac.state === "running") startNow();
  else ac.resume().then(startNow).catch(() => {});
}

// @section stereo_to_audio_buffer | 将双声道浮点采样转换为 WebAudio 缓冲区
function stereoToAudioBuffer(L, R, sr = 44100) {
  if (!L?.length || !R?.length) return null;
  const ac = ensureAudio();
  if (!ac) return null;
  const ab = ac.createBuffer(2, L.length, sr);
  ab.getChannelData(0).set(L);
  ab.getChannelData(1).set(R);
  return ab;
}

// @section sync_audio_buffer | 同步干湿音轨波形并按需触发试听
function syncAudioBuffer(autoPlay = false) {
  if (!state.baked) return;
  const L = state.dryAudio ? state.baked.dryL : state.baked.wetL;
  const R = state.dryAudio ? state.baked.dryR : state.baked.wetR;
  state.audioBuffer = stereoToAudioBuffer(L, R, 44100);
  state.peaks = state.dryAudio ? state.baked.dryPeaks : state.baked.wetPeaks;
  paintWave();
  if (autoPlay) playSfx();
}

// @section alpha_blend | 按标准 Porter-Duff Over 合成前后景像素
function alphaBlend(dst, src) {
  for (let i = 0; i < dst.length; i += 4) {
    const sa = src[i + 3] / 255;
    if (sa <= 0) continue;
    const da = dst[i + 3] / 255;
    const oa = sa + da * (1 - sa);
    if (oa <= 0) continue;
    dst[i] = (src[i] * sa + dst[i] * da * (1 - sa)) / oa;
    dst[i + 1] = (src[i + 1] * sa + dst[i + 1] * da * (1 - sa)) / oa;
    dst[i + 2] = (src[i + 2] * sa + dst[i + 2] * da * (1 - sa)) / oa;
    dst[i + 3] = oa * 255;
  }
}

// @section apply_canvas_size | 按缩放倍数同步像素画布显示尺寸
function applyCanvasSize() {
  if (!state.render) return;
  const { width, height, fps, frameCount } = state.render;
  canvas.width = width;
  canvas.height = height;
  canvas.style.width = `${width * state.scale}px`;
  canvas.style.height = "auto";
  const isMc3d = (state.activeFileObj?.pipeline || "pixel") === "mc3d";
  tplMeta.textContent = isMc3d
    ? `${width}×${height} · ${frameCount} 帧 · ${fps} fps · MC 3D (2D 代理预览)`
    : `${width}×${height} · ${frameCount} 帧 · ${fps} fps`;
}

// @section paint_frame | 绘制当前帧的复合前后景像素画
function paintFrame() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!state.render?.frames?.length) return;
  const { width: W, height: H, frames } = state.render;
  const idx = Math.max(0, Math.min(state.frame, frames.length - 1));
  if (!scratchBuf || scratchW !== W || scratchH !== H) {
    scratchW = W;
    scratchH = H;
    scratchBuf = new Uint8ClampedArray(W * H * 4);
    scratchImg = new ImageData(scratchBuf, W, H);
  }
  scratchBuf.fill(0);
  if (frames[idx].back) alphaBlend(scratchBuf, frames[idx].back);
  if (frames[idx].front) alphaBlend(scratchBuf, frames[idx].front);
  ctx.putImageData(scratchImg, 0, 0);
}

// @section paint_wave | 绘制立体声音效包络波形与当前帧游标
function paintWave() {
  const ww = waveCanvas.width;
  const wh = waveCanvas.height;
  const mid = wh * 0.5;
  wctx.clearRect(0, 0, ww, wh);
  if (state.peaks) {
    const n = state.peaks.length;
    const bw = ww / n;
    for (let i = 0; i < n; i++) {
      const h = Math.max(1.2, state.peaks[i] * wh * 0.44);
      wctx.fillStyle = state.audioOn ? "rgba(127, 212, 176, 0.85)" : "rgba(146, 153, 168, 0.35)";
      wctx.fillRect(i * bw, mid - h, Math.max(1, bw - 1), h * 2);
    }
  }
  const total = Math.max(1, state.render?.frameCount || 1);
  const px = ((state.frame + 0.5) / total) * ww;
  wctx.fillStyle = "#edf0f5";
  wctx.fillRect(px, 0, 1.5, wh);
}

// @section rebuild_scrubber | 重建底部可点击帧轴并标记冲击帧
function rebuildScrubber() {
  framesBar.innerHTML = "";
  const count = state.render?.frameCount || 0;
  for (let f = 0; f < count; f++) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `fcell ${f === state.frame ? "cur" : ""} ${state.impactFrames.has(f) ? "impact" : ""}`;
    btn.textContent = count <= 24 ? String(f).padStart(2, "0") : (f % 2 === 0 ? String(f) : "");
    btn.addEventListener("click", () => {
      state.frame = f;
      paintFrame();
      updateScrubberActive();
    });
    framesBar.appendChild(btn);
  }
}

// @section update_scrubber_active | 更新当前帧高亮与顶部帧号读数
function updateScrubberActive() {
  const cells = framesBar.children;
  for (let i = 0; i < cells.length; i++) {
    cells[i].classList.toggle("cur", i === state.frame);
  }
  const total = state.render?.frameCount || 0;
  frameReadout.textContent = `${String(state.frame + 1).padStart(2, "0")} / ${String(total).padStart(2, "0")}`;
  paintWave();
}

// @section update_telemetry_badge | 按当前渲染结果更新舞台顶部质量遥测徽章
function updateTelemetryBadge(report) {
  state.inspection = report || null;
  if (!telGradeEl) return;
  if (!report) {
    telGradeEl.textContent = "质量 --";
    telGradeEl.className = "tel-pill grade";
    if (telCovEl) telCovEl.textContent = "覆盖率 --";
    if (telPeakEl) telPeakEl.textContent = "峰值帧 --";
    if (telWarnsEl) {
      telWarnsEl.textContent = "待检";
      telWarnsEl.className = "tel-pill mono";
    }
    return;
  }
  const g = report.grade || "D";
  const gCls = (g === "S" || g === "A") ? "ok" : (g === "B" ? "mid" : "warn");
  telGradeEl.textContent = `质量 ${g} · ${report.score}`;
  telGradeEl.className = `tel-pill grade ${gCls}`;
  const vis = report.visual || {};
  if (telCovEl) telCovEl.textContent = `覆盖率 ${((vis.peakCoverage || 0) * 100).toFixed(1)}%`;
  if (telPeakEl) telPeakEl.textContent = `峰值帧 F${(vis.peakFrame ?? 0) + 1}`;
  if (telWarnsEl) {
    const wc = Array.isArray(report.warnings) ? report.warnings.length : 0;
    telWarnsEl.textContent = wc === 0 ? "0 告警 · 通过" : `${wc} 项告警`;
    telWarnsEl.title = wc ? report.warnings.map(w => `${w.code}: ${w.message}`).join("\n") : "像素与音频质量检查全部通过";
    telWarnsEl.className = `tel-pill mono ${wc === 0 ? "ok" : "warn"}`;
  }
}

// @section update_hue_preview | 依据当前生效色板与色相偏移刷新七阶派生预览条
function updateHuePreview() {
  if (hueShiftVal) {
    hueShiftVal.textContent = `${state.hueShift > 0 ? `+${state.hueShift}` : state.hueShift}°`;
  }
  if (!hueSwatchStrip) return;
  let palId = state.paletteOverride;
  let baseDerive = null;
  if (!palId && state.activeFileObj?.graph?.nodes) {
    const pn = state.activeFileObj.graph.nodes.find(n => n && !n.bypass && n.type === "palette");
    if (pn?.data?.assetId) palId = pn.data.assetId;
    if (pn?.data?.derive && typeof pn.data.derive === "object" && !Array.isArray(pn.data.derive)) {
      baseDerive = pn.data.derive;
    }
  }
  const pal = registry.get("palette", palId || "azure") || registry.list("palette")[0];
  const baseColors = pal?.colors || pal?.palette || [];
  const effDerive = state.hueShift !== 0
    ? { ...(baseDerive || {}), hueShift: state.hueShift }
    : baseDerive;
  const derived = effDerive
    ? derivePaletteColors(baseColors, effDerive)
    : baseColors;
  hueSwatchStrip.innerHTML = derived.map(c => `<span style="background:${esc(c)}"></span>`).join("");
}

// @section bake_current | 应用色板、元素、色相派生与白模覆写后即时烘焙像素与音频
function bakeCurrent(autoPlay = false) {
  if (!state.activeFileObj || state.benchmarkRunning) return;
  try {
    const compiled = compileVfxFile(state.activeFileObj, registry);
    for (const layer of compiled.layers) {
      if (state.whitebox) {
        layer.paletteId = "mono";
        layer.elementId = null;
        layer.elementPaletteId = null;
        delete layer.elementPaletteDerive;
        delete layer.paletteTransform;
        for (const tr of layer.traits || []) {
          tr.elementId = null;
          tr.paletteId = null;
          delete tr.paletteDerive;
        }
      } else {
        if (state.paletteOverride) {
          layer.paletteId = state.paletteOverride;
          if (layer.elementPaletteId || layer.elementId) {
            layer.elementPaletteId = state.paletteOverride;
            delete layer.elementPaletteDerive;
          }
          for (const tr of layer.traits || []) {
            if (tr.paletteId || tr.elementId) {
              tr.paletteId = state.paletteOverride;
              delete tr.paletteDerive;
            }
          }
        }
        if (state.elementOverride !== "__keep__") {
          layer.elementId = state.elementOverride || null;
          layer.elementPaletteId = state.paletteOverride || null;
          delete layer.elementPaletteDerive;
        }
        if (state.hueShift !== 0) {
          layer.paletteTransform = { ...(layer.paletteTransform || {}), hueShift: state.hueShift };
        }
      }
    }
    const t0 = performance.now();
    const rendered = renderClip(compiled, registry);
    const t1 = performance.now();
    const baked = bakeClipAudio(rendered, compiled, registry);
    const t2 = performance.now();
    const pxMs = t1 - t0;
    const auMs = t2 - t1;
    const caps = getEngineCaps();

    state.render = rendered;
    state.baked = baked;
    state.frame = 0;
    state.accum = 0;
    state.impactFrames = new Set(rendered.telemetry.filter(t => t.impact >= 0.8).map(t => t.frame));

    applyCanvasSize();
    rebuildScrubber();
    paintFrame();
    updateScrubberActive();
    updateHuePreview();
    updateTelemetryBadge(inspectVfxRender(rendered, { audio: baked }));
    syncAudioBuffer(autoPlay);
    setStatus(`${caps.shortLabel} · 像素 ${pxMs.toFixed(1)} ms + 音效 ${auMs.toFixed(1)} ms`, "ok");
  } catch (err) {
    console.error("[site] bake failed:", err);
    setStatus(`渲染失败：${err?.message || err}`, "err");
  }
}

// @section fetch_template_json | 按需拉取并缓存内置模板工程文件
async function fetchTemplateJson(file) {
  let obj = state.templateCache.get(file);
  if (!obj) {
    const res = await fetch(`./sdk/templates/${encodeURIComponent(file)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    obj = await res.json();
    state.templateCache.set(file, obj);
  }
  return obj;
}

// @section update_studio_link | 同步在线 Studio 深链参数与 MC3D 导出按钮状态
function updateStudioLink(meta, fileObj) {
  const tplId = meta?.id || fileObj?.id || "";
  const isMc3d = (fileObj?.pipeline || meta?.pipeline || "pixel") === "mc3d";
  if (btnOpenInStudio) {
    btnOpenInStudio.href = tplId
      ? `./studio/?template=${encodeURIComponent(tplId)}`
      : "./studio/";
    btnOpenInStudio.textContent = isMc3d
      ? "在 Studio 3D 舞台编辑 →"
      : "在 VFX Studio 中编辑 →";
    btnOpenInStudio.title = isMc3d
      ? "在在线 VFX Studio 中打开此 MC 3D 模板并体验 3D WebGL1 实时舞台与 5-Pass 后处理"
      : "在在线 VFX Studio 中打开此模板进行节点图、曲线画板与全格式导出编辑";
  }
  if (btnExpMc3d) {
    btnExpMc3d.classList.toggle("hidden", !isMc3d);
  }
}

// @section select_template | 异步加载指定模板文件并触发实时渲染
async function selectTemplate(file, autoPlay = false) {
  if (state.benchmarkRunning) return;
  const token = ++loadSeq;
  const prevStatusText = statusPill.textContent;
  const prevStatusKind = statusPill.classList.contains("ok")
    ? "ok"
    : (statusPill.classList.contains("err") ? "err" : "");
  setStatus("正在加载模板…");

  try {
    const obj = await fetchTemplateJson(file);
    if (token !== loadSeq || state.benchmarkRunning) {
      if (state.benchmarkRunning && statusPill.textContent === "正在加载模板…") {
        setStatus(prevStatusText, prevStatusKind);
      }
      return;
    }
    state.activeTemplateFile = file;
    for (const btn of tplList.querySelectorAll(".tpl-btn")) {
      btn.classList.toggle("active", btn.dataset.file === file);
    }
    const meta = state.templates.find(t => t.file === file);
    tplTitle.textContent = meta?.name || file;
    state.baseFileObj = obj;
    state.activeFileObj = obj;
    state.remixActive = false;
    updateStudioLink(meta, obj);
    bakeCurrent(autoPlay);
  } catch (err) {
    if (token !== loadSeq || state.benchmarkRunning) {
      if (state.benchmarkRunning && statusPill.textContent === "正在加载模板…") {
        setStatus(prevStatusText, prevStatusKind);
      }
      return;
    }
    setStatus(`模板加载失败：${err?.message || err}`, "err");
  }
}

// @section reset_bench_stats | 将浏览器基准测试统计卡片重置为空白占位
function resetBenchStats() {
  if (benchEngineEl) benchEngineEl.textContent = getEngineCaps().detailLabel;
  if (benchTotalMsEl) benchTotalMsEl.textContent = "—";
  if (benchPixelMsEl) benchPixelMsEl.textContent = "—";
  if (benchAudioMsEl) benchAudioMsEl.textContent = "—";
  if (benchThroughputEl) benchThroughputEl.textContent = "—";
  if (benchAvgMsEl) benchAvgMsEl.textContent = "—";
}

// @section update_bench_stats | 刷新浏览器端性能实测各项指标卡片
function updateBenchStats({ engineLabel, totalMs, pixelMs, audioMs, totalFrames, count }) {
  if (benchEngineEl) benchEngineEl.textContent = engineLabel;
  if (benchTotalMsEl) benchTotalMsEl.textContent = `${totalMs.toFixed(1)} ms`;
  if (benchPixelMsEl) benchPixelMsEl.textContent = `${pixelMs.toFixed(1)} ms`;
  if (benchAudioMsEl) benchAudioMsEl.textContent = `${audioMs.toFixed(1)} ms`;
  const fpsThroughput = totalMs > 0 ? (totalFrames / (totalMs / 1000)) : 0;
  if (benchThroughputEl) benchThroughputEl.textContent = `${totalFrames} 帧 · ${Math.round(fpsThroughput)} fps`;
  const avgMs = count > 0 ? (totalMs / count) : 0;
  if (benchAvgMsEl) benchAvgMsEl.textContent = `${avgMs.toFixed(1)} ms`;
}

// @section set_benchmark_ui_busy | 切换基准测试运行时的按钮与混音台锁定状态
function setBenchmarkUiBusy(running, targetCount = 22) {
  state.benchmarkRunning = running;
  if (mixerCard) {
    mixerCard.classList.toggle("is-busy", running);
    mixerCard.setAttribute("aria-busy", running ? "true" : "false");
  }
  if (btnRunBench) {
    btnRunBench.disabled = running;
    btnRunBench.textContent = running ? "正在实测…" : `在当前浏览器实测 ${targetCount} 套模板`;
  }
  if (btnCancelBench) {
    btnCancelBench.classList.toggle("hidden", !running);
  }
}

// @section cancel_browser_benchmark | 安全中止正在进行的浏览器基准测试
function cancelBrowserBenchmark() {
  if (!state.benchmarkRunning) return;
  benchRunId += 1;
  const targets = state.templates.filter(t => (t.pipeline || "pixel") !== "mc3d");
  setBenchmarkUiBusy(false, targets.length || 22);
  if (benchProgressFill) benchProgressFill.style.width = "0%";
  resetBenchStats();
  setBenchStatus("已中止实测", "");
}

// @section run_browser_benchmark | 顺序实测浏览器端 2D 模板耗时与吞吐
async function runBrowserBenchmark() {
  if (state.benchmarkRunning) return;
  const targets = state.templates.filter(t => (t.pipeline || "pixel") !== "mc3d");
  if (!targets.length) {
    setBenchStatus("模板列表尚未就绪", "err");
    return;
  }

  const runId = ++benchRunId;
  stopSfx();
  setBenchmarkUiBusy(true, targets.length);
  if (benchProgressFill) benchProgressFill.style.width = "0%";
  setBenchStatus(`正在加载 ${targets.length} 套模板…`);

  try {
    const loaded = [];
    for (let i = 0; i < targets.length; i++) {
      if (runId !== benchRunId) return;
      const tpl = targets[i];
      const obj = await fetchTemplateJson(tpl.file);
      loaded.push({ tpl, obj });
    }
    if (runId !== benchRunId) return;

    const caps = getEngineCaps();
    let compileMs = 0;
    let pixelMs = 0;
    let audioMs = 0;
    let totalFrames = 0;

    for (let i = 0; i < loaded.length; i++) {
      if (runId !== benchRunId) return;
      const { tpl, obj } = loaded[i];
      setBenchStatus(`实测中 ${i + 1} / ${loaded.length} · ${tpl.name || tpl.file}`);

      const t0 = performance.now();
      const compiled = compileVfxFile(obj, registry);
      const t1 = performance.now();
      const rendered = renderClip(compiled, registry);
      const t2 = performance.now();
      bakeClipAudio(rendered, compiled, registry);
      const t3 = performance.now();

      compileMs += t1 - t0;
      pixelMs += t2 - t1;
      audioMs += t3 - t2;
      totalFrames += rendered.frameCount;

      const totalMs = compileMs + pixelMs + audioMs;
      const pct = Math.round(((i + 1) / loaded.length) * 100);
      if (benchProgressFill) benchProgressFill.style.width = `${pct}%`;
      updateBenchStats({
        engineLabel: caps.detailLabel,
        totalMs,
        pixelMs,
        audioMs,
        totalFrames,
        count: i + 1
      });

      await yieldFrame();
    }

    if (runId !== benchRunId) return;
    const totalMs = compileMs + pixelMs + audioMs;
    setBenchStatus(`实测完成 · ${loaded.length} 套模板共 ${totalMs.toFixed(1)} ms`, "ok");
  } catch (err) {
    if (runId !== benchRunId) return;
    console.error("[site] benchmark failed:", err);
    setBenchStatus(`实测失败：${err?.message || err}`, "err");
  } finally {
    if (runId === benchRunId) {
      setBenchmarkUiBusy(false, targets.length);
      if (btnRunBench && benchStatus?.classList.contains("ok")) {
        btnRunBench.textContent = `重新实测 ${targets.length} 套模板`;
      }
    }
  }
}

// @section download_blob | 触发浏览器本地文件下载并延迟回收 Blob URL
function downloadBlob(blob, filename) {
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

// @section export_png | 导出当前实时烘焙的横向无损 PNG 精灵图
function exportPng() {
  if (!state.render) return;
  const { width: W, height: H, frameCount: N, frames } = state.render;
  const c = document.createElement("canvas");
  c.width = W * N;
  c.height = H;
  const g = c.getContext("2d");
  for (let f = 0; f < N; f++) {
    const out = new Uint8ClampedArray(W * H * 4);
    alphaBlend(out, frames[f].back);
    alphaBlend(out, frames[f].front);
    g.putImageData(new ImageData(out, W, H), f * W, 0);
  }
  const base = (state.activeFileObj?.id || "vfx").replace(/[^a-z0-9_-]+/gi, "_");
  c.toBlob(blob => {
    if (!blob) {
      setStatus("导出 PNG 失败", "err");
      return;
    }
    downloadBlob(blob, `${base}_sheet.png`);
  }, "image/png");
}

// @section export_wav | 编码并导出当前烘焙的 16-bit 44.1kHz WAV 音效
function exportWav() {
  if (!state.baked) return;
  const L = state.dryAudio ? state.baked.dryL : state.baked.wetL;
  const R = state.dryAudio ? state.baked.dryR : state.baked.wetR;
  if (!L?.length || !R?.length) return;
  const n = L.length;
  const bytes = n * 4;
  const buf = new ArrayBuffer(44 + bytes);
  const dv = new DataView(buf);
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) dv.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  dv.setUint32(4, 36 + bytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 2, true);
  dv.setUint32(24, 44100, true);
  dv.setUint32(28, 44100 * 4, true);
  dv.setUint16(32, 4, true);
  dv.setUint16(34, 16, true);
  writeStr(36, "data");
  dv.setUint32(40, bytes, true);
  for (let i = 0, o = 44; i < n; i++, o += 4) {
    const sl = Math.max(-1, Math.min(1, L[i]));
    const sr = Math.max(-1, Math.min(1, R[i]));
    dv.setInt16(o, sl < 0 ? sl * 32768 : sl * 32767, true);
    dv.setInt16(o + 2, sr < 0 ? sr * 32768 : sr * 32767, true);
  }
  const base = (state.activeFileObj?.id || "vfx").replace(/[^a-z0-9_-]+/gi, "_");
  downloadBlob(new Blob([buf], { type: "audio/wav" }), `${base}_sfx.wav`);
}

// @section export_gif | 纯浏览器直出无损索引 GIF89a 像素动图
function exportGif() {
  if (!state.render?.frames?.length) return;
  try {
    const { width: W, height: H, fps } = state.render;
    const isLoop = state.activeFileObj?.playback?.mode === "loop";
    const rgbaFrames = composeRenderFramesRgba(state.render);
    const bytes = encodeGifRgbaFrames(rgbaFrames, W, H, { fps, scale: 2, loop: isLoop ? 0 : false, transparentBg: true });
    const base = (state.activeFileObj?.id || "vfx").replace(/[^a-z0-9_-]+/gi, "_");
    downloadBlob(new Blob([bytes], { type: "image/gif" }), `${base}_anim.gif`);
    setStatus(`已直出 ${base}_anim.gif (${W * 2}×${H * 2})`, "ok");
  } catch (err) {
    setStatus(`导出 GIF 失败：${err?.message || err}`, "err");
  }
}

// @section export_apng | 纯浏览器直出全透明通道 APNG 像素动图
function exportApng() {
  if (!state.render?.frames?.length) return;
  try {
    const { width: W, height: H, fps } = state.render;
    const isLoop = state.activeFileObj?.playback?.mode === "loop";
    const rgbaFrames = composeRenderFramesRgba(state.render);
    const bytes = encodeApngRgbaFrames(rgbaFrames, W, H, { fps, scale: 2, loop: isLoop ? 0 : 1 });
    const base = (state.activeFileObj?.id || "vfx").replace(/[^a-z0-9_-]+/gi, "_");
    downloadBlob(new Blob([bytes], { type: "image/png" }), `${base}_anim.png`);
    setStatus(`已直出 ${base}_anim.png (${W * 2}×${H * 2})`, "ok");
  } catch (err) {
    setStatus(`导出 APNG 失败：${err?.message || err}`, "err");
  }
}

// @section export_atlas_bundle | 统一打包雪碧图并连同配套图集 PNG 一起触发下载
function exportAtlasBundle(label, buildManifest) {
  if (!state.render?.frames?.length) return;
  try {
    const { width: W, height: H, fps } = state.render;
    const rgbaFrames = composeRenderFramesRgba(state.render);
    const packed = packSpriteSheet(rgbaFrames, W, H, { trim: true, padding: 1 });
    const base = (state.activeFileObj?.id || "vfx").replace(/[^a-z0-9_-]+/gi, "_");
    const atlasName = `${base}_atlas.png`;
    const isLoop = state.activeFileObj?.playback?.mode === "loop";
    const anchor = state.activeFileObj?.anchor || null;
    const { text, filename, mime, copyClipboard } = buildManifest({ packed, atlasName, fps, base, isLoop, anchor });
    const pngBytes = encodePngRgba(packed.rgba, packed.sheetWidth, packed.sheetHeight);
    downloadBlob(new Blob([text], { type: mime }), filename);
    setTimeout(() => downloadBlob(new Blob([pngBytes], { type: "image/png" }), atlasName), 120);
    if (copyClipboard) navigator.clipboard?.writeText(text).catch(() => {});
    setStatus(`已直出 ${filename} + ${atlasName}`, "ok");
  } catch (err) {
    setStatus(`导出 ${label} 失败：${err?.message || err}`, "err");
  }
}

// @section export_godot_tres | 纯浏览器直出 Godot 4 SpriteFrames 资源清单与配套图集
function exportGodotTres() {
  exportAtlasBundle("Godot .tres", ({ packed, atlasName, fps, base, isLoop, anchor }) => ({
    text: formatGodotTres(packed, { imageName: atlasName, fps, name: base, loop: isLoop, anchor }),
    filename: `${base}_godot.tres`,
    mime: "text/plain;charset=utf-8"
  }));
}

// @section export_aseprite_json | 纯浏览器直出 Aseprite JSON 与紧致图集
function exportAsepriteJson() {
  exportAtlasBundle("Aseprite JSON", ({ packed, atlasName, fps, base, anchor }) => ({
    text: JSON.stringify(formatAsepriteJson(packed, { imageName: atlasName, fps, name: base, anchor }), null, 2),
    filename: `${base}_aseprite.json`,
    mime: "application/json"
  }));
}

// @section export_unity_atlas | 纯浏览器直出 Unity Atlas JSON 与配套图集
function exportUnityAtlas() {
  exportAtlasBundle("Unity Atlas", ({ packed, atlasName, fps, base, anchor }) => ({
    text: JSON.stringify(formatUnityAtlas(packed, { imageName: atlasName, fps, name: base, anchor }), null, 2),
    filename: `${base}_unity.json`,
    mime: "application/json"
  }));
}

// @section export_phaser_atlas | 纯浏览器直出 Phaser 3 Atlas JSON 与配套图集
function exportPhaserAtlas() {
  exportAtlasBundle("Phaser 3 Atlas", ({ packed, atlasName, fps, base, anchor }) => ({
    text: JSON.stringify(formatPhaserAtlas(packed, { imageName: atlasName, fps, name: base, anchor }), null, 2),
    filename: `${base}_phaser.json`,
    mime: "application/json"
  }));
}

// @section export_css_keyframes | 纯浏览器直出 CSS 像素动画代码与配套图集
function exportCssKeyframes() {
  exportAtlasBundle("CSS 动画", ({ packed, atlasName, fps, base, isLoop, anchor }) => ({
    text: formatCssKeyframes(packed, { imageName: atlasName, fps, name: base, loop: isLoop, anchor }),
    filename: `${base}_anim.css`,
    mime: "text/css;charset=utf-8",
    copyClipboard: true
  }));
}

// @section export_mc3d_zip | 纯浏览器直出 MC 3D 资源包与行为包 ZIP
function exportMc3dZip() {
  if (!state.activeFileObj || (state.activeFileObj.pipeline || "pixel") !== "mc3d") return;
  try {
    setStatus("正在打包 MC 3D 资源包 + 行为包 ZIP…");
    const res = exportMc3dPackZip(state.activeFileObj, { registry });
    downloadBlob(new Blob([res.bytes], { type: "application/zip" }), res.filename);
    const kb = (res.totalBytes / 1024).toFixed(1);
    setStatus(`已直出 ${res.filename} (${res.fileCount} 文件 · ${kb} KB)`, "ok");
  } catch (err) {
    console.error("[site] MC 3D ZIP export failed:", err);
    setStatus(`导出 MC 3D ZIP 失败：${err?.message || err}`, "err");
  }
}

// @section apply_quick_remix | 确定性递增种子生成单个随机变体并即时上台播放
function applyQuickRemix() {
  if (state.benchmarkRunning || !state.baseFileObj) return;
  state.remixSeed = (state.remixSeed + 1) >>> 0;
  const res = remixVfxFile(state.baseFileObj, registry, {
    count: 1,
    seed: state.remixSeed,
    varySeed: true,
    varyPalette: true,
    varyElement: true,
    varyTrait: (state.remixSeed % 2) === 0,
    varySymmetry: (state.remixSeed % 3) === 0,
    hueShift: state.hueShift
  });
  const first = res?.variants?.[0];
  if (!first?.file) return;
  state.activeFileObj = first.file;
  state.remixActive = true;
  state.paletteOverride = "";
  state.elementOverride = "__keep__";
  state.whitebox = false;
  syncMixerSelection();
  const baseMeta = state.templates.find(t => t.file === state.activeTemplateFile);
  tplTitle.textContent = `${baseMeta?.name || "模板"} · Remix #${state.remixSeed}`;
  bakeCurrent(true);
}

// @section reset_quick_remix | 清除色相偏移与变体覆写并还原当前内置模板
function resetQuickRemix() {
  if (state.benchmarkRunning || !state.baseFileObj) return;
  state.activeFileObj = state.baseFileObj;
  state.remixActive = false;
  state.hueShift = 0;
  state.paletteOverride = "";
  state.elementOverride = "__keep__";
  state.whitebox = false;
  if (hueShiftRange) hueShiftRange.value = "0";
  syncMixerSelection();
  const baseMeta = state.templates.find(t => t.file === state.activeTemplateFile);
  tplTitle.textContent = baseMeta?.name || state.activeTemplateFile;
  bakeCurrent(true);
}

// @section render_mixer_controls | 根据 SDK 注册表构建色板与元素实时控制面板
function renderMixerControls() {
  const palettes = registry.list("palette");
  const elements = registry.list("element");
  const traits = registry.list("trait");
  const bodies = registry.list("body");
  const textures = registry.list("texture");

  document.getElementById("metric-palettes").textContent = `${palettes.length} 套色板`;
  document.getElementById("metric-elements").textContent = `${elements.length} 种元素`;
  document.getElementById("metric-traits").textContent = `${traits.length} 种修饰`;
  document.getElementById("metric-shapes").textContent = `${bodies.length + textures.length} 种形态 · ${bodies.length} 主体 · ${textures.length} 笔触`;
  const heroPalEl = document.getElementById("hero-pal-count");
  if (heroPalEl) heroPalEl.textContent = `${palettes.length} 套`;

  paletteGrid.innerHTML = "";
  const defaultPalBtn = document.createElement("button");
  defaultPalBtn.type = "button";
  defaultPalBtn.className = "pal-btn active";
  defaultPalBtn.dataset.pal = "";
  defaultPalBtn.innerHTML = `<span class="pal-name">模板原配色板</span><span class="pal-ramp" style="background:linear-gradient(90deg,#1a1f2c,#4c6b9b,#86d3b2,#ffe8a3,#ffffff)"></span>`;
  defaultPalBtn.addEventListener("click", () => {
    if (state.benchmarkRunning) return;
    state.paletteOverride = "";
    state.whitebox = false;
    syncMixerSelection();
    bakeCurrent(true);
  });
  paletteGrid.appendChild(defaultPalBtn);

  for (const pal of palettes) {
    const colors = pal.palette || pal.colors || [];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pal-btn";
    btn.dataset.pal = pal.id;
    const swatches = colors.map(c => `<span style="background:${esc(c)}"></span>`).join("");
    btn.innerHTML = `<span class="pal-name">${esc(pal.name)}</span><span class="pal-ramp">${swatches}</span>`;
    btn.addEventListener("click", () => {
      if (state.benchmarkRunning) return;
      state.paletteOverride = pal.id;
      state.whitebox = false;
      syncMixerSelection();
      bakeCurrent(true);
    });
    paletteGrid.appendChild(btn);
  }

  elementGrid.innerHTML = "";
  const elemOptions = [
    { id: "__keep__", name: "保持模板原配" },
    { id: "", name: "无元素" },
    ...elements.map(e => ({ id: e.id, name: e.name }))
  ];
  for (const opt of elemOptions) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `chip ${opt.id === state.elementOverride ? "active" : ""}`;
    chip.dataset.elem = opt.id;
    chip.textContent = opt.name;
    chip.addEventListener("click", () => {
      if (state.benchmarkRunning) return;
      state.elementOverride = opt.id;
      state.whitebox = false;
      syncMixerSelection();
      bakeCurrent(true);
    });
    elementGrid.appendChild(chip);
  }
}

// @section sync_mixer_selection | 同步色板、元素与白模按钮激活态
function syncMixerSelection() {
  document.getElementById("btn-whitebox").classList.toggle("active", state.whitebox);
  for (const btn of paletteGrid.querySelectorAll(".pal-btn")) {
    btn.classList.toggle("active", !state.whitebox && btn.dataset.pal === state.paletteOverride);
  }
  for (const chip of elementGrid.querySelectorAll(".chip")) {
    chip.classList.toggle("active", !state.whitebox && chip.dataset.elem === state.elementOverride);
  }
}

// @section bind_ui | 绑定画布缩放、背景、播放控制、基准测试与键盘快捷键
function bindUi() {
  document.querySelectorAll("#scale-seg .seg-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      state.scale = Number(btn.dataset.scale);
      document.querySelectorAll("#scale-seg .seg-btn").forEach(x => x.classList.toggle("active", x === btn));
      applyCanvasSize();
    });
  });

  document.querySelectorAll("#bg-seg .seg-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      state.bg = btn.dataset.bg;
      document.querySelectorAll("#bg-seg .seg-btn").forEach(x => x.classList.toggle("active", x === btn));
      stageBox.className = `stage-box bg-${state.bg}`;
    });
  });

  document.getElementById("btn-whitebox").addEventListener("click", () => {
    if (state.benchmarkRunning) return;
    state.whitebox = !state.whitebox;
    syncMixerSelection();
    bakeCurrent(false);
  });

  document.getElementById("btn-play").addEventListener("click", e => {
    state.playing = !state.playing;
    e.target.textContent = state.playing ? "暂停" : "播放";
    if (!state.playing) stopSfx();
  });

  document.getElementById("btn-prev").addEventListener("click", () => {
    if (!state.render) return;
    state.playing = false;
    stopSfx();
    document.getElementById("btn-play").textContent = "播放";
    state.frame = (state.frame - 1 + state.render.frameCount) % state.render.frameCount;
    paintFrame();
    updateScrubberActive();
  });

  document.getElementById("btn-next").addEventListener("click", () => {
    if (!state.render) return;
    state.playing = false;
    stopSfx();
    document.getElementById("btn-play").textContent = "播放";
    state.frame = (state.frame + 1) % state.render.frameCount;
    paintFrame();
    updateScrubberActive();
  });

  document.getElementById("btn-audio").addEventListener("click", e => {
    state.audioOn = !state.audioOn;
    e.target.classList.toggle("active", state.audioOn);
    e.target.textContent = state.audioOn ? "音效开" : "静音";
    if (!state.audioOn) stopSfx();
    else playSfx();
    paintWave();
  });

  document.getElementById("btn-dry").addEventListener("click", e => {
    state.dryAudio = !state.dryAudio;
    e.target.classList.toggle("active", state.dryAudio);
    e.target.textContent = state.dryAudio ? "原始干声" : "合成音";
    syncAudioBuffer(true);
  });

  const replay = () => {
    state.frame = 0;
    state.accum = 0;
    paintFrame();
    updateScrubberActive();
    playSfx();
  };
  document.getElementById("btn-replay").addEventListener("click", replay);
  waveCanvas.addEventListener("click", replay);
  document.getElementById("btn-exp-png").addEventListener("click", exportPng);
  document.getElementById("btn-exp-wav").addEventListener("click", exportWav);
  document.getElementById("btn-exp-gif")?.addEventListener("click", exportGif);
  document.getElementById("btn-exp-apng")?.addEventListener("click", exportApng);
  document.getElementById("btn-exp-godot")?.addEventListener("click", exportGodotTres);
  document.getElementById("btn-exp-aseprite")?.addEventListener("click", exportAsepriteJson);
  document.getElementById("btn-exp-unity")?.addEventListener("click", exportUnityAtlas);
  document.getElementById("btn-exp-phaser")?.addEventListener("click", exportPhaserAtlas);
  document.getElementById("btn-exp-css")?.addEventListener("click", exportCssKeyframes);
  btnExpMc3d?.addEventListener("click", exportMc3dZip);

  hueShiftRange?.addEventListener("input", () => {
    if (state.benchmarkRunning) return;
    state.hueShift = parseInt(hueShiftRange.value, 10) || 0;
    state.whitebox = false;
    syncMixerSelection();
    updateHuePreview();
    bakeCurrent(false);
  });
  document.getElementById("btn-quick-remix")?.addEventListener("click", applyQuickRemix);
  document.getElementById("btn-reset-remix")?.addEventListener("click", resetQuickRemix);

  if (btnRunBench) btnRunBench.addEventListener("click", runBrowserBenchmark);
  if (btnCancelBench) btnCancelBench.addEventListener("click", cancelBrowserBenchmark);

  window.addEventListener("keydown", e => {
    const t = e.target;
    if (t?.tagName === "INPUT" || t?.tagName === "SELECT" || t?.tagName === "TEXTAREA" || t?.isContentEditable) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.code === "Space") {
      e.preventDefault();
      document.getElementById("btn-play").click();
    } else if (e.code === "ArrowLeft") {
      e.preventDefault();
      document.getElementById("btn-prev").click();
    } else if (e.code === "ArrowRight") {
      e.preventDefault();
      document.getElementById("btn-next").click();
    }
  });

  window.addEventListener("pagehide", () => {
    cancelBrowserBenchmark();
    stopSfx();
    if (audioCtx && audioCtx.state !== "closed") {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
  });
}

// @section boot | 加载模板索引清单并启动首个特效实时预览
async function boot() {
  renderMixerControls();
  renderEngineBadge();
  bindUi();
  try {
    const res = await fetch("./sdk/templates/index.json");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const manifest = await res.json();
    if (manifest.version) {
      document.getElementById("version-badge").textContent = `v${manifest.version}`;
    }
    state.templates = Array.isArray(manifest.templates) ? manifest.templates : [];
    const mc3dCount = state.templates.filter(t => (t.pipeline || "pixel") === "mc3d").length;
    const pixelCount = state.templates.length - mc3dCount;
    tplCount.textContent = mc3dCount > 0
      ? `${state.templates.length} 套 (${pixelCount} 2D · ${mc3dCount} MC3D)`
      : `${state.templates.length} 套`;
    const heroTplSummary = document.getElementById("hero-tpl-summary");
    if (heroTplSummary && state.templates.length > 0) {
      heroTplSummary.textContent = mc3dCount > 0
        ? `${state.templates.length} 套内置模板（${pixelCount} 套 2D 像素 + ${mc3dCount} 套 MC 3D 模板）`
        : `${state.templates.length} 套内置模板`;
    }
    const benchTplDesc = document.getElementById("bench-tpl-desc");
    if (benchTplDesc && pixelCount > 0) {
      benchTplDesc.textContent = `在当前浏览器内顺序执行全部 ${pixelCount} 套内置 2D 像素模板的编译、全帧渲染与 44.1 kHz DSP 音效烘焙（不含网络耗时）。`;
    }
    if (btnRunBench && pixelCount > 0) {
      btnRunBench.textContent = `在当前浏览器实测 ${pixelCount} 套模板`;
    }

    tplList.innerHTML = "";
    for (const tpl of state.templates) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tpl-btn";
      btn.dataset.file = tpl.file;
      const isMc3d = (tpl.pipeline || "pixel") === "mc3d";
      const tplFrames = tpl.playback?.frames ?? tpl.playback?.frameCount;
      const frameTag = tplFrames ? `${tplFrames} 帧` : "";
      const tags = [frameTag, tpl.category, ...(tpl.elements || [])].filter(Boolean).join(" · ");
      const badgeHtml = isMc3d ? `<span class="tpl-badge mc3d">MC 3D</span>` : "";
      btn.innerHTML = `<span class="tpl-row"><span class="tpl-name">${esc(tpl.name || tpl.file)}</span>${badgeHtml}</span><span class="tpl-sub">${esc(tags || tpl.file)}</span>`;
      btn.addEventListener("click", () => selectTemplate(tpl.file, true));
      tplList.appendChild(btn);
    }

    const preferred = state.templates.find(t => t.file === "attack_crescent.vfx.json") || state.templates[0];
    if (preferred) {
      await selectTemplate(preferred.file, false);
    } else {
      setStatus("未找到内置模板", "err");
    }
    if (btnRunBench) {
      btnRunBench.disabled = pixelCount === 0;
    }
  } catch (err) {
    console.error("[site] bootstrap failed:", err);
    setStatus(`初始化失败：${err?.message || err}`, "err");
  }
}

let lastMs = performance.now();

// @section tick | 驱动按模板帧率步进的脏帧渲染与循环音效触发
function tick(now) {
  const dt = Math.min(0.1, (now - lastMs) / 1000);
  lastMs = now;
  if (!document.hidden && state.playing && !state.benchmarkRunning && state.render?.frameCount > 0) {
    const step = 1 / Math.max(1, state.render.fps || 24);
    state.accum += dt;
    if (state.accum >= step) {
      state.accum %= step;
      const prev = state.frame;
      state.frame = (state.frame + 1) % state.render.frameCount;
      paintFrame();
      updateScrubberActive();
      if (state.frame < prev) playSfx();
    }
  }
  requestAnimationFrame(tick);
}

requestAnimationFrame(tick);
boot();
