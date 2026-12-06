/**
 * Isolated Node sandbox (permissioned child process, Worker fallback) for validating AI-generated Pixel VFX ESM plugins.
 * Imports the candidate module from a base64 data URI, runs 5 real render frames on IndexSurface,
 * and verifies zero runtime errors, valid pixel output, and valid contract fields.
 */
import { parentPort, workerData } from "node:worker_threads";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ALLOWED_IMPORTS = new Set(["math.js", "bezier.js", "timeline.js", "ribbon.js", "index-surface.js"]);
const VALID_KINDS = new Set(["body", "texture", "trait", "element"]);
const ASSET_ID_RX = /^[a-z0-9_-]{1,64}$/i;
const HEX_COLOR_RX = /^#[0-9a-f]{6}$/i;

// @section rewrite_imports_for_sandbox | 将白名单核心模块路径改写为沙箱内绝对文件地址
function rewriteImportsForSandbox(src, sdkCoreDir) {
  const baseUrl = pathToFileURL(sdkCoreDir + path.sep).href;
  return src.replace(
    /(from\s+["'])(?:\/sdk\/core\/|\.\.\/\.\.\/sdk\/core\/|\.\.\/\.\.\/core\/)([a-zA-Z0-9_-]+\.js)(["'])/g,
    (full, pre, file, post) => (ALLOWED_IMPORTS.has(file) ? `${pre}${baseUrl}${file}${post}` : full)
  );
}

// @section rec709_lum | 计算十六进制色值的 Rec.709 感知亮度
function rec709Lum(hex) {
  const h = hex.replace("#", "");
  return 0.2126 * parseInt(h.slice(0, 2), 16) + 0.7152 * parseInt(h.slice(2, 4), 16) + 0.0722 * parseInt(h.slice(4, 6), 16);
}

// @section validate_monotonic_palette | 校验七阶十六进制色板及 Rec.709 亮度单调递增
function validateMonotonicPalette(colors, label) {
  if (!Array.isArray(colors) || colors.length !== 7 || !colors.every(c => typeof c === "string" && HEX_COLOR_RX.test(c))) {
    throw new Error(`${label} must be an array of 7 #rrggbb hex color strings`);
  }
  const lums = colors.map(rec709Lum);
  for (let i = 1; i < lums.length; i++) {
    if (lums[i] < lums[i - 1] - 2) {
      throw new Error(`${label} is not Rec.709 luminance-monotonic at index ${i} (${lums[i].toFixed(1)} < ${lums[i - 1].toFixed(1)})`);
    }
  }
}

// @section run_sandbox | 在隔离环境中加载候选模块并执行五帧渲染与声纹契约验收
export async function runSandbox({
  code,
  kind,
  sdkCoreDir,
  customAudio = false,
  validAudioMaterials = null,
  validElementKits = null
}) {
  if (!VALID_KINDS.has(kind)) {
    throw new Error(`Unsupported sandbox kind: ${kind}`);
  }
  const { IndexSurface } = await import(pathToFileURL(path.join(sdkCoreDir, "index-surface.js")).href);
  const { mulberry32 } = await import(pathToFileURL(path.join(sdkCoreDir, "math.js")).href);
  let audioMaterialSet = Array.isArray(validAudioMaterials) ? new Set(validAudioMaterials) : null;
  let elementKitSet = Array.isArray(validElementKits) ? new Set(validElementKits) : null;
  let elementKitLookup = null;
  if (!audioMaterialSet || !elementKitSet) {
    const sdkAudioDir = path.resolve(sdkCoreDir, "..", "audio");
    if (!audioMaterialSet) {
      const { MATERIALS } = await import(pathToFileURL(path.join(sdkAudioDir, "clip-audio.js")).href);
      audioMaterialSet = new Set(Object.keys(MATERIALS));
    }
    if (!elementKitSet) {
      const { getElementKit } = await import(pathToFileURL(path.join(sdkAudioDir, "element_kits.js")).href);
      elementKitLookup = getElementKit;
    }
  }

  const rewritten = rewriteImportsForSandbox(String(code || ""), sdkCoreDir);
  const dataUrl = `data:text/javascript;base64,${Buffer.from(rewritten, "utf8").toString("base64")}`;
  for (const key of [
    "process", "global", "require", "module", "exports", "Buffer",
    "fetch", "WebSocket", "XMLHttpRequest", "EventSource",
    "BroadcastChannel", "MessageChannel", "MessagePort"
  ]) {
    try { delete globalThis[key]; } catch {}
  }
  const mod = await import(dataUrl);
  const asset = mod.default;

  if (!asset || typeof asset !== "object") {
    throw new Error("Module must `export default { ... }` an asset object");
  }
  if (!asset.id || typeof asset.id !== "string" || !ASSET_ID_RX.test(asset.id)) {
    throw new Error("Invalid or missing string `id` (must match /^[a-z0-9_-]{1,64}$/i)");
  }
  if (!asset.name || typeof asset.name !== "string" || !asset.name.trim()) {
    throw new Error("Missing non-empty string `name`");
  }

  const surf = new IndexSurface(128, 128);
  const countNonZero = () => {
    let n = 0;
    for (let i = 0; i < surf.level.length; i++) if (surf.level[i] > 0) n++;
    return n;
  };

  let maxPixels = 0;

  if (kind === "body") {
    if (typeof asset.draw !== "function") throw new Error("body asset must implement `draw(surf, t)`");
    if (asset.audio !== undefined) {
      if (!asset.audio || typeof asset.audio !== "object" || Array.isArray(asset.audio)) {
        throw new Error("body `audio` must be an object");
      }
      if (
        asset.audio.material !== undefined
        && (typeof asset.audio.material !== "string" || !audioMaterialSet.has(asset.audio.material))
      ) {
        throw new Error(`Invalid body audio.material "${asset.audio.material}"; expected one of: ${[...audioMaterialSet].join(", ")}`);
      }
    }
    const rawDur = Number(asset.durationSec);
    const dur = Number.isFinite(rawDur) && rawDur > 0 ? Math.max(0.2, Math.min(30, rawDur)) : 0.8;
    const snapshots = [];
    let maxHighlight = 0;
    let activeFrames = 0;
    let peakInsideRatio = 1;
    let peakCx = 64, peakCy = 64;
    const W = surf.w, H = surf.h;
    for (const frac of [0.12, 0.28, 0.45, 0.62, 0.82]) {
      surf.clear();
      const tele = asset.draw(surf, dur * frac);
      let px = 0, hi = 0, inside = 0, sumX = 0, sumY = 0;
      for (let y = 0; y < H; y++) {
        const row = y * W;
        const inY = y >= 3 && y < H - 3;
        for (let x = 0; x < W; x++) {
          const lv = surf.level[row + x];
          if (lv > 0) {
            px++;
            sumX += x;
            sumY += y;
            if (lv >= 5) hi++;
            if (inY && x >= 3 && x < W - 3) inside++;
          }
        }
      }
      if (px >= 40) activeFrames++;
      if (px > maxPixels) {
        maxPixels = px;
        peakInsideRatio = px > 0 ? inside / px : 1;
        peakCx = px > 0 ? sumX / px : 64;
        peakCy = px > 0 ? sumY / px : 64;
      }
      if (hi > maxHighlight) maxHighlight = hi;
      snapshots.push(surf.level.slice());
      if (tele && (Number.isNaN(tele.headX) || Number.isNaN(tele.headY))) {
        throw new Error("draw() returned NaN in telemetry");
      }
    }
    if (maxPixels < 220) {
      throw new Error(`body draw() silhouette is too tiny/sparse (peak=${maxPixels}px, need >= 220px); build bold volumetric shapes with surf.poly()/surf.quadRibbon()/surf.ring()`);
    }
    if (maxHighlight < 24) {
      throw new Error(`body draw() lacks bright highlight contrast (peak lv>=5 is ${maxHighlight}px); add lv=5..6 hot cores/edges and surf.glint()`);
    }
    if (activeFrames < 2) {
      throw new Error(`body draw() is visible in only ${activeFrames}/5 sampled frames; ensure animation spans anticipation, peak strike, and dissolve`);
    }
    if (peakInsideRatio < 0.35 || peakCx < 12 || peakCx > W - 12 || peakCy < 12 || peakCy > H - 12) {
      throw new Error("body draw() is mostly clipped at the edge of the 128x128 stage; center main shapes near (64, 64)");
    }
    let frameDiff = 0;
    for (let i = 0; i < snapshots[0].length; i++) {
      if (
        snapshots[0][i] !== snapshots[2][i]
        || snapshots[1][i] !== snapshots[3][i]
        || snapshots[2][i] !== snapshots[4][i]
      ) frameDiff++;
    }
    if (frameDiff < 40) throw new Error(`body draw() barely animates across frames (diff=${frameDiff}px); must animate clearly over time \`t\``);
  } else if (kind === "texture") {
    if (typeof asset.sample !== "function") throw new Error("texture asset must implement `sample(ctx)`");
    if (typeof asset.timeline !== "function") throw new Error("texture asset must implement `timeline(life, revealFrac)`");
    if (asset.audio !== undefined) {
      if (!asset.audio || typeof asset.audio !== "object" || Array.isArray(asset.audio)) {
        throw new Error("texture `audio` must be an object");
      }
      if (
        asset.audio.material !== undefined
        && (typeof asset.audio.material !== "string" || !audioMaterialSet.has(asset.audio.material))
      ) {
        throw new Error(`Invalid texture audio.material "${asset.audio.material}"; expected one of: ${[...audioMaterialSet].join(", ")}`);
      }
    }
    const tl = asset.timeline(0.45, 0.5);
    if (!tl || typeof tl !== "object") throw new Error("timeline() must return an object");
    let hits = 0;
    for (let si = 0; si <= 20; si++) {
      for (let vi = 0; vi <= 10; vi++) {
        const lv = asset.sample({
          s: si / 20, v: vi / 10, rel: si / 20, cross: vi / 10,
          life: 0.45, erode: 0.1, reveal: 1, seed: 101
        });
        if (lv > 0) hits++;
      }
    }
    maxPixels = hits;
    if (hits < 12) throw new Error(`texture sample() produced too few lit samples (${hits})`);
  } else if (kind === "trait") {
    if (typeof asset.apply !== "function") throw new Error("trait asset must implement `apply(surf, ctx, params)`");
    if (!["trail", "surface", "deform", "overlay"].includes(asset.stage)) {
      throw new Error(`trait stage must be trail|surface|deform|overlay, got "${asset.stage}"`);
    }
    const params = {};
    for (const [k, spec] of Object.entries(asset.params || {})) params[k] = spec?.value ?? 1;
    const state = {};
    let maxDiff = 0;
    for (let f = 0; f < 3; f++) {
      surf.clear();
      surf.disk(64, 64, 14, 5, 1, 0);
      surf.computeFields(10);
      const before = surf.level.slice();
      asset.apply(surf, {
        frame: f + 5, life: (f + 1) / 4, impact: f === 1 ? 1 : 0, seed: 101,
        tele: { headX: 74, headY: 64 }, stage: { width: 128, height: 128 },
        element: null, state, rng: mulberry32(101 + f * 79)
      }, params);
      let diff = 0;
      for (let i = 0; i < before.length; i++) if (surf.level[i] !== before[i]) diff++;
      if (diff > maxDiff) maxDiff = diff;
      maxPixels = Math.max(maxPixels, countNonZero());
    }
    if (maxPixels < 16) throw new Error("trait apply() cleared the entire surface");
    if (maxDiff < 12) throw new Error(`trait apply() had almost no visual effect (changed only ${maxDiff} pixels)`);
  } else if (kind === "element") {
    if (typeof asset.decorate !== "function") throw new Error("element asset must implement `decorate(surf, pts, ctx)`");
    const kitId = asset.audioKit !== undefined ? asset.audioKit : asset.id;
    const hasKit = typeof kitId === "string" && (elementKitSet ? elementKitSet.has(kitId) : Boolean(elementKitLookup?.(kitId)));
    if (!hasKit) {
      throw new Error(`Invalid element audioKit "${kitId}"; must match a registered acoustic kit in sdk/audio/element_kits.js`);
    }
    validateMonotonicPalette(asset.palette, "element.palette");
    let added = 0;
    for (let f = 0; f < 2; f++) {
      surf.clear();
      surf.disk(64, 64, 14, 5, 1, 0);
      surf.computeFields(10);
      const before = countNonZero();
      asset.decorate(surf, surf.edgePoints, {
        frame: f + 5, life: 0.5, impact: 0.5, seed: 101,
        tele: { headX: 74, headY: 64 }, stage: { width: 128, height: 128 },
        rng: mulberry32(31 + f * 97)
      });
      const after = countNonZero();
      added = Math.max(added, after - before);
      maxPixels = Math.max(maxPixels, after);
    }
    if (added < 4) throw new Error(`element decorate() added too few pixels (${added})`);
  } else {
    throw new Error(`Unsupported sandbox kind: ${kind}`);
  }

  let audioPeak = 0;
  if (customAudio && typeof asset.audioFx !== "function") {
    throw new Error("customAudio is enabled: asset must implement `audioFx(L, R, ctx)`");
  }
  if (typeof asset.audioFx === "function") {
    const sr = 44100;
    const durSec = 0.6;
    const n = Math.floor(sr * durSec);
    const L = new Float32Array(n), R = new Float32Array(n);
    const env = new Float32Array(60);
    for (let i = 0; i < env.length; i++) env[i] = Math.sin((i / env.length) * Math.PI);
    asset.audioFx(L, R, {
      sr,
      durationSec: durSec,
      impacts: [{ t: 0.25, strength: 0.9, pan: 0 }],
      peakSec: 0.25,
      env,
      seed: 9173,
      rng: mulberry32(9173),
      params: {}
    });
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(L[i]) || !Number.isFinite(R[i])) {
        throw new Error(`audioFx() produced NaN/Infinity at sample ${i}`);
      }
      const a = Math.max(Math.abs(L[i]), Math.abs(R[i]));
      if (a > audioPeak) audioPeak = a;
    }
    if (audioPeak < 0.008) {
      throw new Error(`audioFx() produced silence (peak=${audioPeak.toFixed(5)})`);
    }
  }

  return {
    ok: true,
    meta: {
      id: asset.id,
      type: kind,
      name: asset.name,
      description: asset.description || "",
      archetype: asset.archetype || undefined,
      durationSec: asset.durationSec || undefined,
      stage: asset.stage || undefined,
      audioKit: asset.audioKit || undefined,
      audio: asset.audio || undefined,
      params: asset.params || undefined,
      hasCustomAudio: typeof asset.audioFx === "function",
      audioPeak: Number(audioPeak.toFixed(3)),
      maxPixels
    }
  };
}

if (parentPort) {
  runSandbox(workerData).then(result => parentPort.postMessage(result)).catch(err => {
    const msg = err?.name && err?.message ? `${err.name}: ${err.message}` : String(err?.message || err);
    parentPort.postMessage({ ok: false, error: msg });
  });
}
