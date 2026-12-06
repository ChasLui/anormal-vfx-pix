/**
 * Deterministic Visual & Audio Quality Telemetry Inspector (browser-safe, zero node:*).
 * Computes coverage, tight bbox, edge clipping, white-box level 0..6 histogram,
 * rim-to-core contrast, loop seam continuity, audio headroom/sync metrics, and
 * deterministic scoring + diagnostic warning codes.
 */
import { IndexSurface } from "./index-surface.js";
import { prepareLayer, renderPreparedLayerFrame } from "./pipeline.js";
import { clamp } from "./math.js";

const INV_255 = 1 / 255;

// @section round4 | 将数值四舍五入保留四位小数
function round4(v) {
  return Number.isFinite(v) ? +v.toFixed(4) : 0;
}

// @section round2 | 将数值四舍五入保留两位小数
function round2(v) {
  return Number.isFinite(v) ? +v.toFixed(2) : 0;
}

// @section luma_bucket_rgba | 按 Rec.709 亮度将可见 RGBA 像素分桶至 1..6 级
function lumaBucketFromRgb(r, g, b) {
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) * INV_255;
  if (lum < 0.22) return 1;
  if (lum < 0.38) return 2;
  if (lum < 0.54) return 3;
  if (lum < 0.72) return 4;
  if (lum < 0.90) return 5;
  return 6;
}

// @section sample_exact_level_histogram | 复用管线无合成路径精确采样白模 0..6 级直方图（含透明度与混合模式可见性修正）
function sampleExactLevelHistogram(project, registry, W, H, N) {
  const hist = [0, 0, 0, 0, 0, 0, 0];
  const layers = (project.layers || []).filter(l => l && !l.hidden);
  if (!layers.length) {
    hist[0] = W * H * N;
    return hist;
  }
  const surf = new IndexSurface(W, H);
  const tmpSurf = new IndexSurface(W, H);
  const frameMax = new Uint8Array(W * H);
  const preps = layers.map(l => prepareLayer(l, registry));
  const states = layers.map(() => ({}));

  for (let f = 0; f < N; f++) {
    frameMax.fill(0);
    for (let li = 0; li < preps.length; li++) {
      const prep = preps[li];
      const blend = prep.blend;
      const opacity = prep.opacity;
      if (blend !== "mask" && opacity <= 0) continue;
      if (blend === "mask" && opacity <= 0) {
        frameMax.fill(0);
        continue;
      }
      const res = renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, states[li], null, null, registry, false);
      if (!res) {
        if (blend === "mask") frameMax.fill(0);
        continue;
      }
      const lvArr = surf.level;
      if (blend === "mask") {
        const ltArr = surf.light;
        for (let i = 0; i < lvArr.length; i++) {
          if (frameMax[i] === 0) continue;
          if (lvArr[i] === 0 && ltArr[i] <= 0.08) frameMax[i] = 0;
        }
      } else if (blend === "subtract") {
        for (let i = 0; i < lvArr.length; i++) {
          const dstLv = frameMax[i];
          if (dstLv === 0) continue;
          const srcLv = lvArr[i];
          if (srcLv === 0) continue;
          const clampedSrc = srcLv > 6 ? 6 : srcLv;
          const nextLv = Math.round(dstLv - clampedSrc * opacity);
          frameMax[i] = nextLv > 0 ? nextLv : 0;
        }
      } else {
        for (let i = 0; i < lvArr.length; i++) {
          const lv = lvArr[i];
          if (lv > frameMax[i]) frameMax[i] = lv > 6 ? 6 : lv;
        }
      }
    }
    for (let i = 0; i < frameMax.length; i++) {
      hist[frameMax[i]]++;
    }
  }
  return hist;
}

// @section compute_loop_seamless_score | 计算首帧与末帧循环接缝连续性评分（32 位零块快跳）
function computeLoopSeamlessScore(frames, W, H) {
  const N = frames.length;
  if (N <= 1) return 1;
  const f0 = frames[0];
  const fLast = frames[N - 1];
  const frontA = f0?.front;
  const frontB = fLast?.front;
  const backA = f0?.back;
  const backB = fLast?.back;
  const totalPx = W * H;

  const fa32 = frontA && frontA.length >= totalPx * 4 && (frontA.byteOffset & 3) === 0
    ? new Uint32Array(frontA.buffer, frontA.byteOffset, totalPx)
    : null;
  const fb32 = frontB && frontB.length >= totalPx * 4 && (frontB.byteOffset & 3) === 0
    ? new Uint32Array(frontB.buffer, frontB.byteOffset, totalPx)
    : null;
  const ba32 = backA && backA.length >= totalPx * 4 && (backA.byteOffset & 3) === 0
    ? new Uint32Array(backA.buffer, backA.byteOffset, totalPx)
    : null;
  const bb32 = backB && backB.length >= totalPx * 4 && (backB.byteOffset & 3) === 0
    ? new Uint32Array(backB.buffer, backB.byteOffset, totalPx)
    : null;

  let unionCount = 0;
  let interCount = 0;
  let diffSum = 0;

  if (fa32 && fb32 && ba32 && bb32) {
    const n4 = totalPx & ~3;
    let p = 0;
    for (; p < n4; p += 4) {
      if ((fa32[p] | fb32[p] | ba32[p] | bb32[p]
        | fa32[p + 1] | fb32[p + 1] | ba32[p + 1] | bb32[p + 1]
        | fa32[p + 2] | fb32[p + 2] | ba32[p + 2] | bb32[p + 2]
        | fa32[p + 3] | fb32[p + 3] | ba32[p + 3] | bb32[p + 3]) === 0) {
        continue;
      }
      for (let j = 0; j < 4; j++) {
        const idx = p + j;
        if ((fa32[idx] | fb32[idx] | ba32[idx] | bb32[idx]) === 0) continue;
        const o = idx << 2;
        const fa = frontA[o + 3];
        const fb = frontB[o + 3];
        const ba = backA[o + 3];
        const bb = backB[o + 3];
        const aActive = fa > 0 || ba > 0;
        const bActive = fb > 0 || bb > 0;
        if (!aActive && !bActive) continue;
        unionCount++;
        if (aActive && bActive) interCount++;
        const aUseFront = fa > 0;
        const bUseFront = fb > 0;
        const ar = aUseFront ? frontA[o] : backA[o];
        const ag = aUseFront ? frontA[o + 1] : backA[o + 1];
        const ab = aUseFront ? frontA[o + 2] : backA[o + 2];
        const aa = aUseFront ? fa : ba;
        const br = bUseFront ? frontB[o] : backB[o];
        const bg = bUseFront ? frontB[o + 1] : backB[o + 1];
        const bbC = bUseFront ? frontB[o + 2] : backB[o + 2];
        const bAlpha = bUseFront ? fb : bb;
        diffSum += Math.abs(ar - br) + Math.abs(ag - bg) + Math.abs(ab - bbC) + Math.abs(aa - bAlpha);
      }
    }
    for (; p < totalPx; p++) {
      if ((fa32[p] | fb32[p] | ba32[p] | bb32[p]) === 0) continue;
      const o = p << 2;
      const fa = frontA[o + 3];
      const fb = frontB[o + 3];
      const ba = backA[o + 3];
      const bb = backB[o + 3];
      const aActive = fa > 0 || ba > 0;
      const bActive = fb > 0 || bb > 0;
      if (!aActive && !bActive) continue;
      unionCount++;
      if (aActive && bActive) interCount++;
      const aUseFront = fa > 0;
      const bUseFront = fb > 0;
      const ar = aUseFront ? frontA[o] : backA[o];
      const ag = aUseFront ? frontA[o + 1] : backA[o + 1];
      const ab = aUseFront ? frontA[o + 2] : backA[o + 2];
      const aa = aUseFront ? fa : ba;
      const br = bUseFront ? frontB[o] : backB[o];
      const bg = bUseFront ? frontB[o + 1] : backB[o + 1];
      const bbC = bUseFront ? frontB[o + 2] : backB[o + 2];
      const bAlpha = bUseFront ? fb : bb;
      diffSum += Math.abs(ar - br) + Math.abs(ag - bg) + Math.abs(ab - bbC) + Math.abs(aa - bAlpha);
    }
  } else {
    for (let p = 0; p < totalPx; p++) {
      const o = p << 2;
      const fa = frontA ? frontA[o + 3] : 0;
      const fb = frontB ? frontB[o + 3] : 0;
      const ba = backA ? backA[o + 3] : 0;
      const bb = backB ? backB[o + 3] : 0;
      const aActive = fa > 0 || ba > 0;
      const bActive = fb > 0 || bb > 0;
      if (!aActive && !bActive) continue;
      unionCount++;
      if (aActive && bActive) interCount++;
      const aUseFront = fa > 0;
      const bUseFront = fb > 0;
      const ar = aUseFront ? frontA[o] : (backA ? backA[o] : 0);
      const ag = aUseFront ? frontA[o + 1] : (backA ? backA[o + 1] : 0);
      const ab = aUseFront ? frontA[o + 2] : (backA ? backA[o + 2] : 0);
      const aa = aUseFront ? fa : ba;
      const br = bUseFront ? frontB[o] : (backB ? backB[o] : 0);
      const bg = bUseFront ? frontB[o + 1] : (backB ? backB[o + 1] : 0);
      const bbC = bUseFront ? frontB[o + 2] : (backB ? backB[o + 2] : 0);
      const bAlpha = bUseFront ? fb : bb;
      diffSum += Math.abs(ar - br) + Math.abs(ag - bg) + Math.abs(ab - bbC) + Math.abs(aa - bAlpha);
    }
  }

  if (unionCount === 0) return 1;
  const iou = interCount / unionCount;
  const mae = diffSum / (unionCount * 4 * 255);
  return round4(clamp((1 - mae) * 0.65 + iou * 0.35, 0, 1));
}

// @section inspect_audio_telemetry | 分析音频母带峰值、响度、直流偏移、削波与音画同步误差
function inspectAudioTelemetry(audio, visualImpacts) {
  const wetL = audio.wetL || audio.L;
  const wetR = audio.wetR || audio.R || wetL;
  if (!wetL || typeof wetL.length !== "number") return null;
  const sampleRate = Number.isFinite(audio.sr) && audio.sr > 0
    ? Math.round(audio.sr)
    : (Number.isFinite(audio.sampleRate) && audio.sampleRate > 0 ? Math.round(audio.sampleRate) : 44100);
  const len = Math.min(wetL.length, wetR ? wetR.length : wetL.length);
  const durationSec = Number.isFinite(audio.durationSec) && audio.durationSec >= 0
    ? round4(audio.durationSec)
    : round4(len / sampleRate);

  let wetPeak = 0;
  let sumSq = 0;
  let sumL = 0;
  let sumR = 0;
  let clippingSamples = 0;
  let silentSamples = 0;

  for (let i = 0; i < len; i++) {
    const l = wetL[i];
    const r = wetR ? wetR[i] : l;
    const lFinite = Number.isFinite(l);
    const rFinite = Number.isFinite(r);
    const al = lFinite ? Math.abs(l) : Infinity;
    const ar = rFinite ? Math.abs(r) : Infinity;
    if (!lFinite || al >= 0.999) clippingSamples++;
    if (!rFinite || ar >= 0.999) clippingSamples++;
    const sl = lFinite ? l : 0;
    const sr = rFinite ? r : 0;
    const aMax = Math.max(Math.abs(sl), Math.abs(sr));
    if (aMax > wetPeak) wetPeak = aMax;
    if (aMax < 1e-4) silentSamples++;
    sumSq += 0.5 * (sl * sl + sr * sr);
    sumL += sl;
    sumR += sr;
  }

  const rms = len > 0 ? Math.sqrt(sumSq / len) : 0;
  const peakDb = wetPeak > 1e-7 ? round2(20 * Math.log10(wetPeak)) : -120;
  const rmsDb = rms > 1e-7 ? round2(20 * Math.log10(rms)) : -120;
  const crestFactorDb = (wetPeak > 1e-7 && rms > 1e-7) ? round2(peakDb - rmsDb) : 0;
  const dcOffset = len > 0 ? round4(Math.max(Math.abs(sumL / len), Math.abs(sumR / len))) : 0;
  const silenceRatio = len > 0 ? round4(silentSamples / len) : 1;

  const audioImpacts = Array.isArray(audio.impacts) ? audio.impacts.filter(x => x && Number.isFinite(x.t)) : [];
  let audioVisualSyncErrorMs = null;
  if (audioImpacts.length > 0 && visualImpacts.length > 0) {
    let errSum = 0;
    for (let i = 0; i < audioImpacts.length; i++) {
      const at = audioImpacts[i].t;
      let best = Infinity;
      for (let j = 0; j < visualImpacts.length; j++) {
        const d = Math.abs(at - visualImpacts[j].t);
        if (d < best) best = d;
      }
      errSum += best * 1000;
    }
    audioVisualSyncErrorMs = round2(errSum / audioImpacts.length);
  } else if (audioImpacts.length === 0 && visualImpacts.length === 0) {
    audioVisualSyncErrorMs = 0;
  }

  return {
    sampleRate,
    durationSec,
    wetPeak: round4(wetPeak),
    peakDb,
    rmsDb,
    crestFactorDb,
    dcOffset,
    clippingSamples,
    silenceRatio,
    impactCount: audioImpacts.length,
    audioVisualSyncErrorMs
  };
}

// @section score_to_grade | 将综合评分映射为 S/A/B/C/D 质量等级
function scoreToGrade(score) {
  if (score >= 90) return "S";
  if (score >= 78) return "A";
  if (score >= 64) return "B";
  if (score >= 50) return "C";
  return "D";
}

// @section inspect_vfx_render | 执行视觉与音频全维度遥测检查并生成量化质量报告
export function inspectVfxRender(render, { audio = null, project = null, registry = null, perFrame = false } = {}) {
  const frames = Array.isArray(render?.frames) ? render.frames : [];
  const W = Number.isInteger(render?.width) && render.width > 0 ? render.width : (project?.stage?.width || 128);
  const H = Number.isInteger(render?.height) && render.height > 0 ? render.height : (project?.stage?.height || 128);
  const N = frames.length;
  const fps = Number.isFinite(render?.fps) && render.fps > 0
    ? render.fps
    : (Number.isFinite(project?.clip?.fps) && project.clip.fps > 0 ? project.clip.fps : 24);
  const name = project?.name || render?.name || "vfx";
  const totalPx = W * H;

  // @section inspect_vfx_render:scan_frames | 逐帧统计覆盖率、包围盒、裁切、色彩与内外轮廓对比度
  const emptyFrames = [];
  const edgeClippedFrames = [];
  const uniqueColors = new Set();
  const fallbackHist = [0, 0, 0, 0, 0, 0, 0];
  const perFrameStats = perFrame ? new Array(N) : null;

  let activeFrameCount = 0;
  let firstActive = -1;
  let lastActive = -1;
  let peakFrame = 0;
  let peakEnergy = -1;
  let peakCoverage = 0;
  let activeCoverageSum = 0;
  let totalFrontActive = 0;
  let totalBackActive = 0;
  let gMinX = W, gMaxX = -1, gMinY = H, gMaxY = -1;

  let rimLumaSum = 0, rimCount = 0;
  let coreLumaSum = 0, coreCount = 0;
  let activeMinLuma = 255, activeMaxLuma = 0;
  let lastColor = -1;

  for (let f = 0; f < N; f++) {
    const fr = frames[f] || {};
    const front = fr.front;
    const back = fr.back;
    const hasFront = Boolean(front && front.length >= totalPx * 4);
    const hasBack = Boolean(back && back.length >= totalPx * 4);
    const front32 = hasFront && (front.byteOffset & 3) === 0
      ? new Uint32Array(front.buffer, front.byteOffset, totalPx)
      : null;
    const back32 = hasBack && (back.byteOffset & 3) === 0
      ? new Uint32Array(back.buffer, back.byteOffset, totalPx)
      : null;
    let fActive = 0;
    let fFront = 0;
    let fBack = 0;
    let fOpaque = 0;
    let fGlow = 0;
    let fClipped = false;
    let fMinX = W, fMaxX = -1, fMinY = H, fMaxY = -1;
    let fEnergy = 0;
    let sumX = 0, sumY = 0, sumA = 0;

    if (!hasFront && !hasBack) {
      fallbackHist[0] += totalPx;
    } else if (front32 !== null && back32 !== null) {
      // @section inspect_fast32_unrolled | 四像素展开 32 位零块快跳与扁平扫描快路径
      let emptyRun = 0;
      const totalPx4 = totalPx & ~3;
      const wm1 = W - 1;
      const hm1 = H - 1;
      const wm2 = W - 2;
      const hm2 = H - 2;
      let idx = 0;
      for (; idx < totalPx4; idx += 4) {
        if ((front32[idx] | back32[idx]
          | front32[idx + 1] | back32[idx + 1]
          | front32[idx + 2] | back32[idx + 2]
          | front32[idx + 3] | back32[idx + 3]) === 0) {
          emptyRun += 4;
          continue;
        }
        for (let j = 0; j < 4; j++) {
          const p = idx + j;
          if ((front32[p] | back32[p]) === 0) {
            emptyRun++;
            continue;
          }
          const o = p << 2;
          const fa = front[o + 3];
          const ba = back[o + 3];
          if (fa > 0) fFront++;
          if (ba > 0) fBack++;
          if (fa === 0 && ba === 0) {
            emptyRun++;
            continue;
          }
          fActive++;
          const useFront = fa > 0;
          const src = useFront ? front : back;
          const r = src[o];
          const g = src[o + 1];
          const b = src[o + 2];
          const a = useFront ? fa : ba;
          if (a >= 250) fOpaque++;
          else fGlow++;

          const rgbKey = (r << 16) | (g << 8) | b;
          if (rgbKey !== lastColor) {
            lastColor = rgbKey;
            uniqueColors.add(rgbKey);
          }
          const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const lumNorm = lum * INV_255;
          fallbackHist[
            lumNorm < 0.22 ? 1
              : lumNorm < 0.38 ? 2
                : lumNorm < 0.54 ? 3
                  : lumNorm < 0.72 ? 4
                    : lumNorm < 0.90 ? 5
                      : 6
          ]++;

          if (lum < activeMinLuma) activeMinLuma = lum;
          if (lum > activeMaxLuma) activeMaxLuma = lum;
          const wa = a * INV_255;
          fEnergy += lumNorm * wa;
          const y = (p / W) | 0;
          const x = p - y * W;
          sumX += x * wa;
          sumY += y * wa;
          sumA += wa;

          if (x < fMinX) fMinX = x;
          if (x > fMaxX) fMaxX = x;
          if (y < fMinY) fMinY = y;
          if (y > fMaxY) fMaxY = y;

          if (a >= 128 && (y <= 1 || y >= hm2 || x <= 1 || x >= wm2)) {
            fClipped = true;
          }

          if (useFront && fa >= 180) {
            const isEdge = x === 0 || x === wm1 || y === 0 || y === hm1
              || front[((p - 1) << 2) | 3] < 180
              || front[((p + 1) << 2) | 3] < 180
              || front[((p - W) << 2) | 3] < 180
              || front[((p + W) << 2) | 3] < 180;
            if (isEdge) {
              rimLumaSum += lum;
              rimCount++;
            } else {
              coreLumaSum += lum;
              coreCount++;
            }
          }
        }
      }
      for (; idx < totalPx; idx++) {
        if ((front32[idx] | back32[idx]) === 0) {
          emptyRun++;
          continue;
        }
        const o = idx << 2;
        const fa = front[o + 3];
        const ba = back[o + 3];
        if (fa > 0) fFront++;
        if (ba > 0) fBack++;
        if (fa === 0 && ba === 0) {
          emptyRun++;
          continue;
        }
        fActive++;
        const useFront = fa > 0;
        const src = useFront ? front : back;
        const r = src[o];
        const g = src[o + 1];
        const b = src[o + 2];
        const a = useFront ? fa : ba;
        if (a >= 250) fOpaque++;
        else fGlow++;

        const rgbKey = (r << 16) | (g << 8) | b;
        if (rgbKey !== lastColor) {
          lastColor = rgbKey;
          uniqueColors.add(rgbKey);
        }
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const lumNorm = lum * INV_255;
        fallbackHist[
          lumNorm < 0.22 ? 1
            : lumNorm < 0.38 ? 2
              : lumNorm < 0.54 ? 3
                : lumNorm < 0.72 ? 4
                  : lumNorm < 0.90 ? 5
                    : 6
        ]++;

        if (lum < activeMinLuma) activeMinLuma = lum;
        if (lum > activeMaxLuma) activeMaxLuma = lum;
        const wa = a * INV_255;
        fEnergy += lumNorm * wa;
        const y = (idx / W) | 0;
        const x = idx - y * W;
        sumX += x * wa;
        sumY += y * wa;
        sumA += wa;

        if (x < fMinX) fMinX = x;
        if (x > fMaxX) fMaxX = x;
        if (y < fMinY) fMinY = y;
        if (y > fMaxY) fMaxY = y;

        if (a >= 128 && (y <= 1 || y >= hm2 || x <= 1 || x >= wm2)) {
          fClipped = true;
        }

        if (useFront && fa >= 180) {
          const isEdge = x === 0 || x === wm1 || y === 0 || y === hm1
            || front[((idx - 1) << 2) | 3] < 180
            || front[((idx + 1) << 2) | 3] < 180
            || front[((idx - W) << 2) | 3] < 180
            || front[((idx + W) << 2) | 3] < 180;
          if (isEdge) {
            rimLumaSum += lum;
            rimCount++;
          } else {
            coreLumaSum += lum;
            coreCount++;
          }
        }
      }
      fallbackHist[0] += emptyRun;
    } else {
      let emptyRun = 0;
      for (let y = 0; y < H; y++) {
        const row = y * W;
        const yBorder = y <= 1 || y >= H - 2;
        for (let x = 0; x < W; x++) {
          const idx = row + x;
          if (front32 !== null && !hasBack && front32[idx] === 0) {
            emptyRun++;
            continue;
          }
          if (back32 !== null && !hasFront && back32[idx] === 0) {
            emptyRun++;
            continue;
          }
          const o = idx << 2;
          const fa = hasFront ? front[o + 3] : 0;
          const ba = hasBack ? back[o + 3] : 0;
          if (fa > 0) fFront++;
          if (ba > 0) fBack++;
          if (fa === 0 && ba === 0) {
            emptyRun++;
            continue;
          }
          fActive++;
          const useFront = fa > 0;
          const src = useFront ? front : back;
          const r = src[o];
          const g = src[o + 1];
          const b = src[o + 2];
          const a = useFront ? fa : ba;
          if (a >= 250) fOpaque++;
          else fGlow++;

          const rgbKey = (r << 16) | (g << 8) | b;
          if (rgbKey !== lastColor) {
            lastColor = rgbKey;
            uniqueColors.add(rgbKey);
          }
          const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const lumNorm = lum * INV_255;
          fallbackHist[
            lumNorm < 0.22 ? 1
              : lumNorm < 0.38 ? 2
                : lumNorm < 0.54 ? 3
                  : lumNorm < 0.72 ? 4
                    : lumNorm < 0.90 ? 5
                      : 6
          ]++;

          if (lum < activeMinLuma) activeMinLuma = lum;
          if (lum > activeMaxLuma) activeMaxLuma = lum;
          const wa = a * INV_255;
          fEnergy += lumNorm * wa;
          sumX += x * wa;
          sumY += y * wa;
          sumA += wa;

          if (x < fMinX) fMinX = x;
          if (x > fMaxX) fMaxX = x;
          if (y < fMinY) fMinY = y;
          if (y > fMaxY) fMaxY = y;

          if (a >= 128 && (yBorder || x <= 1 || x >= W - 2)) {
            fClipped = true;
          }

          if (useFront && fa >= 180) {
            const isEdge = x === 0 || x === W - 1 || y === 0 || y === H - 1
              || front[((idx - 1) << 2) | 3] < 180
              || front[((idx + 1) << 2) | 3] < 180
              || front[((idx - W) << 2) | 3] < 180
              || front[((idx + W) << 2) | 3] < 180;
            if (isEdge) {
              rimLumaSum += lum;
              rimCount++;
            } else {
              coreLumaSum += lum;
              coreCount++;
            }
          }
        }
      }
      fallbackHist[0] += emptyRun;
    }

    totalFrontActive += fFront;
    totalBackActive += fBack;
    const cov = totalPx > 0 ? fActive / totalPx : 0;

    if (fActive === 0) {
      emptyFrames.push(f);
    } else {
      activeFrameCount++;
      activeCoverageSum += cov;
      if (firstActive < 0) firstActive = f;
      lastActive = f;
      if (fMinX < gMinX) gMinX = fMinX;
      if (fMaxX > gMaxX) gMaxX = fMaxX;
      if (fMinY < gMinY) gMinY = fMinY;
      if (fMaxY > gMaxY) gMaxY = fMaxY;
      if (cov > peakCoverage) peakCoverage = cov;
      if (fEnergy > peakEnergy) {
        peakEnergy = fEnergy;
        peakFrame = f;
      }
      if (fClipped) edgeClippedFrames.push(f);
    }

    if (perFrameStats) {
      perFrameStats[f] = {
        frame: f,
        activePixels: fActive,
        opaquePixels: fOpaque,
        glowPixels: fGlow,
        coverage: round4(cov),
        clipped: fClipped,
        energy: round4(totalPx > 0 ? fEnergy / totalPx : 0),
        centroid: sumA > 0 ? [round2(sumX / sumA), round2(sumY / sumA)] : null,
        bbox: fActive > 0
          ? { minX: fMinX, minY: fMinY, maxX: fMaxX, maxY: fMaxY, width: fMaxX - fMinX + 1, height: fMaxY - fMinY + 1 }
          : null
      };
    }
  }

  // @section inspect_vfx_render:levels_and_impacts | 计算精确白模层级占比、对比度与打击帧列表
  const hasExactSource = Boolean(project && registry && Array.isArray(project.layers) && N > 0);
  const levelHistogram = hasExactSource
    ? sampleExactLevelHistogram(project, registry, W, H, N)
    : fallbackHist;
  const nonZeroLevelTotal = levelHistogram[1] + levelHistogram[2] + levelHistogram[3]
    + levelHistogram[4] + levelHistogram[5] + levelHistogram[6];
  const darkRimRatio = nonZeroLevelTotal > 0 ? round4(levelHistogram[1] / nonZeroLevelTotal) : 0;
  const hotCoreRatio = nonZeroLevelTotal > 0 ? round4(levelHistogram[6] / nonZeroLevelTotal) : 0;

  let coreToRimContrast = 0;
  if (coreCount > 0 && rimCount > 0) {
    coreToRimContrast = round4(clamp(((coreLumaSum / coreCount) - (rimLumaSum / rimCount)) * INV_255, 0, 1));
  } else if (activeFrameCount > 0 && activeMaxLuma >= activeMinLuma) {
    coreToRimContrast = round4(clamp((activeMaxLuma - activeMinLuma) * INV_255, 0, 1));
  }

  const loopSeamlessScore = computeLoopSeamlessScore(frames, W, H);
  const frontBackDenom = totalFrontActive + totalBackActive;
  const frontBackRatio = frontBackDenom > 0 ? round4(totalFrontActive / frontBackDenom) : 0;
  const meanCoverage = activeFrameCount > 0 ? round4(activeCoverageSum / activeFrameCount) : 0;
  const bbox = gMaxX >= gMinX
    ? { minX: gMinX, minY: gMinY, maxX: gMaxX, maxY: gMaxY, width: gMaxX - gMinX + 1, height: gMaxY - gMinY + 1 }
    : null;

  const impactByFrame = new Map();
  if (Array.isArray(render?.telemetry)) {
    for (let i = 0; i < render.telemetry.length; i++) {
      const t = render.telemetry[i];
      if (!t || !Number.isFinite(t.frame)) continue;
      const imp = Number.isFinite(t.impact) ? t.impact : 0;
      const en = Number.isFinite(t.energy) ? t.energy : 0;
      if (imp < 0.5) continue;
      const fIdx = Math.round(t.frame);
      const prev = impactByFrame.get(fIdx);
      if (!prev || imp > prev.impact) {
        impactByFrame.set(fIdx, { frame: fIdx, t: round4(fIdx / fps), impact: round4(imp), energy: round4(en) });
      }
    }
  }
  const visualImpacts = [...impactByFrame.values()].sort((a, b) => a.frame - b.frame);

  // @section inspect_vfx_render:audio_and_scoring | 汇总音频遥测、确定性诊断告警码与最终质量评分
  const audioReport = audio ? inspectAudioTelemetry(audio, visualImpacts) : null;
  const warnings = [];
  const suggestions = [];
  let rawScore = 100;

  if (activeFrameCount === 0 || N === 0) {
    warnings.push({ code: "EMPTY_CLIP", severity: "error", message: "渲染结果全部为空白帧，无任何可见像素" });
    suggestions.push("检查图层 frameStart/frameEnd 与节点连线，确保存在有效激活图层。");
    rawScore -= 60;
  }
  if (edgeClippedFrames.length > 0) {
    warnings.push({
      code: "CANVAS_CLIPPING",
      severity: "warning",
      message: `共有 ${edgeClippedFrames.length} 帧像素触及画布边界发生裁切`,
      detail: { frames: edgeClippedFrames }
    });
    suggestions.push("缩小 scale/半径或调整几何控制点，使主体留出至少 2px 安全边距。");
    rawScore -= Math.min(15, 5 + Math.round((edgeClippedFrames.length / Math.max(1, activeFrameCount)) * 10));
  }
  if (activeFrameCount > 0 && hotCoreRatio > 0.45) {
    warnings.push({
      code: "HOT_CORE_OVERBLOWN",
      severity: "warning",
      message: `热核层级 lv=6 占比过高 (${(hotCoreRatio * 100).toFixed(1)}%)，高光可能过曝发白`,
      detail: { hotCoreRatio }
    });
    suggestions.push("将 lv=6 仅保留给刃口与命中核心，中段改用 lv=3..5 增强层次感。");
    rawScore -= 12;
  }
  if (activeFrameCount > 0 && darkRimRatio < 0.03 && coreToRimContrast < 0.15) {
    warnings.push({
      code: "LOW_RIM_CONTRAST",
      severity: "warning",
      message: `外缘暗边比例偏低 (${(darkRimRatio * 100).toFixed(1)}%) 且核边对比度不足 (${coreToRimContrast})`,
      detail: { darkRimRatio, coreToRimContrast }
    });
    suggestions.push("在形体收尾阶段补充 lv=1 暗影收边或调用 surf.addDarkRim() 增强像素轮廓可读性。");
    rawScore -= 10;
  }

  const expectsLoop = Boolean(
    project?.playback?.mode === "loop"
    || (Array.isArray(project?.layers) && project.layers.some(l => l && !l.hidden && (l.seamlessLoop || l.kind === "emitter")))
  );
  const implicitLoopPop = !project && N > 1 && activeFrameCount === N && loopSeamlessScore < 0.35;
  if (N > 1 && ((expectsLoop && loopSeamlessScore < 0.55) || implicitLoopPop)) {
    warnings.push({
      code: "LOOP_SEAM_POP",
      severity: "warning",
      message: `首尾循环接缝跳变明显 (loopSeamlessScore=${loopSeamlessScore})`,
      detail: { loopSeamlessScore }
    });
    suggestions.push("开启 seamlessLoop 双相循环或调整 emitter cycles 为整数周期，消除首尾跳变。");
    rawScore -= 12;
  }

  if (audioReport) {
    if (audioReport.clippingSamples > 0) {
      warnings.push({
        code: "AUDIO_CLIPPING",
        severity: "error",
        message: `音频输出存在 ${audioReport.clippingSamples} 个削波或非有限采样点`,
        detail: { clippingSamples: audioReport.clippingSamples, wetPeak: audioReport.wetPeak }
      });
      suggestions.push("降低输入增益或经过 masterLimit 限幅器，将峰值控制在 0.92 以下。");
      rawScore -= 15;
    }
    if (audioReport.wetPeak < 1e-3 || audioReport.silenceRatio >= 0.995) {
      warnings.push({
        code: "AUDIO_SILENT",
        severity: "warning",
        message: `音频轨道几乎完全静音 (wetPeak=${audioReport.wetPeak}, silenceRatio=${audioReport.silenceRatio})`,
        detail: { wetPeak: audioReport.wetPeak, silenceRatio: audioReport.silenceRatio }
      });
      suggestions.push("确认资产绑定了有效 audio.material 与非零遥测能量/打击事件。");
      rawScore -= 15;
    }
  }

  const score = clamp(Math.round(rawScore), 0, 100);
  const grade = scoreToGrade(score);
  const ok = activeFrameCount > 0 && !warnings.some(w => w.severity === "error");

  const report = {
    ok,
    name,
    width: W,
    height: H,
    frameCount: N,
    fps,
    visual: {
      activeFrameCount,
      emptyFrames,
      activeFrameRange: firstActive >= 0 ? [firstActive, lastActive] : null,
      peakFrame,
      peakCoverage: round4(peakCoverage),
      meanCoverage,
      bbox,
      edgeClippedFrames,
      uniqueColorCount: uniqueColors.size,
      levelHistogram,
      darkRimRatio,
      hotCoreRatio,
      coreToRimContrast,
      loopSeamlessScore,
      frontBackRatio,
      visualImpacts
    },
    ...(audioReport ? { audio: audioReport } : {}),
    score,
    grade,
    warnings,
    suggestions,
    ...(perFrameStats ? { frames: perFrameStats } : {})
  };
  return report;
}
