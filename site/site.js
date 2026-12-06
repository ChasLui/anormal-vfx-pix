/**
 * GitHub Pages interactive live playground for Anormal VFX Pix.
 * Imports only the critical pure-ESM render core up front and lazily splits
 * audio DSP, inspector, remix, exporters, and MC3D pack builder on demand.
 */
import { createRegistry } from "./sdk/assets/registry.js";
import { compileVfxFile } from "./sdk/core/vfx-file.js";
import { renderClip, renderClipFrame } from "./sdk/core/pipeline.js";
import { derivePaletteColors } from "./sdk/core/palette-derive.js";
import { isWasmPixelReady } from "./sdk/core/wasm-pixel.js";
import {
  getTemplateStats,
  resolveTemplateId,
  getTemplateMeta,
  getTemplateById,
  listTemplateMeta
} from "./sdk/templates/index.js";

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
const tplSearch = document.getElementById("tpl-search");
const tplCatSel = document.getElementById("tpl-cat-sel");
const tplPager = document.getElementById("tpl-pager");
const tplPageInfo = document.getElementById("tpl-page-info");
const tplPagePrev = document.getElementById("tpl-page-prev");
const tplPageNext = document.getElementById("tpl-page-next");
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

const MAX_CLIP_CACHE = 24;
const MAX_TEMPLATE_CACHE = 64;
const TPL_PAGE_SIZE = 24;
const DEFAULT_BENCHMARK_CAP = 22;

const SITE_CAT_LABELS = Object.freeze({
  attack: "斩击攻击",
  projectile: "弹道投射",
  beam: "激光射线",
  aoe: "范围爆发",
  impact: "受击冲击",
  cast: "施法蓄力",
  combo: "连段组合",
  status: "状态光环",
  movement: "位移残影",
  ambient: "环境氛围",
  environmental: "场地灾害",
  ultimate: "终极奥义",
  attack_melee: "3D 近战斩击",
  buff_shield: "3D 护盾法阵",
  mc3d_beam: "3D 光柱射线",
  mc3d_aoe: "3D 范围爆发",
  mc3d_projectile: "3D 投射弹道",
  mc3d_sigil: "3D 仪式法阵",
  mc3d_relief: "3D 浮雕体素",
  mc3d_ultimate: "3D 终极奥义"
});

const state = {
  templates: [],
  templateStats: null,
  templateCache: new Map(),
  tplScope: "curated",
  tplCategory: "",
  tplQuery: "",
  tplOffset: 0,
  tplHasMore: false,
  activeTplBtn: null,
  activeTemplateFile: "",
  baseFileObj: null,
  activeFileObj: null,
  activeCompiled: null,
  activeCacheEntry: null,
  paletteOverride: "",
  elementOverride: "__keep__",
  hueShift: 0,
  satScale: 1,
  lightShift: 0,
  speed: 1,
  remixSeed: 1337,
  remixActive: false,
  whitebox: false,
  scale: 3,
  bg: "checker",
  playing: true,
  audioOn: true,
  dryAudio: false,
  clipReady: false,
  frame: 0,
  accum: 0,
  render: null,
  frameCanvases: null,
  baked: null,
  inspection: null,
  impactFrames: new Set(),
  audioBuffer: null,
  peaks: null,
  benchmarkRunning: false,
  lastBenchmark: null
};

const wasmCaps = {
  pixel: Boolean(isWasmPixelReady()),
  audio: null,
  noise: null
};

const clipCache = new Map();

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
let bakeSeq = 0;
let benchRunId = 0;
let benchHasResult = false;
let rafId = 0;
let stageVisible = true;
let lastMs = performance.now();
let idleProbeScheduled = false;
let userGestureUnlocked = false;

let audioModPromise = null;
let wasmNoiseModPromise = null;
let inspectorModPromise = null;
let remixModPromise = null;
let exportModPromise = null;
let mc3dModPromise = null;
let webmcpHandle = null;
let webmcpBootPromise = null;
let pendingBakeResolve = null;
let activeBakePromise = null;

// @section load_audio_module | 按需懒加载音效合成与音频 WASM 模块
function loadAudioModule() {
  if (!audioModPromise) {
    audioModPromise = Promise.all([
      import("./sdk/audio/clip-audio.js"),
      import("./sdk/audio/wasm-audio.js").catch(() => ({ HAS_WASM_AUDIO: false }))
    ]).then(([clipAudioMod, wasmAudioMod]) => {
      wasmCaps.audio = Boolean(wasmAudioMod?.HAS_WASM_AUDIO);
      renderEngineBadge();
      return {
        bakeClipAudio: clipAudioMod.bakeClipAudio,
        hasWasmAudio: wasmCaps.audio
      };
    }).catch(err => {
      audioModPromise = null;
      throw err;
    });
  }
  return audioModPromise;
}

// @section load_wasm_noise_module | 按需或空闲懒加载噪声 WASM 模块以补全徽标
function loadWasmNoiseModule() {
  if (!wasmNoiseModPromise) {
    wasmNoiseModPromise = import("./sdk/core/wasm-noise.js").then(mod => {
      wasmCaps.noise = Boolean(mod?.getWasmNoisePng?.());
      renderEngineBadge();
      return mod;
    }).catch(err => {
      wasmNoiseModPromise = null;
      throw err;
    });
  }
  return wasmNoiseModPromise;
}

// @section load_inspector_module | 按需懒加载质量遥测检查器模块
function loadInspectorModule() {
  if (!inspectorModPromise) {
    inspectorModPromise = import("./sdk/core/inspector.js").catch(err => {
      inspectorModPromise = null;
      throw err;
    });
  }
  return inspectorModPromise;
}

// @section load_remix_module | 按需懒加载程序化变体生成器模块
function loadRemixModule() {
  if (!remixModPromise) {
    remixModPromise = import("./sdk/core/remix.js").catch(err => {
      remixModPromise = null;
      throw err;
    });
  }
  return remixModPromise;
}

// @section load_export_module | 按需懒加载浏览器端多格式导出编码模块
function loadExportModule() {
  if (!exportModPromise) {
    exportModPromise = import("./sdk/export/index.js").catch(err => {
      exportModPromise = null;
      throw err;
    });
  }
  return exportModPromise;
}

// @section load_mc3d_module | 按需懒加载 Minecraft 3D 资源包打包模块
function loadMc3dModule() {
  if (!mc3dModPromise) {
    mc3dModPromise = import("./sdk/mc3d/pack-builder.js").catch(err => {
      mc3dModPromise = null;
      throw err;
    });
  }
  return mc3dModPromise;
}

// @section schedule_next_frame | 在可见页签走渲染帧、隐藏页签走宏任务调度
function scheduleNextFrame(fn) {
  if (!document.hidden && typeof requestAnimationFrame === "function") {
    requestAnimationFrame(fn);
  } else {
    setTimeout(fn, 0);
  }
}

// @section schedule_idle_task | 在浏览器主线程空闲时执行低优先级后台任务
function scheduleIdleTask(fn, timeoutMs = 1200) {
  if (typeof requestIdleCallback === "function") {
    requestIdleCallback(fn, { timeout: timeoutMs });
  } else {
    setTimeout(fn, Math.min(250, timeoutMs));
  }
}

// @section schedule_idle_caps_probe | 首屏后在空闲阶段探测延迟加载的 WASM 能力
function scheduleIdleCapsProbe() {
  if (idleProbeScheduled) return;
  idleProbeScheduled = true;
  scheduleIdleTask(() => {
    loadWasmNoiseModule().catch(() => {});
  }, 1500);
}

// @section register_service_worker | 以无 HTTP 缓存检查策略注册离线 Service Worker 并在升级接管时自动刷新
function registerServiceWorker() {
  try {
    if (!("serviceWorker" in navigator) || !/^https?:/.test(location.protocol)) return;
    const sw = navigator.serviceWorker;
    const hadController = Boolean(sw.controller);
    let reloaded = false;
    sw.addEventListener("controllerchange", () => {
      if (!hadController || reloaded) return;
      reloaded = true;
      window.location.reload();
    });
    const doRegister = () => {
      try {
        sw.register("./sw.js", { updateViaCache: "none" })
          .then(reg => reg?.update?.().catch(() => {}))
          .catch(() => {});
      } catch {
        // 忽略受限环境或离线注册异常
      }
    };
    if (document.readyState === "complete") {
      doRegister();
    } else {
      window.addEventListener("load", doRegister, { once: true });
    }
  } catch {
    // 隐私模式或受限环境跳过 Service Worker
  }
}

// @section get_engine_caps | 汇总当前已探测的浏览器 WASM SIMD128 能力状态
function getEngineCaps() {
  const pixel = Boolean(wasmCaps.pixel);
  const audio = wasmCaps.audio === true;
  const noise = wasmCaps.noise === true;
  const activeParts = [];
  if (pixel) activeParts.push("Pixel");
  if (audio) activeParts.push("Audio");
  if (noise) activeParts.push("Noise");
  const allWasm = pixel && audio && noise;
  const anyWasm = activeParts.length > 0;
  const audioKnownFallback = wasmCaps.audio === false;
  const shortLabel = pixel && !audioKnownFallback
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
  if (benchEngineEl && !state.benchmarkRunning && !benchHasResult) {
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
    scheduleNextFrame(() => setTimeout(resolve, 0));
  });
}

// @section should_run_raf | 判断当前是否需要驱动舞台帧动画循环
function shouldRunRaf() {
  return Boolean(
    stageVisible
    && !document.hidden
    && state.playing
    && !state.benchmarkRunning
    && state.clipReady
    && state.render?.frameCount > 0
  );
}

// @section stop_raf_loop | 暂停舞台动画循环并释放定时器句柄
function stopRafLoop() {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
}

// @section ensure_raf_loop | 按需启停舞台动画循环以消除离屏与隐藏页签空转
function ensureRafLoop() {
  if (shouldRunRaf()) {
    if (!rafId) {
      lastMs = performance.now();
      rafId = requestAnimationFrame(tick);
    }
  } else {
    stopRafLoop();
  }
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
  if (!state.audioOn || state.benchmarkRunning || document.hidden || !stageVisible) return;
  if (!audioCtx && !userGestureUnlocked) return;
  if (!state.audioBuffer && state.baked) {
    syncAudioBuffer(false);
  }
  if (!state.audioBuffer) return;
  const ac = ensureAudio();
  if (!ac) return;
  stopSfx();
  const token = ++playSeq;
  const startNow = () => {
    if (!state.audioOn || !state.audioBuffer || state.benchmarkRunning || document.hidden || !stageVisible || token !== playSeq || ac.state !== "running") return;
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
  if (!state.baked) {
    state.audioBuffer = null;
    state.peaks = null;
    paintWave();
    return;
  }
  const entry = state.activeCacheEntry;
  const useDry = state.dryAudio;
  state.peaks = useDry ? state.baked.dryPeaks : (entry?.peaks || state.baked.wetPeaks);
  paintWave();

  if (!audioCtx && !userGestureUnlocked && !autoPlay) {
    state.audioBuffer = null;
    return;
  }

  const L = useDry ? state.baked.dryL : state.baked.wetL;
  const R = useDry ? state.baked.dryR : state.baked.wetR;
  let buf = null;
  if (entry && entry.audioCtxRef === audioCtx && audioCtx) {
    buf = useDry ? entry.audioBufferDry : entry.audioBufferWet;
  }
  if (!buf) {
    buf = stereoToAudioBuffer(L, R, 44100);
    if (entry && buf) {
      if (entry.audioCtxRef !== audioCtx) {
        entry.audioCtxRef = audioCtx;
        entry.audioBufferWet = null;
        entry.audioBufferDry = null;
      }
      if (useDry) entry.audioBufferDry = buf;
      else entry.audioBufferWet = buf;
    }
  }
  state.audioBuffer = buf;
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

// @section build_frame_canvas | 将单帧前后景 RGBA 预合成为离屏画布供极速贴图
function buildFrameCanvas(frameData, W, H) {
  const off = document.createElement("canvas");
  off.width = W;
  off.height = H;
  const g = off.getContext("2d");
  if (!g) return null;
  if (!scratchBuf || scratchW !== W || scratchH !== H) {
    scratchW = W;
    scratchH = H;
    scratchBuf = new Uint8ClampedArray(W * H * 4);
    scratchImg = new ImageData(scratchBuf, W, H);
  }
  scratchBuf.fill(0);
  if (frameData?.back) alphaBlend(scratchBuf, frameData.back);
  if (frameData?.front) alphaBlend(scratchBuf, frameData.front);
  g.putImageData(scratchImg, 0, 0);
  return off;
}

// @section get_or_build_frame_canvas | 惰性缓存单帧离屏画布避免每帧重复像素混合
function getOrBuildFrameCanvas(idx) {
  if (!state.render?.frames?.length) return null;
  const { width: W, height: H, frames } = state.render;
  const clamped = Math.max(0, Math.min(idx, frames.length - 1));
  if (!state.frameCanvases || state.frameCanvases.length !== frames.length) {
    state.frameCanvases = new Array(frames.length).fill(null);
  }
  let fc = state.frameCanvases[clamped];
  if (!fc) {
    fc = buildFrameCanvas(frames[clamped], W, H);
    state.frameCanvases[clamped] = fc;
  }
  return fc;
}

// @section apply_stage_dims | 按指定宽高帧数同步像素画布尺寸与元信息文本
function applyStageDims(width, height, fps, frameCount) {
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  ctx.imageSmoothingEnabled = false;
  canvas.style.width = `${width * state.scale}px`;
  canvas.style.height = "auto";
  const isMc3d = (state.activeFileObj?.pipeline || "pixel") === "mc3d";
  tplMeta.textContent = isMc3d
    ? `${width}×${height} · ${frameCount} 帧 · ${fps} fps · MC 3D (2D 代理预览)`
    : `${width}×${height} · ${frameCount} 帧 · ${fps} fps`;
}

// @section apply_canvas_size | 按缩放倍数同步当前剪辑画布显示尺寸
function applyCanvasSize() {
  if (state.render) {
    const { width, height, fps, frameCount } = state.render;
    applyStageDims(width, height, fps, frameCount);
  } else if (state.activeCompiled?.stage && state.activeCompiled?.clip) {
    const { width, height } = state.activeCompiled.stage;
    const { fps, frameCount } = state.activeCompiled.clip;
    applyStageDims(width, height, fps || 24, frameCount || 1);
  }
}

// @section paint_frame | 通过离屏帧画布直接贴图绘制当前帧像素画
function paintFrame() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!state.render?.frames?.length) return;
  const fc = getOrBuildFrameCanvas(state.frame);
  if (fc) {
    ctx.drawImage(fc, 0, 0);
  }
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
  const total = Math.max(1, state.render?.frameCount || state.activeCompiled?.clip?.frameCount || 1);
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
  const total = state.render?.frameCount || state.activeCompiled?.clip?.frameCount || 0;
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
  const pal = registry.get("palette", palId || "azure")
    || (typeof registry.listCurated === "function" ? registry.listCurated("palette")[0] : registry.list("palette")[0]);
  const baseColors = pal?.colors || pal?.palette || [];
  const hasColorAdjust = state.hueShift !== 0 || state.satScale !== 1 || state.lightShift !== 0;
  const effDerive = hasColorAdjust
    ? {
        ...(baseDerive || {}),
        ...(state.hueShift !== 0 ? { hueShift: state.hueShift } : {}),
        ...(state.satScale !== 1 ? { satScale: state.satScale } : {}),
        ...(state.lightShift !== 0 ? { lightShift: state.lightShift } : {})
      }
    : baseDerive;
  const derived = effDerive
    ? derivePaletteColors(baseColors, effDerive)
    : baseColors;
  hueSwatchStrip.innerHTML = derived.map(c => `<span style="background:${esc(c)}"></span>`).join("");
}

// @section build_clip_cache_key | 生成含模板、色板、元素、色彩派生与变体信息的缓存键
function buildClipCacheKey() {
  const remixKey = state.remixActive ? `remix:${state.remixSeed}` : "base";
  return [
    state.activeTemplateFile || "",
    state.whitebox ? "wb" : "color",
    state.whitebox ? "" : (state.paletteOverride || ""),
    state.whitebox ? "" : (state.elementOverride ?? "__keep__"),
    state.whitebox ? 0 : (state.hueShift || 0),
    state.whitebox ? 1 : (state.satScale ?? 1),
    state.whitebox ? 0 : (state.lightShift || 0),
    remixKey
  ].join("|");
}

// @section get_cached_clip | 从有界 LRU 缓存读取剪辑并刷新最近使用次序
function getCachedClip(key) {
  const entry = clipCache.get(key);
  if (!entry) return null;
  clipCache.delete(key);
  clipCache.set(key, entry);
  return entry;
}

// @section set_cached_clip | 写入有界 LRU 剪辑缓存并淘汰最久未用条目
function setCachedClip(key, entry) {
  if (clipCache.has(key)) clipCache.delete(key);
  clipCache.set(key, entry);
  while (clipCache.size > MAX_CLIP_CACHE) {
    const oldestKey = clipCache.keys().next().value;
    const evicted = clipCache.get(oldestKey);
    clipCache.delete(oldestKey);
    if (evicted) {
      evicted.frameCanvases = null;
      evicted.audioBufferWet = null;
      evicted.audioBufferDry = null;
    }
  }
}

// @section build_compiled_with_overrides | 编译模板并应用色板、元素、色相与白模覆写
function buildCompiledWithOverrides(fileObj) {
  const compiled = compileVfxFile(fileObj, registry);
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
      if (state.hueShift !== 0 || state.satScale !== 1 || state.lightShift !== 0) {
        layer.paletteTransform = {
          ...(layer.paletteTransform || {}),
          ...(state.hueShift !== 0 ? { hueShift: state.hueShift } : {}),
          ...(state.satScale !== 1 ? { satScale: state.satScale } : {}),
          ...(state.lightShift !== 0 ? { lightShift: state.lightShift } : {})
        };
      }
    }
  }
  return compiled;
}

// @section pick_preview_frame | 选取模板最具表现力的首屏瞬时预览帧号
function pickPreviewFrame(compiled) {
  const N = Math.max(1, compiled?.clip?.frameCount || 1);
  if (!state.playing && state.frame >= 0 && state.frame < N) {
    return state.frame;
  }
  const layers = (compiled?.layers || []).filter(l => l && !l.hidden);
  for (const l of layers) {
    if (Number.isInteger(l.peakFrame) && l.peakFrame >= 0 && l.peakFrame < N) {
      return l.peakFrame;
    }
  }
  for (const l of layers) {
    const fs = Number.isFinite(l.frameStart) ? l.frameStart : 0;
    const fe = Number.isFinite(l.frameEnd) ? l.frameEnd : (N - 1);
    if (fe >= fs) {
      return Math.max(0, Math.min(N - 1, Math.round((fs + fe) * 0.5)));
    }
  }
  return Math.min(N - 1, Math.floor(N * 0.4));
}

// @section bake_entry_audio_and_inspect | 异步加载并烘焙当前缓存项的 DSP 音效与遥测报告
async function bakeEntryAudioAndInspect(entry, seq, autoPlay = false) {
  if (!entry || !entry.render || !entry.compiled) return null;
  if (entry.pendingPostPromise) {
    await entry.pendingPostPromise;
    if (seq === bakeSeq && state.activeCacheEntry === entry) {
      if (entry.inspection) updateTelemetryBadge(entry.inspection);
      if (entry.baked) {
        state.baked = entry.baked;
        syncAudioBuffer(autoPlay);
      }
    }
    return entry.baked;
  }

  entry.pendingPostPromise = (async () => {
    const [audioMod, inspectorMod] = await Promise.all([
      loadAudioModule(),
      entry.inspection ? Promise.resolve(null) : loadInspectorModule()
    ]);

    if (!entry.baked) {
      const tAu0 = performance.now();
      const baked = audioMod.bakeClipAudio(entry.render, entry.compiled, registry);
      entry.auMs = performance.now() - tAu0;
      entry.baked = baked;
      entry.peaks = baked?.wetPeaks || null;
    }

    if (!entry.inspection && inspectorMod?.inspectVfxRender) {
      entry.inspection = inspectorMod.inspectVfxRender(entry.render, { audio: entry.baked });
    }
  })().finally(() => {
    entry.pendingPostPromise = null;
  });

  try {
    await entry.pendingPostPromise;
  } catch (err) {
    if (seq === bakeSeq) {
      console.error("[site] deferred audio/inspect failed:", err);
    }
    return null;
  }

  if (seq !== bakeSeq || state.benchmarkRunning || state.activeCacheEntry !== entry) {
    return entry.baked;
  }

  state.baked = entry.baked;
  if (entry.inspection) updateTelemetryBadge(entry.inspection);
  syncAudioBuffer(autoPlay);
  const caps = getEngineCaps();
  setStatus(`${caps.shortLabel} · 像素 ${entry.pxMs.toFixed(1)} ms + 音效 ${entry.auMs.toFixed(1)} ms`, "ok");
  scheduleIdleCapsProbe();
  return entry.baked;
}

// @section ensure_current_audio_baked | 在试听或导出 WAV 时立即确保当前音轨已烘焙完成
async function ensureCurrentAudioBaked(autoPlay = false) {
  const entry = state.activeCacheEntry;
  if (!entry || !entry.render) return null;
  if (entry.baked) {
    state.baked = entry.baked;
    syncAudioBuffer(autoPlay);
    return entry.baked;
  }
  return bakeEntryAudioAndInspect(entry, bakeSeq, autoPlay);
}

// @section apply_cached_entry | 亚毫秒级切换并恢复已缓存的剪辑帧、画布与音效
function applyCachedEntry(entry, seq, autoPlay, tStart) {
  state.activeCompiled = entry.compiled;
  state.activeCacheEntry = entry;
  state.render = entry.render;
  state.frameCanvases = entry.frameCanvases;
  state.impactFrames = entry.impactFrames;
  state.baked = entry.baked;
  state.peaks = entry.peaks;
  state.clipReady = true;
  state.frame = 0;
  state.accum = 0;

  applyCanvasSize();
  rebuildScrubber();
  paintFrame();
  updateScrubberActive();
  updateHuePreview();
  updateTelemetryBadge(entry.inspection);

  if (entry.baked) {
    syncAudioBuffer(autoPlay);
  } else {
    state.audioBuffer = null;
    paintWave();
    const runDeferred = () => {
      if (seq !== bakeSeq || state.benchmarkRunning) return;
      bakeEntryAudioAndInspect(entry, seq, autoPlay);
    };
    if (autoPlay) Promise.resolve().then(runDeferred);
    else scheduleIdleTask(runDeferred, 240);
  }

  const hitMs = performance.now() - tStart;
  const caps = getEngineCaps();
  setStatus(`${caps.shortLabel} · 缓存命中 ${hitMs.toFixed(2)} ms`, "ok");
  ensureRafLoop();
}

// @section settle_pending_bake | 结束上一轮挂起的烘焙期约以避免调用方永久等待
function settlePendingBake(result) {
  if (pendingBakeResolve) {
    const resolve = pendingBakeResolve;
    pendingBakeResolve = null;
    resolve(result);
  }
}

// @section bake_current | 执行缓存命中、首帧瞬时点亮、渐进全帧烘焙与延迟音频合成
function bakeCurrent(autoPlay = false) {
  if (!state.activeFileObj) {
    settlePendingBake({ ok: false, error: "No active template loaded" });
    activeBakePromise = Promise.resolve({ ok: false, error: "No active template loaded" });
    return activeBakePromise;
  }
  if (state.benchmarkRunning) {
    settlePendingBake({ ok: false, error: "Benchmark is currently running" });
    activeBakePromise = Promise.resolve({ ok: false, error: "Benchmark is currently running" });
    return activeBakePromise;
  }
  settlePendingBake({ ok: false, superseded: true });
  const seq = ++bakeSeq;
  const cacheKey = buildClipCacheKey();
  const tStart = performance.now();

  // @section bake_current:cache_hit | 命中 LRU 剪辑缓存时直接亚毫秒级切换
  const cached = getCachedClip(cacheKey);
  if (cached?.render) {
    applyCachedEntry(cached, seq, autoPlay, tStart);
    activeBakePromise = Promise.resolve({ ok: true, entry: cached, cached: true, seq });
    return activeBakePromise;
  }

  let resolveBake;
  const donePromise = new Promise(resolve => { resolveBake = resolve; });
  pendingBakeResolve = resolveBake;
  activeBakePromise = donePromise;
  const finish = payload => {
    if (pendingBakeResolve === resolveBake) {
      pendingBakeResolve = null;
    }
    resolveBake(payload);
  };

  // @section bake_current:instant_first_frame | 未命中缓存时立即点亮峰值首帧
  try {
    const compiled = buildCompiledWithOverrides(state.activeFileObj);
    const W = compiled.stage.width;
    const H = compiled.stage.height;
    const N = compiled.clip.frameCount;
    const fps = compiled.clip.fps || 24;
    const previewIdx = pickPreviewFrame(compiled);

    const tFirst0 = performance.now();
    const firstRgba = renderClipFrame(compiled, registry, previewIdx);
    const firstCanvas = buildFrameCanvas(firstRgba, W, H);
    const firstMs = performance.now() - tFirst0;

    state.activeCompiled = compiled;
    state.activeCacheEntry = null;
    state.clipReady = false;
    state.render = null;
    state.frameCanvases = null;
    state.baked = null;
    state.audioBuffer = null;
    state.peaks = null;
    state.frame = previewIdx;
    state.accum = 0;
    stopRafLoop();

    applyStageDims(W, H, fps, N);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (firstCanvas) ctx.drawImage(firstCanvas, 0, 0);
    updateHuePreview();
    updateTelemetryBadge(null);
    updateScrubberActive();
    setStatus(`${getEngineCaps().shortLabel} · 首帧 ${firstMs.toFixed(1)} ms · 正在烘焙全帧…`);

    // @section bake_current:deferred_full_render | 下一帧完成全帧渲染并后台延迟烘焙音效与遥测
    scheduleNextFrame(() => {
      if (seq !== bakeSeq || state.benchmarkRunning) {
        finish({ ok: false, superseded: true });
        return;
      }
      try {
        const tRender0 = performance.now();
        const rendered = renderClip(compiled, registry);
        const pxMs = performance.now() - tRender0;

        if (seq !== bakeSeq || state.benchmarkRunning) {
          finish({ ok: false, superseded: true });
          return;
        }

        const frameCanvases = new Array(rendered.frameCount).fill(null);
        if (firstCanvas && previewIdx >= 0 && previewIdx < frameCanvases.length) {
          frameCanvases[previewIdx] = firstCanvas;
        }
        const impactFrames = new Set(rendered.telemetry.filter(t => t.impact >= 0.8).map(t => t.frame));

        const entry = {
          compiled,
          render: rendered,
          baked: null,
          inspection: null,
          frameCanvases,
          impactFrames,
          peaks: null,
          audioCtxRef: null,
          audioBufferWet: null,
          audioBufferDry: null,
          pendingPostPromise: null,
          pxMs,
          auMs: 0
        };
        setCachedClip(cacheKey, entry);

        state.activeCacheEntry = entry;
        state.render = rendered;
        state.frameCanvases = frameCanvases;
        state.impactFrames = impactFrames;
        state.clipReady = true;
        state.frame = state.playing ? 0 : Math.min(previewIdx, Math.max(0, rendered.frameCount - 1));
        state.accum = 0;

        applyCanvasSize();
        rebuildScrubber();
        paintFrame();
        updateScrubberActive();
        setStatus(`${getEngineCaps().shortLabel} · 像素 ${pxMs.toFixed(1)} ms`, "ok");
        ensureRafLoop();
        finish({ ok: true, entry, cached: false, seq });

        const runDeferredPost = () => {
          if (seq !== bakeSeq || state.benchmarkRunning || state.activeCacheEntry !== entry) return;
          bakeEntryAudioAndInspect(entry, seq, autoPlay);
        };
        if (autoPlay) {
          Promise.resolve().then(runDeferredPost);
        } else {
          scheduleNextFrame(() => scheduleIdleTask(runDeferredPost, 350));
        }
      } catch (err) {
        if (seq !== bakeSeq) {
          finish({ ok: false, superseded: true });
          return;
        }
        console.error("[site] full clip render failed:", err);
        setStatus(`渲染失败：${err?.message || err}`, "err");
        finish({ ok: false, error: err?.message || String(err) });
      }
    });
  } catch (err) {
    console.error("[site] bake failed:", err);
    setStatus(`渲染失败：${err?.message || err}`, "err");
    finish({ ok: false, error: err?.message || String(err) });
  }
  return donePromise;
}

// @section template_cache_lru | 维护 64 项上限的内置模板对象 LRU 缓存防止浏览长列表时堆膨胀
function getCachedTemplateJson(file) {
  if (!state.templateCache.has(file)) return null;
  const val = state.templateCache.get(file);
  state.templateCache.delete(file);
  state.templateCache.set(file, val);
  return val;
}

function setCachedTemplateJson(file, obj) {
  if (!file || !obj || typeof obj !== "object") return;
  if (state.templateCache.has(file)) {
    state.templateCache.delete(file);
  } else if (state.templateCache.size >= MAX_TEMPLATE_CACHE) {
    const oldest = state.templateCache.keys().next().value;
    if (oldest !== undefined) state.templateCache.delete(oldest);
  }
  state.templateCache.set(file, obj);
}

// @section load_template_manifest | 直接从浏览器安全目录模块零网络延迟加载 2600+ 内置模板元数据索引
async function loadTemplateManifest() {
  const stats = getTemplateStats();
  const page = listTemplateMeta({});
  return {
    version: "",
    stats,
    templates: page.templates
  };
}

// @section fetch_template_json | 优先命中 64 项 LRU 缓存并按需从目录模块或静态文件懒加载单模板 JSON
async function fetchTemplateJson(fileOrId) {
  const clean = String(fileOrId || "").trim();
  const canonicalId = resolveTemplateId(clean);
  const meta = canonicalId ? getTemplateMeta(canonicalId) : null;
  const cacheKey = meta?.file || clean;

  let obj = getCachedTemplateJson(cacheKey);
  if (obj) return obj;

  if (canonicalId) {
    obj = getTemplateById(canonicalId);
  }
  if (!obj) {
    const targetFile = cacheKey.endsWith(".vfx.json") ? cacheKey : `${cacheKey}.vfx.json`;
    const res = await fetch(`./sdk/templates/${encodeURIComponent(targetFile)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    obj = await res.json();
  }
  setCachedTemplateJson(cacheKey, obj);
  return obj;
}

// @section update_studio_link | 同步在线 Studio 深链参数与 MC3D 导出按钮状态
function updateStudioLink(meta, fileObj) {
  const tplId = meta?.dataId || meta?.id || fileObj?.id || "";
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

// @section select_template | 加载指定模板文件并触发缓存或渐进式实时渲染
async function selectTemplate(file, autoPlay = false) {
  if (state.benchmarkRunning) return;
  const token = ++loadSeq;
  const prevStatusText = statusPill.textContent;
  const prevStatusKind = statusPill.classList.contains("ok")
    ? "ok"
    : (statusPill.classList.contains("err") ? "err" : "");
  const meta = resolveTemplateMeta(file);
  const targetFile = meta?.file || file;
  const cachedObj = getCachedTemplateJson(targetFile);
  if (!cachedObj) setStatus("正在加载模板…");

  try {
    const obj = cachedObj || await fetchTemplateJson(targetFile);
    if (token !== loadSeq || state.benchmarkRunning) {
      if (state.benchmarkRunning && statusPill.textContent === "正在加载模板…") {
        setStatus(prevStatusText, prevStatusKind);
      }
      return;
    }
    state.activeTemplateFile = targetFile;
    if (state.activeTplBtn) {
      state.activeTplBtn.classList.remove("active");
      state.activeTplBtn = null;
    }
    for (const btn of tplList.children) {
      if (btn.dataset?.file === targetFile) {
        btn.classList.add("active");
        state.activeTplBtn = btn;
        break;
      }
    }
    tplTitle.textContent = meta?.name || obj?.name || targetFile;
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
  benchHasResult = false;
  if (benchEngineEl) benchEngineEl.textContent = getEngineCaps().detailLabel;
  if (benchTotalMsEl) benchTotalMsEl.textContent = "—";
  if (benchPixelMsEl) benchPixelMsEl.textContent = "—";
  if (benchAudioMsEl) benchAudioMsEl.textContent = "—";
  if (benchThroughputEl) benchThroughputEl.textContent = "—";
  if (benchAvgMsEl) benchAvgMsEl.textContent = "—";
}

// @section update_bench_stats | 刷新浏览器端性能实测各项指标卡片
function updateBenchStats({ engineLabel, totalMs, pixelMs, audioMs, totalFrames, count }) {
  benchHasResult = true;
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
  ensureRafLoop();
}

// @section get_benchmark_targets | 筛选默认 22 套标准参考 2D 模板集合防止主线程长耗时阻塞
function getDefaultBenchmarkTargets() {
  const curated2d = state.templates.filter(t => t.curated && (t.pipeline || "pixel") !== "mc3d");
  if (curated2d.length > 0) return curated2d;
  return state.templates.filter(t => (t.pipeline || "pixel") !== "mc3d").slice(0, DEFAULT_BENCHMARK_CAP);
}

// @section cancel_browser_benchmark | 安全中止正在进行的浏览器基准测试
function cancelBrowserBenchmark() {
  if (!state.benchmarkRunning) return;
  benchRunId += 1;
  const targets = getDefaultBenchmarkTargets();
  setBenchmarkUiBusy(false, targets.length || DEFAULT_BENCHMARK_CAP);
  if (benchProgressFill) benchProgressFill.style.width = "0%";
  resetBenchStats();
  setBenchStatus("已中止实测", "");
}

// @section run_browser_benchmark | 顺序实测浏览器端标准参考 2D 模板耗时与吞吐并返回结构化摘要
async function runBrowserBenchmark(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const allTargets = state.templates.filter(t => (t.pipeline || "pixel") !== "mc3d");
  const defaultTargets = getDefaultBenchmarkTargets();
  const hasExplicitLimit = Number.isInteger(opts.limit) && opts.limit > 0;
  const targets = hasExplicitLimit
    ? allTargets.slice(0, Math.min(opts.limit, allTargets.length))
    : defaultTargets;
  const limit = targets.length;

  if (opts.cached && state.lastBenchmark && (!hasExplicitLimit || state.lastBenchmark.count === limit)) {
    return { ...state.lastBenchmark, cached: true };
  }
  if (state.benchmarkRunning) {
    return { ok: false, error: "Benchmark is already running" };
  }
  if (!targets.length) {
    setBenchStatus("模板列表尚未就绪", "err");
    return { ok: false, error: "Templates have not finished loading" };
  }
  const signal = opts.signal || null;
  if (signal?.aborted) {
    return { ok: false, aborted: true, error: "Benchmark aborted" };
  }

  const runId = ++benchRunId;
  stopSfx();
  setBenchmarkUiBusy(true, targets.length);
  if (benchProgressFill) benchProgressFill.style.width = "0%";
  setBenchStatus(`正在准备引擎与 ${targets.length} 套参考模板…`);

  try {
    const [audioMod] = await Promise.all([
      loadAudioModule(),
      loadWasmNoiseModule().catch(() => null)
    ]);
    if (runId !== benchRunId || signal?.aborted) {
      if (signal?.aborted) cancelBrowserBenchmark();
      return { ok: false, aborted: true, error: "Benchmark aborted" };
    }

    const loaded = [];
    for (let i = 0; i < targets.length; i++) {
      if (runId !== benchRunId || signal?.aborted) {
        if (signal?.aborted) cancelBrowserBenchmark();
        return { ok: false, aborted: true, error: "Benchmark aborted" };
      }
      const tpl = targets[i];
      const obj = await fetchTemplateJson(tpl.file);
      loaded.push({ tpl, obj });
    }
    if (runId !== benchRunId || signal?.aborted) {
      if (signal?.aborted) cancelBrowserBenchmark();
      return { ok: false, aborted: true, error: "Benchmark aborted" };
    }

    const caps = getEngineCaps();
    let compileMs = 0;
    let pixelMs = 0;
    let audioMs = 0;
    let totalFrames = 0;

    for (let i = 0; i < loaded.length; i++) {
      if (runId !== benchRunId || signal?.aborted) {
        if (signal?.aborted) cancelBrowserBenchmark();
        return { ok: false, aborted: true, error: "Benchmark aborted" };
      }
      const { tpl, obj } = loaded[i];
      setBenchStatus(`实测中 ${i + 1} / ${loaded.length} · ${tpl.name || tpl.file}`);

      const t0 = performance.now();
      const compiled = compileVfxFile(obj, registry);
      const t1 = performance.now();
      const rendered = renderClip(compiled, registry);
      const t2 = performance.now();
      audioMod.bakeClipAudio(rendered, compiled, registry);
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

    if (runId !== benchRunId || signal?.aborted) {
      if (signal?.aborted) cancelBrowserBenchmark();
      return { ok: false, aborted: true, error: "Benchmark aborted" };
    }
    const totalMs = compileMs + pixelMs + audioMs;
    const summary = {
      ok: true,
      engine: caps.detailLabel,
      capabilities: {
        pixel: caps.pixel,
        audio: caps.audio,
        noise: caps.noise
      },
      count: loaded.length,
      totalTemplates: allTargets.length,
      totalFrames,
      totalMs: Number(totalMs.toFixed(2)),
      compileMs: Number(compileMs.toFixed(2)),
      pixelMs: Number(pixelMs.toFixed(2)),
      audioMs: Number(audioMs.toFixed(2)),
      avgMsPerTemplate: Number((loaded.length > 0 ? totalMs / loaded.length : 0).toFixed(2)),
      fpsThroughput: Math.round(totalMs > 0 ? (totalFrames / (totalMs / 1000)) : 0),
      cached: false
    };
    state.lastBenchmark = summary;
    setBenchStatus(`实测完成 · ${loaded.length} 套模板共 ${totalMs.toFixed(1)} ms`, "ok");
    return summary;
  } catch (err) {
    if (runId !== benchRunId) return { ok: false, aborted: true, error: "Benchmark aborted" };
    console.error("[site] benchmark failed:", err);
    setBenchStatus(`实测失败：${err?.message || err}`, "err");
    return { ok: false, error: err?.message || String(err) };
  } finally {
    if (runId === benchRunId) {
      setBenchmarkUiBusy(false, defaultTargets.length || DEFAULT_BENCHMARK_CAP);
      if (btnRunBench && benchStatus?.classList.contains("ok")) {
        btnRunBench.textContent = `重新实测 ${defaultTargets.length || DEFAULT_BENCHMARK_CAP} 套参考模板`;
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

// @section export_png | 复用帧画布导出当前实时烘焙的横向无损 PNG 精灵图
function exportPng() {
  if (!state.render?.frames?.length) return;
  const { width: W, height: H, frameCount: N } = state.render;
  const c = document.createElement("canvas");
  c.width = W * N;
  c.height = H;
  const g = c.getContext("2d");
  for (let f = 0; f < N; f++) {
    const fc = getOrBuildFrameCanvas(f);
    if (fc) g.drawImage(fc, f * W, 0);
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

// @section export_wav | 按需烘焙并导出当前 16-bit 44.1kHz WAV 音效
async function exportWav() {
  if (!state.render) return;
  try {
    if (!state.baked) {
      setStatus("正在烘焙 DSP 音效…");
      await ensureCurrentAudioBaked(false);
    }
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
  } catch (err) {
    setStatus(`导出 WAV 失败：${err?.message || err}`, "err");
  }
}

// @section export_gif | 懒加载导出器并纯浏览器直出无损索引 GIF89a 动图
async function exportGif() {
  if (!state.render?.frames?.length) return;
  try {
    setStatus("正在编码 GIF89a 动图…");
    const { composeRenderFramesRgba, encodeGifRgbaFrames } = await loadExportModule();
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

// @section export_apng | 懒加载导出器并纯浏览器直出全透明通道 APNG 动图
async function exportApng() {
  if (!state.render?.frames?.length) return;
  try {
    setStatus("正在编码 APNG 动图…");
    const { composeRenderFramesRgba, encodeApngRgbaFrames } = await loadExportModule();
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

// @section export_atlas_bundle | 懒加载导出器并打包紧致雪碧图与配套图集清单
async function exportAtlasBundle(label, buildManifest) {
  if (!state.render?.frames?.length) return;
  try {
    setStatus(`正在打包 ${label}…`);
    const exportMod = await loadExportModule();
    const { composeRenderFramesRgba, packSpriteSheet, encodePngRgba } = exportMod;
    const { width: W, height: H, fps } = state.render;
    const rgbaFrames = composeRenderFramesRgba(state.render);
    const packed = packSpriteSheet(rgbaFrames, W, H, { trim: true, padding: 1 });
    const base = (state.activeFileObj?.id || "vfx").replace(/[^a-z0-9_-]+/gi, "_");
    const atlasName = `${base}_atlas.png`;
    const isLoop = state.activeFileObj?.playback?.mode === "loop";
    const anchor = state.activeFileObj?.anchor || null;
    const { text, filename, mime, copyClipboard } = buildManifest({
      exportMod,
      packed,
      atlasName,
      fps,
      base,
      isLoop,
      anchor
    });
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
  exportAtlasBundle("Godot .tres", ({ exportMod, packed, atlasName, fps, base, isLoop, anchor }) => ({
    text: exportMod.formatGodotTres(packed, { imageName: atlasName, fps, name: base, loop: isLoop, anchor }),
    filename: `${base}_godot.tres`,
    mime: "text/plain;charset=utf-8"
  }));
}

// @section export_aseprite_json | 纯浏览器直出 Aseprite JSON 与紧致图集
function exportAsepriteJson() {
  exportAtlasBundle("Aseprite JSON", ({ exportMod, packed, atlasName, fps, base, anchor }) => ({
    text: JSON.stringify(exportMod.formatAsepriteJson(packed, { imageName: atlasName, fps, name: base, anchor }), null, 2),
    filename: `${base}_aseprite.json`,
    mime: "application/json"
  }));
}

// @section export_unity_atlas | 纯浏览器直出 Unity Atlas JSON 与配套图集
function exportUnityAtlas() {
  exportAtlasBundle("Unity Atlas", ({ exportMod, packed, atlasName, fps, base, anchor }) => ({
    text: JSON.stringify(exportMod.formatUnityAtlas(packed, { imageName: atlasName, fps, name: base, anchor }), null, 2),
    filename: `${base}_unity.json`,
    mime: "application/json"
  }));
}

// @section export_phaser_atlas | 纯浏览器直出 Phaser 3 Atlas JSON 与配套图集
function exportPhaserAtlas() {
  exportAtlasBundle("Phaser 3 Atlas", ({ exportMod, packed, atlasName, fps, base, anchor }) => ({
    text: JSON.stringify(exportMod.formatPhaserAtlas(packed, { imageName: atlasName, fps, name: base, anchor }), null, 2),
    filename: `${base}_phaser.json`,
    mime: "application/json"
  }));
}

// @section export_css_keyframes | 纯浏览器直出 CSS 像素动画代码与配套图集
function exportCssKeyframes() {
  exportAtlasBundle("CSS 动画", ({ exportMod, packed, atlasName, fps, base, isLoop, anchor }) => ({
    text: exportMod.formatCssKeyframes(packed, { imageName: atlasName, fps, name: base, loop: isLoop, anchor }),
    filename: `${base}_anim.css`,
    mime: "text/css;charset=utf-8",
    copyClipboard: true
  }));
}

// @section export_mc3d_zip | 懒加载 MC3D 打包器并纯浏览器直出资源包与行为包 ZIP
async function exportMc3dZip() {
  if (!state.activeFileObj || (state.activeFileObj.pipeline || "pixel") !== "mc3d") return;
  try {
    setStatus("正在打包 MC 3D 资源包 + 行为包 ZIP…");
    const { exportMc3dPackZip } = await loadMc3dModule();
    const res = exportMc3dPackZip(state.activeFileObj, { registry });
    downloadBlob(new Blob([res.bytes], { type: "application/zip" }), res.filename);
    const kb = (res.totalBytes / 1024).toFixed(1);
    setStatus(`已直出 ${res.filename} (${res.fileCount} 文件 · ${kb} KB)`, "ok");
  } catch (err) {
    console.error("[site] MC 3D ZIP export failed:", err);
    setStatus(`导出 MC 3D ZIP 失败：${err?.message || err}`, "err");
  }
}

// @section apply_quick_remix | 懒加载变体引擎并按递增种子生成单个程序化变体
async function applyQuickRemix() {
  if (state.benchmarkRunning || !state.baseFileObj) return;
  const token = ++loadSeq;
  try {
    const { remixVfxFile } = await loadRemixModule();
    if (token !== loadSeq || state.benchmarkRunning || !state.baseFileObj) return;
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
  } catch (err) {
    if (token !== loadSeq) return;
    console.error("[site] remix failed:", err);
    setStatus(`生成变体失败：${err?.message || err}`, "err");
  }
}

// @section reset_quick_remix | 清除色相偏移与变体覆写并还原当前内置模板
function resetQuickRemix() {
  if (state.benchmarkRunning || !state.baseFileObj) return;
  state.activeFileObj = state.baseFileObj;
  state.remixActive = false;
  state.hueShift = 0;
  state.satScale = 1;
  state.lightShift = 0;
  state.speed = 1;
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
  const stats = typeof registry.getStats === "function" ? registry.getStats() : null;
  const palettes = typeof registry.listCurated === "function"
    ? registry.listCurated("palette")
    : registry.list("palette");
  const elements = typeof registry.listCurated === "function"
    ? registry.listCurated("element")
    : registry.list("element");

  const fmtNum = n => Number(n || 0).toLocaleString("en-US");
  const palTotal = stats?.byType?.palette?.total ?? palettes.length;
  const elemTotal = stats?.byType?.element?.total ?? elements.length;
  const traitTotal = stats?.byType?.trait?.total ?? registry.list("trait").length;
  const bodyTotal = stats?.byType?.body?.total ?? registry.list("body").length;
  const texTotal = stats?.byType?.texture?.total ?? registry.list("texture").length;

  document.getElementById("metric-palettes").textContent = `${fmtNum(palTotal)} 套色板`;
  document.getElementById("metric-elements").textContent = `${fmtNum(elemTotal)} 种元素`;
  document.getElementById("metric-traits").textContent = `${fmtNum(traitTotal)} 种修饰`;
  document.getElementById("metric-shapes").textContent = `${fmtNum(bodyTotal + texTotal)} 种形态 · ${fmtNum(bodyTotal)} 主体 · ${fmtNum(texTotal)} 笔触`;
  const heroPalEl = document.getElementById("hero-pal-count");
  if (heroPalEl) heroPalEl.textContent = `${fmtNum(palTotal)} 套`;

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

// @section bind_visibility_lifecycle | 监听舞台可视区域与页签可见性以自动启停动画循环
function bindVisibilityLifecycle() {
  if (typeof IntersectionObserver !== "undefined" && stageBox) {
    const observer = new IntersectionObserver(entries => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      stageVisible = entry.isIntersecting;
      if (!stageVisible) stopSfx();
      ensureRafLoop();
    }, { threshold: 0.01 });
    observer.observe(stageBox);
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopSfx();
    ensureRafLoop();
  });

  const markUserGesture = () => { userGestureUnlocked = true; };
  window.addEventListener("pointerdown", markUserGesture, { once: true, capture: true, passive: true });
  window.addEventListener("keydown", markUserGesture, { once: true, capture: true, passive: true });
}

// @section bind_ui | 绑定画布缩放、背景、播放控制、导出、基准测试与快捷键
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
    ensureRafLoop();
  });

  document.getElementById("btn-prev").addEventListener("click", () => {
    if (!state.render) return;
    state.playing = false;
    stopSfx();
    ensureRafLoop();
    document.getElementById("btn-play").textContent = "播放";
    state.frame = (state.frame - 1 + state.render.frameCount) % state.render.frameCount;
    paintFrame();
    updateScrubberActive();
  });

  document.getElementById("btn-next").addEventListener("click", () => {
    if (!state.render) return;
    state.playing = false;
    stopSfx();
    ensureRafLoop();
    document.getElementById("btn-play").textContent = "播放";
    state.frame = (state.frame + 1) % state.render.frameCount;
    paintFrame();
    updateScrubberActive();
  });

  document.getElementById("btn-audio").addEventListener("click", e => {
    state.audioOn = !state.audioOn;
    e.target.classList.toggle("active", state.audioOn);
    e.target.textContent = state.audioOn ? "音效开" : "静音";
    if (!state.audioOn) {
      stopSfx();
    } else if (!state.baked) {
      ensureCurrentAudioBaked(true);
    } else {
      playSfx();
    }
    paintWave();
  });

  document.getElementById("btn-dry").addEventListener("click", e => {
    state.dryAudio = !state.dryAudio;
    e.target.classList.toggle("active", state.dryAudio);
    e.target.textContent = state.dryAudio ? "原始干声" : "合成音";
    if (!state.baked) {
      ensureCurrentAudioBaked(true);
    } else {
      syncAudioBuffer(true);
    }
  });

  const replay = () => {
    if (!state.render) return;
    state.frame = 0;
    state.accum = 0;
    paintFrame();
    updateScrubberActive();
    if (!state.baked) {
      ensureCurrentAudioBaked(true);
    } else {
      playSfx();
    }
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

  if (btnRunBench) btnRunBench.addEventListener("click", () => runBrowserBenchmark());
  if (btnCancelBench) btnCancelBench.addEventListener("click", cancelBrowserBenchmark);

  let tplSearchTimer = null;
  tplSearch?.addEventListener("input", () => {
    clearTimeout(tplSearchTimer);
    tplSearchTimer = setTimeout(() => {
      state.tplQuery = tplSearch.value.trim();
      state.tplOffset = 0;
      if (state.tplQuery && state.tplScope === "curated") {
        state.tplScope = "all";
        syncTemplateScopeUi();
      }
      renderTemplatePage();
    }, 90);
  });

  document.querySelectorAll("#tpl-scope-seg .seg-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      state.tplScope = btn.dataset.scope || "curated";
      state.tplCategory = "";
      state.tplOffset = 0;
      syncTemplateScopeUi();
      populateSiteCategorySelect();
      renderTemplatePage();
    });
  });

  tplCatSel?.addEventListener("change", () => {
    state.tplCategory = tplCatSel.value || "";
    state.tplOffset = 0;
    if (state.tplCategory && state.tplScope === "curated") {
      state.tplScope = "all";
      syncTemplateScopeUi();
    }
    renderTemplatePage();
  });

  tplPagePrev?.addEventListener("click", () => {
    if (state.tplOffset <= 0) return;
    state.tplOffset = Math.max(0, state.tplOffset - TPL_PAGE_SIZE);
    renderTemplatePage();
  });
  tplPageNext?.addEventListener("click", () => {
    if (!state.tplHasMore) return;
    state.tplOffset += TPL_PAGE_SIZE;
    renderTemplatePage();
  });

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

  bindVisibilityLifecycle();

  window.addEventListener("pagehide", () => {
    stopRafLoop();
    cancelBrowserBenchmark();
    stopSfx();
    if (webmcpHandle && typeof webmcpHandle.dispose === "function") {
      try { webmcpHandle.dispose(); } catch {}
      webmcpHandle = null;
    }
    if (audioCtx && audioCtx.state !== "closed") {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
  });
}

// @section get_site_overrides_snapshot | 获取演练台当前生效的全部覆写参数快照
function getSiteOverridesSnapshot() {
  return {
    palette: state.paletteOverride || "",
    hue: state.hueShift || 0,
    sat: state.satScale ?? 1,
    light: state.lightShift || 0,
    element: state.elementOverride ?? "__keep__",
    speed: state.speed ?? 1,
    whitebox: Boolean(state.whitebox)
  };
}

// @section resolve_template_meta | 按文件名模板 ID 或历史 dataId O(1) 匹配内置模板元数据
function resolveTemplateMeta(fileOrId) {
  if (typeof fileOrId !== "string" || !fileOrId.trim()) return null;
  const clean = fileOrId.trim();
  const canonicalId = resolveTemplateId(clean);
  if (canonicalId) return getTemplateMeta(canonicalId);
  return state.templates.find(
    t => t.file === clean || t.id === clean || t.dataId === clean || t.file === `${clean}.vfx.json`
  ) || null;
}

// @section sync_template_scope_ui | 同步演练台模板范围分段按钮激活态
function syncTemplateScopeUi() {
  document.querySelectorAll("#tpl-scope-seg .seg-btn").forEach(b => {
    b.classList.toggle("active", (b.dataset.scope || "") === state.tplScope);
  });
}

// @section populate_site_category_select | 按当前模板范围填充分类下拉筛选选项
function populateSiteCategorySelect() {
  if (!tplCatSel) return;
  const catCounts = state.templateStats?.facets?.categories || {};
  const cats = Object.keys(catCounts).filter(k => {
    if (state.tplScope === "mc3d") return k.startsWith("mc3d_") || k === "attack_melee" || k === "buff_shield";
    if (state.tplScope === "pixel") return !(k.startsWith("mc3d_") || k === "attack_melee" || k === "buff_shield");
    return true;
  }).sort((a, b) => (catCounts[b] || 0) - (catCounts[a] || 0));
  tplCatSel.innerHTML = `<option value="">全部分类</option>` + cats.map(c =>
    `<option value="${esc(c)}" ${state.tplCategory === c ? "selected" : ""}>${esc(SITE_CAT_LABELS[c] || c)} (${catCounts[c]})</option>`
  ).join("");
}

// @section render_template_page | 以每页 24 张卡片分页渲染模板按钮列表保持 O(1) DOM 规模
function renderTemplatePage() {
  const queryOpts = {
    q: state.tplQuery,
    category: state.tplCategory,
    offset: state.tplOffset,
    limit: TPL_PAGE_SIZE
  };
  if (state.tplScope === "curated") queryOpts.curatedOnly = true;
  else if (state.tplScope === "pixel") queryOpts.pipeline = "pixel";
  else if (state.tplScope === "mc3d") queryOpts.pipeline = "mc3d";

  const page = listTemplateMeta(queryOpts);
  state.tplHasMore = Boolean(page.hasMore);

  tplList.innerHTML = "";
  state.activeTplBtn = null;
  const frag = document.createDocumentFragment();

  if (!page.templates.length) {
    const empty = document.createElement("div");
    empty.className = "tpl-empty";
    empty.textContent = "无匹配模板，请清空搜索词或切换分类";
    frag.appendChild(empty);
  } else {
    for (const tpl of page.templates) {
      const btn = document.createElement("button");
      btn.type = "button";
      const isActive = tpl.file === state.activeTemplateFile;
      btn.className = `tpl-btn ${isActive ? "active" : ""}`;
      btn.dataset.file = tpl.file;
      const isMc3d = (tpl.pipeline || "pixel") === "mc3d";
      const tplFrames = tpl.frames ?? tpl.playback?.frames ?? tpl.playback?.frameCount;
      const frameTag = tplFrames ? `${tplFrames} 帧` : "";
      const catLabel = SITE_CAT_LABELS[tpl.category] || tpl.category || "";
      const tags = [frameTag, catLabel, ...(tpl.elements || [])].filter(Boolean).join(" · ");
      const badgeHtml = isMc3d
        ? `<span class="tpl-badge mc3d">MC 3D</span>`
        : (tpl.curated ? `<span class="tpl-badge curated">精选</span>` : "");
      const palDef = registry.get("palette", tpl.paletteId || tpl.palette || "azure");
      const palColors = palDef?.colors || palDef?.palette || [];
      const rampHtml = palColors.length === 7
        ? `<span class="tpl-ramp">${palColors.map(c => `<span style="background:${esc(c)}"></span>`).join("")}</span>`
        : "";
      btn.innerHTML = `${rampHtml}<span class="tpl-row"><span class="tpl-name">${esc(tpl.name || tpl.file)}</span>${badgeHtml}</span><span class="tpl-sub">${esc(tags || tpl.file)}</span>`;
      btn.addEventListener("click", () => selectTemplate(tpl.file, true));
      if (isActive) state.activeTplBtn = btn;
      frag.appendChild(btn);
    }
  }
  tplList.appendChild(frag);

  if (tplPager) {
    const showPager = page.filtered > TPL_PAGE_SIZE;
    tplPager.classList.toggle("hidden", !showPager);
    if (showPager && tplPageInfo) {
      const curPage = Math.floor(page.offset / TPL_PAGE_SIZE) + 1;
      const totalPages = Math.max(1, Math.ceil(page.filtered / TPL_PAGE_SIZE));
      tplPageInfo.textContent = `第 ${curPage}/${totalPages} 页 · ${page.filtered} 套`;
    }
    if (tplPagePrev) tplPagePrev.disabled = page.offset <= 0;
    if (tplPageNext) tplPageNext.disabled = !page.hasMore;
  }
}

// @section build_site_webmcp_api | 组装面向 WebMCP 桥接层的演练台受控状态与缓存接口
function buildSiteWebMcpApi() {
  return {
    getState() {
      const caps = getEngineCaps();
      const meta = state.templates.find(t => t.file === state.activeTemplateFile) || null;
      return {
        activeTemplate: state.activeTemplateFile
          ? {
              file: state.activeTemplateFile,
              id: meta?.id || state.activeFileObj?.id || "",
              name: meta?.name || state.activeFileObj?.name || state.activeTemplateFile,
              pipeline: state.activeFileObj?.pipeline || meta?.pipeline || "pixel",
              category: meta?.category || state.activeFileObj?.category || ""
            }
          : null,
        templatesCount: state.templates.length,
        clipReady: Boolean(state.clipReady),
        playing: Boolean(state.playing),
        dimensions: state.render
          ? {
              width: state.render.width,
              height: state.render.height,
              frameCount: state.render.frameCount,
              fps: state.render.fps
            }
          : null,
        overrides: getSiteOverridesSnapshot(),
        engine: {
          pixelWasm: caps.pixel,
          audioWasm: wasmCaps.audio,
          noiseWasm: wasmCaps.noise,
          label: caps.detailLabel
        },
        telemetry: state.inspection || state.activeCacheEntry?.inspection || null,
        cache: {
          entries: clipCache.size,
          maxEntries: MAX_CLIP_CACHE
        },
        benchmarkRunning: Boolean(state.benchmarkRunning),
        hasLastBenchmark: Boolean(state.lastBenchmark)
      };
    },

    listTemplates() {
      return state.templates;
    },

    async getTemplateByFile(fileName) {
      if (typeof fileName !== "string" || !fileName.trim()) return null;
      const clean = fileName.trim();
      const matched = resolveTemplateMeta(clean);
      const targetFile = matched ? matched.file : clean;
      if (
        !targetFile.endsWith(".vfx.json")
        || targetFile.includes("/")
        || targetFile.includes("\\")
        || targetFile.includes("..")
      ) {
        return null;
      }
      try {
        return await fetchTemplateJson(targetFile);
      } catch {
        return null;
      }
    },

    async selectTemplate(fileOrId, { includeTelemetry = true } = {}) {
      if (state.benchmarkRunning) {
        return { ok: false, error: "Benchmark is currently running" };
      }
      const matched = resolveTemplateMeta(fileOrId);
      const targetFile = matched ? matched.file : String(fileOrId || "").trim();
      if (
        !targetFile
        || !targetFile.endsWith(".vfx.json")
        || targetFile.includes("/")
        || targetFile.includes("\\")
        || targetFile.includes("..")
      ) {
        return { ok: false, error: `Unknown template "${fileOrId}"` };
      }
      await selectTemplate(targetFile, false);
      if (state.activeTemplateFile !== targetFile) {
        return { ok: false, error: `Failed to load template "${targetFile}"` };
      }
      const bakeResult = activeBakePromise ? await activeBakePromise : null;
      const entry = bakeResult?.entry || state.activeCacheEntry;
      if (!entry?.render) {
        return { ok: false, error: bakeResult?.error || `Failed to render "${targetFile}"` };
      }
      if (includeTelemetry && !entry.inspection) {
        await bakeEntryAudioAndInspect(entry, bakeSeq, false);
      }
      const meta = resolveTemplateMeta(targetFile);
      return {
        ok: true,
        file: targetFile,
        id: meta?.id || state.activeFileObj?.id || "",
        name: meta?.name || state.activeFileObj?.name || targetFile,
        pipeline: state.activeFileObj?.pipeline || meta?.pipeline || "pixel",
        width: entry.render.width,
        height: entry.render.height,
        frameCount: entry.render.frameCount,
        fps: entry.render.fps,
        cached: Boolean(bakeResult?.cached),
        telemetry: entry.inspection || null
      };
    },

    async setOverrides(opts = {}) {
      if (state.benchmarkRunning) {
        return { ok: false, error: "Benchmark is currently running" };
      }
      const input = opts && typeof opts === "object" ? opts : {};
      let needsRebake = false;

      if (input.reset) {
        state.paletteOverride = "";
        state.elementOverride = "__keep__";
        state.hueShift = 0;
        state.satScale = 1;
        state.lightShift = 0;
        state.speed = 1;
        state.whitebox = false;
        needsRebake = true;
      }

      if (typeof input.paletteId === "string") {
        const palId = input.paletteId.trim();
        if (palId && !registry.get("palette", palId)) {
          return { ok: false, error: `Unknown paletteId "${palId}"` };
        }
        if (state.paletteOverride !== palId) {
          state.paletteOverride = palId;
          needsRebake = true;
        }
        if (input.whitebox === undefined && state.whitebox) {
          state.whitebox = false;
          needsRebake = true;
        }
      }

      if (typeof input.elementId === "string") {
        const elemId = input.elementId.trim();
        if (elemId && elemId !== "__keep__" && !registry.get("element", elemId)) {
          return { ok: false, error: `Unknown elementId "${elemId}"` };
        }
        if (state.elementOverride !== elemId) {
          state.elementOverride = elemId;
          needsRebake = true;
        }
        if (input.whitebox === undefined && state.whitebox) {
          state.whitebox = false;
          needsRebake = true;
        }
      }

      if (Number.isFinite(input.hueShift)) {
        const hue = Math.max(-180, Math.min(180, Math.round(input.hueShift)));
        if (state.hueShift !== hue) {
          state.hueShift = hue;
          needsRebake = true;
        }
        if (input.whitebox === undefined && state.whitebox) {
          state.whitebox = false;
          needsRebake = true;
        }
      }

      if (Number.isFinite(input.satScale)) {
        const sat = Math.max(0, Math.min(4, Number(input.satScale)));
        if (state.satScale !== sat) {
          state.satScale = sat;
          needsRebake = true;
        }
        if (input.whitebox === undefined && state.whitebox) {
          state.whitebox = false;
          needsRebake = true;
        }
      }

      if (Number.isFinite(input.lightShift)) {
        const light = Math.max(-1, Math.min(1, Number(input.lightShift)));
        if (state.lightShift !== light) {
          state.lightShift = light;
          needsRebake = true;
        }
        if (input.whitebox === undefined && state.whitebox) {
          state.whitebox = false;
          needsRebake = true;
        }
      }

      if (typeof input.whitebox === "boolean" && state.whitebox !== input.whitebox) {
        state.whitebox = input.whitebox;
        needsRebake = true;
      }

      if (Number.isFinite(input.speed)) {
        state.speed = Math.max(0.1, Math.min(4, Number(input.speed)));
      }

      if (hueShiftRange) hueShiftRange.value = String(state.hueShift);
      syncMixerSelection();
      updateHuePreview();

      let cached = true;
      let entry = state.activeCacheEntry;
      if (needsRebake && state.activeFileObj) {
        const bakeResult = await bakeCurrent(false);
        cached = Boolean(bakeResult?.cached);
        entry = bakeResult?.entry || state.activeCacheEntry;
        if (!entry?.render) {
          return { ok: false, error: bakeResult?.error || "Failed to re-bake active template" };
        }
      }

      if (input.includeTelemetry !== false && entry?.render && !entry.inspection) {
        await bakeEntryAudioAndInspect(entry, bakeSeq, false);
      }

      const render = entry?.render || state.render;
      return {
        ok: true,
        overrides: getSiteOverridesSnapshot(),
        width: render?.width ?? null,
        height: render?.height ?? null,
        frameCount: render?.frameCount ?? null,
        fps: render?.fps ?? null,
        cached,
        rebaked: needsRebake,
        telemetry: entry?.inspection || state.inspection || null
      };
    },

    async runBenchmark(opts = {}) {
      return runBrowserBenchmark(opts);
    },

    async renderClipAsync(project, customRegistry = null, { includeAudio = false, whitebox = false } = {}) {
      const effRegistry = customRegistry || registry;
      const compiled = Array.isArray(project?.layers) && project?.stage && project?.clip
        ? project
        : compileVfxFile(project, effRegistry);

      for (const cachedEntry of clipCache.values()) {
        if (cachedEntry?.compiled === compiled && cachedEntry.render && (!whitebox || state.whitebox)) {
          let audio = null;
          if (includeAudio) {
            if (!cachedEntry.baked) {
              const audioMod = await loadAudioModule();
              cachedEntry.baked = audioMod.bakeClipAudio(cachedEntry.render, compiled, effRegistry);
              cachedEntry.peaks = cachedEntry.baked?.wetPeaks || null;
            }
            audio = cachedEntry.baked;
          }
          return { render: cachedEntry.render, audio };
        }
      }

      const targetCompiled = whitebox
        ? {
            ...compiled,
            layers: (compiled.layers || []).map(layer => ({
              ...layer,
              paletteId: "mono",
              elementId: null,
              elementPaletteId: null,
              elementPaletteDerive: undefined,
              paletteTransform: undefined,
              traits: Array.isArray(layer.traits)
                ? layer.traits.map(tr => ({ ...tr, elementId: null, paletteId: null, paletteDerive: undefined }))
                : layer.traits
            }))
          }
        : compiled;

      const render = renderClip(targetCompiled, effRegistry);
      let audio = null;
      if (includeAudio) {
        const audioMod = await loadAudioModule();
        audio = audioMod.bakeClipAudio(render, targetCompiled, effRegistry);
      }
      return { render, audio };
    }
  };
}

// @section schedule_webmcp_bootstrap | 首屏完成后按原生宿主优先或主线程空闲时机懒加载 WebMCP 桥接
function scheduleWebMcpBootstrap() {
  if (webmcpBootPromise) return;
  const start = () => {
    if (webmcpBootPromise) return;
    webmcpBootPromise = import("./webmcp-bridge.js")
      .then(mod => {
        if (typeof mod?.initSiteWebMcp === "function") {
          webmcpHandle = mod.initSiteWebMcp(buildSiteWebMcpApi());
        }
        return webmcpHandle;
      })
      .catch(err => {
        webmcpBootPromise = null;
        console.warn("[site] WebMCP lazy bootstrap skipped:", err?.message || err);
        return null;
      });
  };
  const hasNativeHost = Boolean(
    (typeof document !== "undefined" && document?.modelContext)
    || (typeof navigator !== "undefined" && navigator?.modelContext)
  );
  if (hasNativeHost) {
    Promise.resolve().then(start);
  } else {
    scheduleIdleTask(start, 1800);
  }
}

// @section boot | 单请求水合模板合集并启动首帧瞬时点亮与实时预览
async function boot() {
  const manifestPromise = loadTemplateManifest();
  renderMixerControls();
  renderEngineBadge();
  bindUi();
  registerServiceWorker();
  try {
    const manifest = await manifestPromise;
    if (manifest.version) {
      document.getElementById("version-badge").textContent = `v${manifest.version}`;
    }
    state.templates = Array.isArray(manifest.templates) ? manifest.templates : [];
    state.templateStats = manifest.stats || getTemplateStats();
    const mc3dCount = state.templateStats?.mc3d ?? state.templates.filter(t => (t.pipeline || "pixel") === "mc3d").length;
    const pixelCount = state.templateStats?.pixel ?? (state.templates.length - mc3dCount);
    const totalCount = state.templateStats?.total ?? state.templates.length;
    const benchRefCount = getDefaultBenchmarkTargets().length || DEFAULT_BENCHMARK_CAP;
    const fmtNum = n => Number(n || 0).toLocaleString("en-US");

    tplCount.textContent = mc3dCount > 0
      ? `${fmtNum(totalCount)} 套 (${fmtNum(pixelCount)} 2D · ${fmtNum(mc3dCount)} MC3D)`
      : `${fmtNum(totalCount)} 套`;
    const heroTplSummary = document.getElementById("hero-tpl-summary");
    if (heroTplSummary && totalCount > 0) {
      heroTplSummary.textContent = mc3dCount > 0
        ? `${fmtNum(totalCount)} 套内置模板（${fmtNum(pixelCount)} 套 2D 像素 + ${fmtNum(mc3dCount)} 套 MC 3D 模板）`
        : `${fmtNum(totalCount)} 套内置模板`;
    }
    const qsTplCount = document.getElementById("qs-tpl-count");
    if (qsTplCount && totalCount > 0) {
      qsTplCount.textContent = `全部 ${fmtNum(totalCount)} 套内置模板`;
    }
    const benchTplDesc = document.getElementById("bench-tpl-desc");
    if (benchTplDesc && benchRefCount > 0) {
      benchTplDesc.textContent = `在当前浏览器内顺序执行 ${benchRefCount} 套标准参考 2D 像素模板（共内置 ${fmtNum(pixelCount)} 套 2D）的编译、全帧渲染与 44.1 kHz DSP 音效烘焙（不含网络耗时）。`;
    }
    if (btnRunBench && benchRefCount > 0) {
      btnRunBench.textContent = `在当前浏览器实测 ${benchRefCount} 套参考模板`;
    }

    syncTemplateScopeUi();
    populateSiteCategorySelect();
    renderTemplatePage();

    const preferred = state.templates.find(t => t.file === "attack_crescent.vfx.json") || state.templates[0];
    if (preferred) {
      await selectTemplate(preferred.file, false);
    } else {
      setStatus("未找到内置模板", "err");
    }
    if (btnRunBench) {
      btnRunBench.disabled = benchRefCount === 0;
    }
  } catch (err) {
    console.error("[site] bootstrap failed:", err);
    setStatus(`初始化失败：${err?.message || err}`, "err");
  } finally {
    scheduleWebMcpBootstrap();
  }
}

// @section tick | 驱动按模板帧率与倍速步进的离屏贴图播放与循环音效触发
function tick(now) {
  rafId = 0;
  if (!shouldRunRaf()) return;
  const dt = Math.min(0.1, Math.max(0, (now - lastMs) / 1000));
  lastMs = now;
  const step = 1 / Math.max(1, (state.render.fps || 24) * Math.max(0.1, state.speed || 1));
  state.accum += dt;
  if (state.accum >= step) {
    state.accum %= step;
    const prev = state.frame;
    state.frame = (state.frame + 1) % state.render.frameCount;
    paintFrame();
    updateScrubberActive();
    if (state.frame < prev) playSfx();
  }
  if (shouldRunRaf()) {
    rafId = requestAnimationFrame(tick);
  }
}

boot();
