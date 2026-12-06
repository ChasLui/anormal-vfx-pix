/**
 * VFX SDK Live Audio-Visual Previewer runtime (CSP-compliant external ES module).
 * Supports both drag-and-drop rendered bundle playback and live SDK asset baking over HTTP.
 */
const stageBox = document.getElementById("stage-box");
const canvas = document.getElementById("stage-canvas");
const ctx = canvas.getContext("2d");
const waveCanvas = document.getElementById("wave-canvas");
const wctx = waveCanvas.getContext("2d");
const dropZone = document.getElementById("drop-zone");
const dropEmpty = document.getElementById("drop-empty");
const framesBar = document.getElementById("frames-bar");
const frameReadout = document.getElementById("frame-readout");
const metaReadout = document.getElementById("meta-readout");
const statusPill = document.getElementById("status-pill");
const fileListEl = document.getElementById("file-list");
const filePicker = document.getElementById("file-picker");
const vfxFilePicker = document.getElementById("vfx-file-picker");
const telBar = document.getElementById("tel-bar");
const telGradeEl = document.getElementById("tel-grade");
const telCovEl = document.getElementById("tel-cov");
const telPeakEl = document.getElementById("tel-peak");
const telLoopEl = document.getElementById("tel-loop");
const telWarnsEl = document.getElementById("tel-warns");
const hueShiftRange = document.getElementById("sdk-hue-shift");
const hueValEl = document.getElementById("sdk-hue-val");
const hueStripEl = document.getElementById("sdk-hue-strip");
const speedSel = document.getElementById("sel-speed");
const pingPongBtn = document.getElementById("btn-pingpong");

const state = {
  mode: "drop", // "drop" | "sdk"
  playing: true,
  audioOn: true,
  speed: 1,
  pingPong: false,
  dir: 1,
  scale: 3,
  bg: "checker",
  frame: 0,
  accum: 0,
  width: 128,
  height: 128,
  frameCount: 20,
  fps: 24,
  showFront: true,
  showBack: true,
  // Dropped assets
  frontImg: null,
  backImg: null,
  frontName: "",
  backName: "",
  wavName: "",
  metaName: "",
  impactFrames: new Set(),
  // SDK live state
  sdk: null,
  sdkRender: null,
  sdkBaked: null,
  sdkInspection: null,
  sdkVfxFile: null,
  sdkVfxName: "",
  sdkKind: "curve",
  sdkHueShift: 0,
  sdkWhitebox: false,
  sdkDry: false,
  sdkTraits: new Set(["afterimage"]),
  // Decoded WebAudio buffer & peaks
  audioBuffer: null,
  peaks: null
};

const ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" };
const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ESC_MAP[ch]);

// @section set_status | 更新顶部状态栏提示文本与样式
function setStatus(text, kind = "") {
  statusPill.textContent = text;
  statusPill.classList.toggle("ok", kind === "ok");
  statusPill.classList.toggle("err", kind === "err");
}

// @section download_blob | 触发二进制文件下载并延迟释放对象 URL
function downloadBlob(blob, filename) {
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

// WebAudio Engine
let audioCtx = null, curSrc = null, playSeq = 0;

// @section ensure_audio | 按需初始化并恢复浏览器 WebAudio 上下文
function ensureAudio() {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 44100 });
    if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    return audioCtx;
  } catch {
    return null;
  }
}

// @section stop_sfx | 停止当前音效播放并断开音频节点
function stopSfx() {
  playSeq++;
  if (!curSrc) return;
  const src = curSrc;
  curSrc = null;
  try { src.onended = null; } catch {}
  try { src.stop(); } catch {}
  try { src.disconnect(); } catch {}
}

// @section play_sfx | 播放当前已解码或烘焙的立体声音效
function playSfx() {
  if (!state.audioOn || !state.audioBuffer) return;
  const ac = ensureAudio();
  if (!ac) return;
  stopSfx();
  const token = ++playSeq;
  const startNow = () => {
    if (!state.audioOn || !state.audioBuffer || token !== playSeq || ac.state !== "running") return;
    try {
      const src = ac.createBufferSource();
      src.buffer = state.audioBuffer;
      src.playbackRate.value = state.speed;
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

window.addEventListener("pagehide", () => {
  stopSfx();
  if (audioCtx && audioCtx.state !== "closed") {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
});

// @section build_peaks | 从音频缓冲区抽取波形包络峰值数组
function buildPeaksFromBuffer(ab, bars = 72) {
  const ch = ab.getChannelData(0);
  const step = Math.max(1, Math.floor(ch.length / bars));
  const out = new Float32Array(bars);
  for (let i = 0; i < bars; i++) {
    let m = 0;
    for (let k = 0; k < step; k++) {
      const v = Math.abs(ch[i * step + k] || 0);
      if (v > m) m = v;
    }
    out[i] = m;
  }
  return out;
}

// @section stereo_to_audio_buffer | 将双声道浮点采样封装为 WebAudio 缓冲区
function stereoToAudioBuffer(L, R, sr = 44100) {
  if (!L?.length || !R?.length) return null;
  const ac = ensureAudio();
  if (!ac) return null;
  const ab = ac.createBuffer(2, L.length, sr);
  ab.getChannelData(0).set(L);
  ab.getChannelData(1).set(R);
  return ab;
}

// @section apply_canvas_size | 按当前缩放倍数同步舞台画布尺寸与元信息
function applyCanvasSize() {
  canvas.width = state.width;
  canvas.height = state.height;
  canvas.style.width = `${state.width * state.scale}px`;
  canvas.style.height = `${state.height * state.scale}px`;
  metaReadout.textContent = `${state.width}×${state.height} · ${state.fps} fps`;
}

// @section rebuild_scrubber | 重建底部时间轴帧格按钮与冲击帧标记
function rebuildScrubber() {
  framesBar.innerHTML = "";
  for (let f = 0; f < state.frameCount; f++) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `fcell ${f === state.frame ? "cur" : ""} ${state.impactFrames.has(f) ? "impact" : ""}`;
    b.textContent = state.frameCount <= 24 ? String(f).padStart(2, "0") : (f % 2 === 0 ? f : "");
    b.addEventListener("click", () => { state.frame = f; paintFrame(); updateScrubberActive(); });
    framesBar.appendChild(b);
  }
}

// @section update_scrubber_active | 高亮当前播放帧并刷新帧号与波形游标
function updateScrubberActive() {
  const cells = framesBar.children;
  for (let i = 0; i < cells.length; i++) cells[i].classList.toggle("cur", i === state.frame);
  frameReadout.textContent = `帧 ${String(state.frame + 1).padStart(2, "0")} / ${String(state.frameCount).padStart(2, "0")}`;
  paintWave();
}

// @section paint_wave | 绘制音效包络波形图与当前播放进度线
function paintWave() {
  const ww = waveCanvas.width, wh = waveCanvas.height, mid = wh * 0.5;
  wctx.clearRect(0, 0, ww, wh);
  if (state.peaks) {
    const n = state.peaks.length, bw = ww / n;
    for (let i = 0; i < n; i++) {
      const h = Math.max(1.2, state.peaks[i] * wh * 0.44);
      wctx.fillStyle = state.audioOn ? "rgba(134, 211, 178, 0.82)" : "rgba(139, 146, 161, 0.35)";
      wctx.fillRect(i * bw, mid - h, Math.max(1, bw - 1), h * 2);
    }
  }
  const px = ((state.frame + 0.5) / Math.max(1, state.frameCount)) * ww;
  wctx.fillStyle = "#eceef2";
  wctx.fillRect(px, 0, 1.5, wh);
}

// @section alpha_blend | 按标准 Porter-Duff Over 合成前后景像素缓冲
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

let scratchBuf = null, scratchImg = null, scratchW = 0, scratchH = 0;

// @section paint_frame | 绘制当前帧的 SDK 烘焙缓冲或拖放精灵图切片
function paintFrame() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (state.mode === "sdk" && state.sdkRender && state.sdkRender.frames?.length) {
    const { width: W, height: H, frames } = state.sdkRender;
    const f = Math.max(0, Math.min(state.frame, frames.length - 1));
    if (!scratchBuf || scratchW !== W || scratchH !== H) {
      scratchW = W; scratchH = H;
      scratchBuf = new Uint8ClampedArray(W * H * 4);
      scratchImg = new ImageData(scratchBuf, W, H);
    }
    scratchBuf.fill(0);
    if (frames[f].back) alphaBlend(scratchBuf, frames[f].back);
    if (frames[f].front) alphaBlend(scratchBuf, frames[f].front);
    ctx.putImageData(scratchImg, 0, 0);
    return;
  }
  if (state.mode === "drop" && (state.frontImg || state.backImg)) {
    const fw = state.width, fh = state.height, sx = state.frame * fw;
    ctx.imageSmoothingEnabled = false;
    if (state.showBack && state.backImg) ctx.drawImage(state.backImg, sx, 0, fw, fh, 0, 0, fw, fh);
    if (state.showFront && state.frontImg) ctx.drawImage(state.frontImg, sx, 0, fw, fh, 0, 0, fw, fh);
  }
}

// =========================================================================
// MODE A: DRAG-AND-DROP BUNDLE LOADER
// =========================================================================

// @section render_file_list | 渲染已载入的渲染成品文件清单
function renderFileList() {
  const items = [];
  if (state.frontName) items.push(["前景序列图", state.frontName]);
  if (state.backName) items.push(["后景序列图", state.backName]);
  if (state.wavName) items.push(["同步音效 WAV", state.wavName]);
  if (state.metaName) items.push(["元数据 JSON", state.metaName]);
  fileListEl.innerHTML = items.length
    ? items.map(([k, v]) => `<div class="file-item"><span>${esc(k)}</span><span title="${esc(v)}">${esc(v)}</span></div>`).join("")
    : `<div class="file-item"><span>等待拖入文件</span><span>-</span></div>`;
}

// @section update_telemetry_hud | 刷新顶部实时质量遥测评级覆盖率与告警徽标
function updateTelemetryHud(report) {
  state.sdkInspection = report || null;
  if (!telBar) return;
  const visible = state.mode === "sdk" && Boolean(report);
  telBar.classList.toggle("hidden", !visible);
  if (!report) return;
  const g = report.grade || "D";
  const gCls = (g === "S" || g === "A") ? "ok" : (g === "B" ? "mid" : "err");
  if (telGradeEl) {
    telGradeEl.textContent = `质量 ${g} · ${report.score}`;
    telGradeEl.className = `pill ${gCls}`;
  }
  const vis = report.visual || {};
  if (telCovEl) telCovEl.textContent = `覆盖率 ${((vis.peakCoverage || 0) * 100).toFixed(1)}%`;
  if (telPeakEl) telPeakEl.textContent = `峰值帧 F${(vis.peakFrame ?? 0) + 1}`;
  if (telLoopEl) telLoopEl.textContent = `循环度 ${Math.round((vis.loopSeamlessScore ?? 0) * 100)}%`;
  if (telWarnsEl) {
    const warns = Array.isArray(report.warnings) ? report.warnings : [];
    telWarnsEl.textContent = warns.length === 0 ? "0 告警 · 通过" : `${warns.length} 项告警`;
    telWarnsEl.title = warns.length ? warns.map(w => `${w.code}: ${w.message}`).join("\n") : "像素与音频质量检查全部通过";
    telWarnsEl.className = `pill ${warns.length === 0 ? "ok" : "err"}`;
  }
}

// @section update_hue_preview | 根据当前色板与色相偏移刷新七阶派生预览条
function updateHuePreview() {
  if (hueValEl) {
    hueValEl.textContent = `${state.sdkHueShift > 0 ? `+${state.sdkHueShift}` : state.sdkHueShift}°`;
  }
  if (!hueStripEl || !state.sdk) return;
  const { createRegistry, registry, derivePaletteColors } = state.sdk;
  let palId = document.getElementById("sdk-pal")?.value || "azure";
  let baseDerive = null;
  let activeReg = registry;
  if (state.sdkVfxFile?.customPalettes?.length) {
    activeReg = createRegistry(state.sdkVfxFile.customPalettes);
  }
  if (state.sdkVfxFile?.graph?.nodes) {
    const pn = state.sdkVfxFile.graph.nodes.find(n => n && !n.bypass && n.type === "palette");
    if (pn?.data?.assetId) palId = pn.data.assetId;
    if (pn?.data?.derive && typeof pn.data.derive === "object") baseDerive = pn.data.derive;
  }
  const pal = activeReg.get("palette", palId) || activeReg.list("palette")[0];
  const baseColors = pal?.colors || pal?.palette || [];
  const effDerive = state.sdkHueShift !== 0
    ? { ...(baseDerive || {}), hueShift: state.sdkHueShift }
    : baseDerive;
  const shown = effDerive ? derivePaletteColors(baseColors, effDerive) : baseColors;
  hueStripEl.innerHTML = shown.map(c => `<span style="background:${esc(c)}"></span>`).join("");
}

// @section sync_vfx_file_banner | 同步当前载入工程文件横幅与原子控件显隐状态
function syncVfxFileBanner() {
  const banner = document.getElementById("sdk-vfx-banner");
  const nameEl = document.getElementById("sdk-vfx-name");
  const hasFile = Boolean(state.sdkVfxFile);
  banner?.classList.toggle("hidden", !hasFile);
  if (nameEl) nameEl.textContent = state.sdkVfxName || state.sdkVfxFile?.name || "";
  document.getElementById("sdk-atomic-sec")?.classList.toggle("hidden", hasFile);
  document.getElementById("sdk-pal-field")?.classList.toggle("hidden", hasFile);
  document.getElementById("sdk-elem-field")?.classList.toggle("hidden", hasFile);
  document.getElementById("sdk-traits-sec")?.classList.toggle("hidden", hasFile);
}

// @section open_vfx_json_object | 载入解析后的 vfx-file/1 工程对象并触发实时编译烘焙
function openVfxJsonObject(obj, filename = "") {
  if (!state.sdk) {
    setStatus("实时渲染 .vfx.json 需经 HTTP 服务打开（运行 vfx.mjs preview）", "err");
    return false;
  }
  state.sdkVfxFile = obj;
  state.sdkVfxName = filename || obj.name || "effect.vfx.json";
  syncVfxFileBanner();
  setMode("sdk");
  runSdkBake(true);
  return true;
}

// @section load_dropped_files | 解析用户拖入或选择的 PNG/WAV/JSON/VFX 文件
async function loadDroppedFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  let loadedMeta = null;
  let loadedVfx = null;
  let loadedVfxName = "";
  const errors = [];
  for (const f of files) {
    const low = f.name.toLowerCase();
    if (low.endsWith(".json")) {
      try {
        const parsed = JSON.parse(await f.text());
        if (parsed?.format === "vfx-file/1" || low.endsWith(".vfx.json")) {
          loadedVfx = parsed;
          loadedVfxName = f.name;
        } else {
          loadedMeta = parsed;
          state.metaName = f.name;
        }
      } catch {
        errors.push(`${f.name} (JSON 解析失败)`);
      }
    }
  }
  if (loadedVfx && files.every(f => f.name.toLowerCase().endsWith(".json"))) {
    openVfxJsonObject(loadedVfx, loadedVfxName);
    return;
  }
  for (const f of files) {
    const low = f.name.toLowerCase();
    if (low.endsWith(".png")) {
      const url = URL.createObjectURL(f);
      try {
        const img = await new Promise((res, rej) => {
          const im = new Image();
          im.onload = () => res(im);
          im.onerror = () => rej(new Error("PNG 解码失败"));
          im.src = url;
        });
        if (low.includes("_back")) { state.backImg = img; state.backName = f.name; }
        else { state.frontImg = img; state.frontName = f.name; }
      } catch {
        errors.push(`${f.name} (PNG 加载失败)`);
      } finally {
        URL.revokeObjectURL(url);
      }
    } else if (low.endsWith(".wav")) {
      try {
        const ac = ensureAudio();
        if (!ac) throw new Error("WebAudio 不可用");
        const ab = await f.arrayBuffer();
        const decoded = await ac.decodeAudioData(ab.slice(0));
        state.audioBuffer = decoded;
        state.peaks = buildPeaksFromBuffer(decoded);
        state.wavName = f.name;
      } catch {
        errors.push(`${f.name} (WAV 解码失败)`);
      }
    }
  }

  if (!state.frontImg && !state.backImg && !state.audioBuffer) {
    setStatus(errors.length ? `载入失败：${errors[0]}` : "未识别到有效的 PNG / WAV / JSON 文件", "err");
    renderFileList();
    return;
  }

  if (loadedMeta) {
    state.width = Math.max(1, Number(loadedMeta.frameWidth) || state.width);
    state.height = Math.max(1, Number(loadedMeta.frameHeight) || state.height);
    state.frameCount = Math.max(1, Math.min(240, Number(loadedMeta.frameCount) || state.frameCount));
    state.fps = Math.max(1, Math.min(60, Number(loadedMeta.fps) || state.fps));
    state.impactFrames = new Set((loadedMeta.telemetry || []).filter(t => t.impact >= 0.8).map(t => t.frame));
  } else {
    const refImg = state.frontImg || state.backImg;
    if (refImg) {
      state.height = refImg.height;
      const guessFrames = Math.max(1, Math.round(refImg.width / Math.max(1, refImg.height)));
      state.frameCount = guessFrames;
      state.width = Math.max(1, Math.round(refImg.width / guessFrames));
    }
  }
  document.getElementById("drop-frames").value = state.frameCount;
  document.getElementById("drop-fps").value = state.fps;
  state.frame = 0; state.accum = 0;
  setMode("drop");
  if (state.frontImg || state.backImg) {
    stageBox.classList.remove("hidden");
    dropEmpty.classList.add("hidden");
  }
  if (errors.length) {
    setStatus(`部分文件失败：${errors[0]}`, "err");
  } else {
    setStatus("已载入成品 · 音画同步预览", "ok");
  }
  renderFileList();
  applyCanvasSize();
  rebuildScrubber();
  paintFrame();
  updateScrubberActive();
  playSfx();
}

// =========================================================================
// MODE B: LIVE SDK ASSET TESTER (auto-enabled over HTTP via vfx.mjs preview)
// =========================================================================

// @section try_boot_sdk | 在 HTTP 环境下动态挂载 SDK 实时验收台
async function tryBootSdk() {
  if (location.protocol === "file:") {
    document.getElementById("tab-sdk").disabled = true;
    document.getElementById("tab-sdk").title = "运行 node sdk/cli/vfx.mjs preview 开启实时验收台";
    return;
  }
  try {
    const [
      { createRegistry },
      { compileVfxFile },
      { renderClip },
      { bakeClipAudio },
      { inspectVfxRender },
      { derivePaletteColors },
      exportMod,
      wasmPixelMod,
      wasmAudioMod
    ] = await Promise.all([
      import("../assets/registry.js"),
      import("../core/vfx-file.js"),
      import("../core/pipeline.js"),
      import("../audio/clip-audio.js"),
      import("../core/inspector.js"),
      import("../core/palette-derive.js"),
      import("../export/index.js"),
      import("../core/wasm-pixel.js").catch(() => ({})),
      import("../audio/wasm-audio.js").catch(() => ({}))
    ]);
    const registry = createRegistry([]);
    const wasmPixel = Boolean(wasmPixelMod?.isWasmPixelReady?.());
    const wasmAudio = Boolean(wasmAudioMod?.HAS_WASM_AUDIO);
    state.sdk = {
      createRegistry,
      registry,
      compileVfxFile,
      renderClip,
      bakeClipAudio,
      inspectVfxRender,
      derivePaletteColors,
      exportMod,
      wasmPixel,
      wasmAudio
    };

    const fillSel = (id, list, withNone = false) => {
      const el = document.getElementById(id);
      el.innerHTML = (withNone ? `<option value="">无（白模 / 中性）</option>` : "") +
        list.map(a => `<option value="${esc(a.id)}">${esc(a.name)} (${esc(a.id)})</option>`).join("");
    };
    fillSel("sdk-tex", registry.list("texture"));
    fillSel("sdk-body", registry.list("body"));
    fillSel("sdk-pal", registry.list("palette"));
    document.getElementById("sdk-pal").value = "azure";
    fillSel("sdk-elem", registry.list("element"), true);
    document.getElementById("sdk-elem").value = "fire";

    const trWrap = document.getElementById("sdk-traits");
    trWrap.innerHTML = "";
    for (const tr of registry.list("trait")) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `chip ${state.sdkTraits.has(tr.id) ? "active" : ""}`;
      b.textContent = tr.name;
      b.addEventListener("click", () => {
        if (state.sdkTraits.has(tr.id)) state.sdkTraits.delete(tr.id);
        else state.sdkTraits.add(tr.id);
        b.classList.toggle("active", state.sdkTraits.has(tr.id));
        runSdkBake(true);
      });
      trWrap.appendChild(b);
    }

    ["sdk-tex", "sdk-body", "sdk-pal", "sdk-elem"].forEach(id => {
      document.getElementById(id).addEventListener("change", () => runSdkBake(true));
    });
    document.querySelectorAll("#sdk-kind-seg .seg-btn").forEach(b => b.addEventListener("click", () => {
      state.sdkKind = b.dataset.kind;
      document.querySelectorAll("#sdk-kind-seg .seg-btn").forEach(x => x.classList.toggle("active", x === b));
      document.getElementById("sdk-tex-field").classList.toggle("hidden", state.sdkKind !== "curve");
      document.getElementById("sdk-body-field").classList.toggle("hidden", state.sdkKind !== "body");
      runSdkBake(true);
    }));
    document.getElementById("sdk-whitebox").addEventListener("click", e => {
      state.sdkWhitebox = !state.sdkWhitebox;
      e.target.classList.toggle("active", state.sdkWhitebox);
      runSdkBake(false);
    });
    document.getElementById("sdk-dry").addEventListener("click", e => {
      state.sdkDry = !state.sdkDry;
      e.target.classList.toggle("active", state.sdkDry);
      e.target.textContent = state.sdkDry ? "原始干声" : "合成音";
      syncSdkAudioBuffer(true);
    });
    document.getElementById("sdk-exp-png").addEventListener("click", exportSdkPng);
    document.getElementById("sdk-exp-wav").addEventListener("click", exportSdkWav);
    document.getElementById("sdk-exp-gif")?.addEventListener("click", exportSdkGif);
    document.getElementById("sdk-exp-apng")?.addEventListener("click", exportSdkApng);
    document.getElementById("sdk-exp-aseprite")?.addEventListener("click", exportSdkAseprite);
    document.getElementById("sdk-exp-godot")?.addEventListener("click", exportSdkGodot);

    hueShiftRange?.addEventListener("input", () => {
      state.sdkHueShift = parseInt(hueShiftRange.value, 10) || 0;
      state.sdkWhitebox = false;
      document.getElementById("sdk-whitebox")?.classList.remove("active");
      updateHuePreview();
      runSdkBake(false);
    });
    document.getElementById("sdk-open-vfx")?.addEventListener("click", () => vfxFilePicker?.click());
    vfxFilePicker?.addEventListener("change", async () => {
      const f = vfxFilePicker.files?.[0];
      vfxFilePicker.value = "";
      if (!f) return;
      try {
        const parsed = JSON.parse(await f.text());
        if (parsed?.format !== "vfx-file/1") throw new Error("不是有效的 vfx-file/1 工程文件");
        openVfxJsonObject(parsed, f.name);
      } catch (err) {
        setStatus(`打开 .vfx.json 失败：${err?.message || err}`, "err");
      }
    });
    document.getElementById("sdk-clear-vfx")?.addEventListener("click", () => {
      state.sdkVfxFile = null;
      state.sdkVfxName = "";
      syncVfxFileBanner();
      runSdkBake(false);
    });

    syncVfxFileBanner();
    setMode("sdk");
    runSdkBake(false);
  } catch (err) {
    console.warn("SDK preview unavailable:", err);
  }
}

// @section sync_sdk_audio_buffer | 切换干湿声轨并刷新波形与音效播放
function syncSdkAudioBuffer(autoPlay = false) {
  if (!state.sdkBaked) return;
  const L = state.sdkDry ? state.sdkBaked.dryL : state.sdkBaked.wetL;
  const R = state.sdkDry ? state.sdkBaked.dryR : state.sdkBaked.wetR;
  state.audioBuffer = stereoToAudioBuffer(L, R, 44100);
  state.peaks = state.sdkDry ? state.sdkBaked.dryPeaks : state.sdkBaked.wetPeaks;
  paintWave();
  if (autoPlay) playSfx();
}

// @section run_sdk_bake | 按当前资产组合或工程文件即时烘焙序列帧与 DSP 音效
function runSdkBake(autoPlay = false) {
  if (!state.sdk) return;
  const { createRegistry, registry: baseRegistry, compileVfxFile, renderClip, bakeClipAudio, inspectVfxRender, derivePaletteColors } = state.sdk;
  let activeRegistry = baseRegistry;
  let proj;

  if (state.sdkVfxFile) {
    const embedded = Array.isArray(state.sdkVfxFile.customPalettes)
      ? state.sdkVfxFile.customPalettes.filter(p => p && typeof p.id === "string" && p.id.trim()).map(p => {
          if (Array.isArray(p.colors) && p.colors.length === 7) return p;
          if (p.derive && typeof p.derive === "object") {
            const refId = p.basePaletteId || p.baseId || "mono";
            const bp = baseRegistry.get("palette", refId) || baseRegistry.get("palette", "mono");
            const bc = bp?.colors || bp?.palette || ["#0d0f14", "#2a2f3a", "#4a5262", "#737d90", "#a3acbd", "#d4d9e3", "#ffffff"];
            const { derive: _bakedDerive, ...rest } = p;
            return { ...rest, colors: derivePaletteColors(bc, p.derive) };
          }
          return p;
        })
      : [];
    if (embedded.length) activeRegistry = createRegistry(embedded);
    proj = compileVfxFile(state.sdkVfxFile, activeRegistry);
    for (const layer of proj.layers) {
      if (state.sdkWhitebox) {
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
      } else if (state.sdkHueShift !== 0) {
        layer.paletteTransform = { ...(layer.paletteTransform || {}), hueShift: state.sdkHueShift };
      }
    }
  } else {
    const palId = state.sdkWhitebox ? "mono" : document.getElementById("sdk-pal").value;
    const elemId = state.sdkWhitebox ? null : (document.getElementById("sdk-elem").value || null);
    const pt = (!state.sdkWhitebox && state.sdkHueShift !== 0) ? { hueShift: state.sdkHueShift } : null;
    const traits = [...state.sdkTraits].map((tid, idx) => ({
      instanceId: `t_${idx}`, traitId: tid, elementId: elemId, params: {}
    }));

    if (state.sdkKind === "curve") {
      const texId = document.getElementById("sdk-tex").value;
      proj = {
        id: "sdk_preview", name: texId,
        stage: { width: 128, height: 128 },
        clip: { frameCount: 20, fps: 24 },
        layers: [{
          id: "l1", kind: "curve", name: texId, hidden: false, seed: 101,
          textureId: texId, paletteId: palId, elementId: elemId,
          ...(pt ? { paletteTransform: pt } : {}),
          frameStart: 4, frameEnd: 15, peakFrame: 9,
          geometry: {
            mode: "center",
            center: [[22, 42], [46, 10], [100, 20], [108, 92]],
            inner: [[32, 48], [50, 26], [88, 34], [94, 86]],
            width: { start: 0.14, peak: 17, peakAt: 0.56, end: 0.08 },
            bias: 0.2, flip: true
          },
          zSplit: { enabled: false, at: 0.5, backFirst: true },
          traits
        }]
      };
    } else {
      const bodyId = document.getElementById("sdk-body").value;
      const def = activeRegistry.get("body", bodyId);
      const fc = Math.max(12, Math.round((def?.durationSec || 1.2) * 24));
      proj = {
        id: "sdk_preview", name: bodyId,
        stage: { width: 128, height: 128 },
        clip: { frameCount: fc, fps: 24 },
        layers: [{
          id: "l1", kind: "body", name: bodyId, hidden: false, seed: 307,
          bodyId, paletteId: palId, elementId: elemId,
          ...(pt ? { paletteTransform: pt } : {}),
          frameStart: 0, offsetX: 0, offsetY: 0, scale: 1, traits
        }]
      };
    }
  }

  try {
    const t0 = performance.now();
    state.sdkRender = renderClip(proj, activeRegistry);
    const t1 = performance.now();
    state.sdkBaked = bakeClipAudio(state.sdkRender, proj, activeRegistry);
    const t2 = performance.now();
    const pxMs = t1 - t0;
    const auMs = t2 - t1;
    const engineLabel = state.sdk.wasmPixel && state.sdk.wasmAudio
      ? "WASM SIMD128"
      : (state.sdk.wasmPixel || state.sdk.wasmAudio ? "WASM 混合" : "纯 JS 回退");

    state.width = state.sdkRender.width;
    state.height = state.sdkRender.height;
    state.frameCount = state.sdkRender.frameCount;
    state.fps = state.sdkRender.fps;
    state.frame = 0; state.accum = 0; state.dir = 1;
    state.impactFrames = new Set(state.sdkRender.telemetry.filter(t => t.impact >= 0.8).map(t => t.frame));

    stageBox.classList.remove("hidden");
    dropEmpty.classList.add("hidden");
    const labelPrefix = state.sdkVfxFile ? `工程 ${state.sdkVfxFile.name || state.sdkVfxName}` : "SDK 实时验收";
    setStatus(`${labelPrefix} · ${engineLabel} · 像素 ${pxMs.toFixed(1)} ms + 音效 ${auMs.toFixed(1)} ms`, "ok");
    applyCanvasSize();
    rebuildScrubber();
    paintFrame();
    updateScrubberActive();
    updateHuePreview();
    updateTelemetryHud(inspectVfxRender(state.sdkRender, { audio: state.sdkBaked }));
    syncSdkAudioBuffer(autoPlay);
  } catch (err) {
    console.error("[viewer] SDK bake failed:", err);
    setStatus(`SDK 烘焙失败：${err?.message || err}`, "err");
  }
}

// @section export_sdk_png | 将当前实时烘焙帧合成并导出横向 PNG 精灵图
function exportSdkPng() {
  if (!state.sdkRender) return;
  const { width: W, height: H, frameCount: N, frames } = state.sdkRender;
  const c = document.createElement("canvas"); c.width = W * N; c.height = H;
  const g = c.getContext("2d");
  for (let f = 0; f < N; f++) {
    const o = new Uint8ClampedArray(W * H * 4);
    alphaBlend(o, frames[f].back); alphaBlend(o, frames[f].front);
    g.putImageData(new ImageData(o, W, H), f * W, 0);
  }
  c.toBlob(b => {
    if (!b) { setStatus("导出 PNG 失败", "err"); return; }
    downloadBlob(b, "vfx_preview_sheet.png");
  }, "image/png");
}

// @section export_sdk_wav | 将当前实时烘焙音轨编码并导出 16-bit WAV 文件
function exportSdkWav() {
  if (!state.sdkBaked) return;
  const L = state.sdkDry ? state.sdkBaked.dryL : state.sdkBaked.wetL;
  const R = state.sdkDry ? state.sdkBaked.dryR : state.sdkBaked.wetR;
  if (!L?.length || !R?.length) return;
  const n = L.length, bytes = n * 4, buf = new ArrayBuffer(44 + bytes), dv = new DataView(buf);
  const ws = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  ws(0, "RIFF"); dv.setUint32(4, 36 + bytes, true); ws(8, "WAVE"); ws(12, "fmt ");
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 2, true);
  dv.setUint32(24, 44100, true); dv.setUint32(28, 44100 * 4, true); dv.setUint16(32, 4, true); dv.setUint16(34, 16, true);
  ws(36, "data"); dv.setUint32(40, bytes, true);
  for (let i = 0, o = 44; i < n; i++, o += 4) {
    const sl = Math.max(-1, Math.min(1, L[i])), sr = Math.max(-1, Math.min(1, R[i]));
    dv.setInt16(o, sl < 0 ? sl * 32768 : sl * 32767, true);
    dv.setInt16(o + 2, sr < 0 ? sr * 32768 : sr * 32767, true);
  }
  downloadBlob(new Blob([buf], { type: "audio/wav" }), `${getSdkExportBase()}_sfx.wav`);
}

// @section get_sdk_export_base | 生成当前 SDK 实时预览的安全导出文件名前缀
function getSdkExportBase() {
  const raw = state.sdkVfxFile?.id || state.sdkVfxFile?.name || state.sdkRender?.name || "vfx_preview";
  const clean = String(raw).replace(/[^a-z0-9_-]+/gi, "_");
  let start = 0;
  let end = clean.length;
  while (start < end && clean.charCodeAt(start) === 95) start += 1;
  while (end > start && clean.charCodeAt(end - 1) === 95) end -= 1;
  return clean.slice(start, end) || "vfx_preview";
}

// @section export_sdk_gif | 纯浏览器直出当前 SDK 组合的 GIF89a 像素动图
function exportSdkGif() {
  if (!state.sdkRender?.frames?.length || !state.sdk?.exportMod) return;
  try {
    const { composeRenderFramesRgba, encodeGifRgbaFrames } = state.sdk.exportMod;
    const { width: W, height: H, fps } = state.sdkRender;
    const isLoop = state.sdkVfxFile ? state.sdkVfxFile.playback?.mode === "loop" : true;
    const rgbaFrames = composeRenderFramesRgba(state.sdkRender);
    const bytes = encodeGifRgbaFrames(rgbaFrames, W, H, { fps, scale: 2, loop: isLoop ? 0 : false, transparentBg: true });
    const base = getSdkExportBase();
    downloadBlob(new Blob([bytes], { type: "image/gif" }), `${base}_anim.gif`);
    setStatus(`已导出 ${base}_anim.gif`, "ok");
  } catch (err) {
    setStatus(`导出 GIF 失败：${err?.message || err}`, "err");
  }
}

// @section export_sdk_apng | 纯浏览器直出当前 SDK 组合的全透明 APNG 动图
function exportSdkApng() {
  if (!state.sdkRender?.frames?.length || !state.sdk?.exportMod) return;
  try {
    const { composeRenderFramesRgba, encodeApngRgbaFrames } = state.sdk.exportMod;
    const { width: W, height: H, fps } = state.sdkRender;
    const isLoop = state.sdkVfxFile ? state.sdkVfxFile.playback?.mode === "loop" : true;
    const rgbaFrames = composeRenderFramesRgba(state.sdkRender);
    const bytes = encodeApngRgbaFrames(rgbaFrames, W, H, { fps, scale: 2, loop: isLoop ? 0 : 1 });
    const base = getSdkExportBase();
    downloadBlob(new Blob([bytes], { type: "image/png" }), `${base}_anim.png`);
    setStatus(`已导出 ${base}_anim.png`, "ok");
  } catch (err) {
    setStatus(`导出 APNG 失败：${err?.message || err}`, "err");
  }
}

// @section export_sdk_aseprite | 纯浏览器直出 Aseprite JSON 与配套紧致图集 PNG
function exportSdkAseprite() {
  if (!state.sdkRender?.frames?.length || !state.sdk?.exportMod) return;
  try {
    const { composeRenderFramesRgba, packSpriteSheet, formatAsepriteJson, encodePngRgba } = state.sdk.exportMod;
    const { width: W, height: H, fps } = state.sdkRender;
    const rgbaFrames = composeRenderFramesRgba(state.sdkRender);
    const packed = packSpriteSheet(rgbaFrames, W, H, { trim: true, padding: 1 });
    const base = getSdkExportBase();
    const atlasName = `${base}_atlas.png`;
    const anchor = state.sdkVfxFile?.anchor || null;
    const jsonText = JSON.stringify(formatAsepriteJson(packed, { imageName: atlasName, fps, name: base, anchor }), null, 2);
    const pngBytes = encodePngRgba(packed.rgba, packed.sheetWidth, packed.sheetHeight);
    downloadBlob(new Blob([jsonText], { type: "application/json" }), `${base}_aseprite.json`);
    setTimeout(() => downloadBlob(new Blob([pngBytes], { type: "image/png" }), atlasName), 120);
    setStatus(`已导出 ${base}_aseprite.json + ${atlasName}`, "ok");
  } catch (err) {
    setStatus(`导出 Aseprite 失败：${err?.message || err}`, "err");
  }
}

// @section export_sdk_godot | 纯浏览器直出 Godot 4 SpriteFrames 与配套图集 PNG
function exportSdkGodot() {
  if (!state.sdkRender?.frames?.length || !state.sdk?.exportMod) return;
  try {
    const { composeRenderFramesRgba, packSpriteSheet, formatGodotTres, encodePngRgba } = state.sdk.exportMod;
    const { width: W, height: H, fps } = state.sdkRender;
    const isLoop = state.sdkVfxFile ? state.sdkVfxFile.playback?.mode === "loop" : false;
    const rgbaFrames = composeRenderFramesRgba(state.sdkRender);
    const packed = packSpriteSheet(rgbaFrames, W, H, { trim: true, padding: 1 });
    const base = getSdkExportBase();
    const atlasName = `${base}_atlas.png`;
    const anchor = state.sdkVfxFile?.anchor || null;
    const tres = formatGodotTres(packed, { imageName: atlasName, fps, name: base, loop: isLoop, anchor });
    const pngBytes = encodePngRgba(packed.rgba, packed.sheetWidth, packed.sheetHeight);
    downloadBlob(new Blob([tres], { type: "text/plain;charset=utf-8" }), `${base}_godot.tres`);
    setTimeout(() => downloadBlob(new Blob([pngBytes], { type: "image/png" }), atlasName), 120);
    setStatus(`已导出 ${base}_godot.tres + ${atlasName}`, "ok");
  } catch (err) {
    setStatus(`导出 Godot 失败：${err?.message || err}`, "err");
  }
}

// UI Bindings

// @section set_mode | 切换 SDK 实时验收模式与拖放成品预览模式
function setMode(m) {
  state.mode = m;
  document.getElementById("tab-sdk").classList.toggle("active", m === "sdk");
  document.getElementById("tab-drop").classList.toggle("active", m === "drop");
  document.getElementById("panel-sdk").classList.toggle("hidden", m !== "sdk");
  document.getElementById("panel-drop").classList.toggle("hidden", m !== "drop");
  const hasMedia = m === "sdk" ? Boolean(state.sdkRender) : Boolean(state.frontImg || state.backImg);
  stageBox.classList.toggle("hidden", !hasMedia);
  dropEmpty.classList.toggle("hidden", hasMedia);
  telBar?.classList.toggle("hidden", !(m === "sdk" && state.sdkInspection));
  if (hasMedia) { paintFrame(); updateScrubberActive(); }
}

document.getElementById("tab-sdk").addEventListener("click", () => { if (state.sdk) { setMode("sdk"); runSdkBake(false); } });
document.getElementById("tab-drop").addEventListener("click", () => setMode("drop"));
document.getElementById("btn-pick-files").addEventListener("click", () => filePicker.click());
document.getElementById("btn-pick-more").addEventListener("click", () => filePicker.click());
filePicker.addEventListener("change", () => { if (filePicker.files?.length) loadDroppedFiles(filePicker.files); filePicker.value = ""; });

dropZone.addEventListener("dragover", e => { e.preventDefault(); dropEmpty.classList.add("dragover"); });
dropZone.addEventListener("dragleave", () => dropEmpty.classList.remove("dragover"));
dropZone.addEventListener("drop", e => { e.preventDefault(); dropEmpty.classList.remove("dragover"); loadDroppedFiles(e.dataTransfer.files); });

document.querySelectorAll("#scale-seg .seg-btn").forEach(b => b.addEventListener("click", () => {
  state.scale = Number(b.dataset.scale);
  document.querySelectorAll("#scale-seg .seg-btn").forEach(x => x.classList.toggle("active", x === b));
  applyCanvasSize();
}));
document.querySelectorAll("#bg-seg .seg-btn").forEach(b => b.addEventListener("click", () => {
  state.bg = b.dataset.bg;
  document.querySelectorAll("#bg-seg .seg-btn").forEach(x => x.classList.toggle("active", x === b));
  stageBox.className = `stage-box bg-${state.bg} ${stageBox.classList.contains("hidden") ? "hidden" : ""}`;
}));
document.getElementById("btn-audio-toggle").addEventListener("click", e => {
  state.audioOn = !state.audioOn;
  e.target.classList.toggle("active", state.audioOn);
  e.target.textContent = state.audioOn ? "音效开" : "静音";
  if (!state.audioOn) stopSfx(); else playSfx();
  paintWave();
});
document.getElementById("btn-play").addEventListener("click", e => {
  state.playing = !state.playing;
  e.target.textContent = state.playing ? "暂停" : "播放";
  if (!state.playing) stopSfx();
});
document.getElementById("btn-prev").addEventListener("click", () => {
  state.playing = false; stopSfx(); document.getElementById("btn-play").textContent = "播放";
  state.frame = (state.frame - 1 + state.frameCount) % state.frameCount;
  paintFrame(); updateScrubberActive();
});
document.getElementById("btn-next").addEventListener("click", () => {
  state.playing = false; stopSfx(); document.getElementById("btn-play").textContent = "播放";
  state.frame = (state.frame + 1) % state.frameCount;
  paintFrame(); updateScrubberActive();
});
speedSel?.addEventListener("change", () => {
  const rate = parseFloat(speedSel.value);
  state.speed = Number.isFinite(rate) ? Math.max(0.25, Math.min(2, rate)) : 1;
  if (curSrc) {
    try { curSrc.playbackRate.value = state.speed; } catch {}
  }
});
pingPongBtn?.addEventListener("click", () => {
  state.pingPong = !state.pingPong;
  state.dir = 1;
  pingPongBtn.classList.toggle("active", state.pingPong);
  pingPongBtn.setAttribute("aria-pressed", String(state.pingPong));
});
document.getElementById("btn-replay-sfx").addEventListener("click", () => { state.frame = 0; state.accum = 0; paintFrame(); updateScrubberActive(); playSfx(); });
waveCanvas.addEventListener("click", () => { state.frame = 0; state.accum = 0; paintFrame(); updateScrubberActive(); playSfx(); });
document.getElementById("drop-frames").addEventListener("change", e => {
  state.frameCount = Math.max(1, parseInt(e.target.value, 10) || 1);
  const ref = state.frontImg || state.backImg;
  if (ref) state.width = Math.max(1, Math.round(ref.width / state.frameCount));
  state.frame = 0; applyCanvasSize(); rebuildScrubber(); paintFrame(); updateScrubberActive();
});
document.getElementById("drop-fps").addEventListener("change", e => {
  state.fps = Math.max(1, Math.min(60, parseInt(e.target.value, 10) || 24));
  applyCanvasSize();
});
document.getElementById("btn-show-front").addEventListener("click", e => { state.showFront = !state.showFront; e.target.classList.toggle("active", state.showFront); paintFrame(); });
document.getElementById("btn-show-back").addEventListener("click", e => { state.showBack = !state.showBack; e.target.classList.toggle("active", state.showBack); paintFrame(); });
window.addEventListener("keydown", e => {
  const t = e.target;
  if (t?.tagName === "INPUT" || t?.tagName === "SELECT" || t?.tagName === "TEXTAREA" || t?.isContentEditable) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.code === "Space") { e.preventDefault(); document.getElementById("btn-play").click(); }
  else if (e.code === "ArrowLeft") { e.preventDefault(); document.getElementById("btn-prev").click(); }
  else if (e.code === "ArrowRight") { e.preventDefault(); document.getElementById("btn-next").click(); }
});

// Main playback loop (dirty-frame only, zero idle allocations)
let lastMs = performance.now();

// @section tick | 驱动按帧率倍速与往返模式步进的脏帧渲染及循环音效触发
function tick(now) {
  const dt = Math.min(0.1, (now - lastMs) / 1000);
  lastMs = now;
  if (!document.hidden && state.playing && !stageBox.classList.contains("hidden")) {
    const step = 1 / Math.max(1, state.fps * state.speed);
    state.accum += dt;
    if (state.accum >= step) {
      state.accum %= step;
      let wrappedStart = false;
      if (state.pingPong && state.frameCount > 1) {
        let dir = state.dir === -1 ? -1 : 1;
        let nextF = state.frame + dir;
        if (nextF >= state.frameCount - 1) {
          nextF = state.frameCount - 1;
          dir = -1;
        } else if (nextF <= 0) {
          nextF = 0;
          dir = 1;
          wrappedStart = true;
        }
        state.dir = dir;
        state.frame = nextF;
      } else {
        const prev = state.frame;
        state.frame = (state.frame + 1) % state.frameCount;
        wrappedStart = state.frame < prev;
      }
      paintFrame();
      updateScrubberActive();
      if (wrappedStart) playSfx();
    }
  }
  requestAnimationFrame(tick);
}

requestAnimationFrame(tick);
tryBootSdk();
window.__vfxViewer = { state, loadDroppedFiles, runSdkBake };
