import { IndexSurface } from "../../core/index-surface.js";
import { clamp, hexToRgb, rgbToHex } from "../../core/math.js";

export const VALID_AUDIO_MATERIALS = Object.freeze([
  "steel", "air", "arc", "flame", "glass", "gravity", "blast"
]);

export const STYLE_GROUPS = Object.freeze([
  Object.freeze({ slug: "razor", name: "锐锋", hue: -24, sat: 1.08, temp: -0.14, contrast: 1.14, light: 0.01, intensity: 1.08, freq: 1.15, tempo: 0.90, scale: 0.96 }),
  Object.freeze({ slug: "flare", name: "炽耀", hue: -42, sat: 1.24, temp: 0.34, contrast: 1.18, light: 0.03, intensity: 1.22, freq: 1.04, tempo: 0.94, scale: 1.06 }),
  Object.freeze({ slug: "frost", name: "霜晶", hue: 36, sat: 1.10, temp: -0.36, contrast: 1.10, light: 0.02, intensity: 0.95, freq: 1.26, tempo: 1.08, scale: 0.92 }),
  Object.freeze({ slug: "storm", name: "雷霆", hue: 68, sat: 1.26, temp: -0.22, contrast: 1.22, light: 0.01, intensity: 1.18, freq: 1.38, tempo: 0.84, scale: 1.02 }),
  Object.freeze({ slug: "ember", name: "余烬", hue: -76, sat: 1.16, temp: 0.42, contrast: 1.06, light: -0.02, intensity: 1.02, freq: 0.92, tempo: 1.12, scale: 1.04 }),
  Object.freeze({ slug: "abyss", name: "深渊", hue: 118, sat: 1.20, temp: -0.18, contrast: 1.26, light: -0.04, intensity: 1.12, freq: 1.12, tempo: 1.18, scale: 1.10 }),
  Object.freeze({ slug: "gilded", name: "鎏光", hue: -112, sat: 1.14, temp: 0.28, contrast: 1.12, light: 0.04, intensity: 1.06, freq: 0.96, tempo: 1.02, scale: 1.00 }),
  Object.freeze({ slug: "prism", name: "棱彩", hue: 152, sat: 1.32, temp: 0.06, contrast: 1.16, light: 0.02, intensity: 1.14, freq: 1.22, tempo: 0.96, scale: 0.98 }),
  Object.freeze({ slug: "astral", name: "星穹", hue: -148, sat: 0.92, temp: -0.26, contrast: 1.04, light: -0.01, intensity: 0.92, freq: 0.86, tempo: 1.22, scale: 1.12 })
]);

export const STYLE_MODS = Object.freeze([
  Object.freeze({ slug: "fine", name: "细刃", hue: 0, sat: 0.94, temp: -0.04, contrast: 0.98, light: 0.00, intensity: 0.88, freq: 1.18, tempo: 0.92, scale: 0.84 }),
  Object.freeze({ slug: "surge", name: "涌动", hue: 11, sat: 1.08, temp: 0.06, contrast: 1.04, light: 0.02, intensity: 1.12, freq: 1.06, tempo: 0.88, scale: 1.06 }),
  Object.freeze({ slug: "pulse", name: "脉动", hue: -13, sat: 1.04, temp: -0.06, contrast: 1.08, light: 0.01, intensity: 1.04, freq: 1.24, tempo: 0.96, scale: 0.94 }),
  Object.freeze({ slug: "drift", name: "流曳", hue: 23, sat: 0.90, temp: 0.04, contrast: 0.94, light: -0.01, intensity: 0.92, freq: 0.84, tempo: 1.14, scale: 1.02 }),
  Object.freeze({ slug: "crest", name: "裂脊", hue: -27, sat: 1.14, temp: 0.10, contrast: 1.12, light: 0.03, intensity: 1.18, freq: 1.14, tempo: 0.90, scale: 1.10 }),
  Object.freeze({ slug: "veil", name: "轻纱", hue: 31, sat: 0.82, temp: -0.10, contrast: 0.90, light: 0.02, intensity: 0.84, freq: 0.78, tempo: 1.20, scale: 0.88 }),
  Object.freeze({ slug: "spire", name: "尖峰", hue: -35, sat: 1.12, temp: 0.08, contrast: 1.16, light: 0.01, intensity: 1.16, freq: 1.32, tempo: 0.85, scale: 0.96 }),
  Object.freeze({ slug: "echo", name: "回响", hue: 41, sat: 0.96, temp: -0.08, contrast: 1.02, light: -0.02, intensity: 0.98, freq: 0.94, tempo: 1.10, scale: 1.04 }),
  Object.freeze({ slug: "burst", name: "迸裂", hue: -47, sat: 1.18, temp: 0.14, contrast: 1.14, light: 0.04, intensity: 1.24, freq: 1.28, tempo: 0.82, scale: 1.14 }),
  Object.freeze({ slug: "wisp", name: "游丝", hue: 53, sat: 0.88, temp: -0.12, contrast: 0.96, light: -0.03, intensity: 0.86, freq: 0.88, tempo: 1.16, scale: 0.80 }),
  Object.freeze({ slug: "nova", name: "超星", hue: -59, sat: 1.22, temp: 0.12, contrast: 1.18, light: 0.05, intensity: 1.28, freq: 1.10, tempo: 0.98, scale: 1.16 })
]);

// @section style_variants_99 | 构建 9×11 固定 99 阶确定性风格变体参数表
export const STYLE_VARIANTS_99 = Object.freeze(
  STYLE_GROUPS.flatMap((g, gi) =>
    STYLE_MODS.map((m, mi) => {
      const idx = gi * STYLE_MODS.length + mi;
      const slug = `${g.slug}_${m.slug}`;
      return Object.freeze({
        idx,
        gi,
        mi,
        slug,
        groupSlug: g.slug,
        groupName: g.name,
        modSlug: m.slug,
        modName: m.name,
        label: `${g.name}${m.name}`,
        seedOffset: (idx + 1) * 97 + gi * 31 + mi * 13,
        hueShift: g.hue + m.hue,
        saturation: clamp(g.sat * m.sat, 0.58, 1.55),
        temperature: clamp(g.temp + m.temp, -0.55, 0.55),
        contrast: clamp(g.contrast * m.contrast, 0.84, 1.38),
        lightShift: clamp(g.light + m.light, -0.09, 0.09),
        intensity: clamp(g.intensity * m.intensity, 0.72, 1.45),
        freq: clamp(g.freq * m.freq, 0.65, 1.85),
        tempo: clamp(g.tempo * m.tempo, 0.74, 1.36),
        scale: clamp(g.scale * m.scale, 0.72, 1.18)
      });
    })
  )
);

// @section hash_string_32 | 对字符串执行确定性 FNV-1a 32 位哈希
export function hashString32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// @section rec709_luma | 计算 RGB 像素的 Rec.709 感知亮度
export function rec709Luma(r, g, b) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// @section ensure_monotonic_ramp | 强制七阶色板满足 Rec.709 感知亮度单调递增且格式规范
export function ensureMonotonicRamp(colors) {
  const src = Array.isArray(colors) && colors.length > 0
    ? colors
    : ["#0d0f14", "#2a2f3a", "#4a5262", "#737d90", "#a3acbd", "#d4d9e3", "#ffffff"];
  const rgbs = new Array(7);
  const srcLen = src.length;
  for (let i = 0; i < 7; i++) {
    const idx = srcLen === 7 ? i : Math.min(srcLen - 1, Math.round((i * (srcLen - 1)) / 6));
    const entry = src[idx];
    if (Array.isArray(entry)) {
      rgbs[i] = [
        clamp(Math.round(entry[0] || 0), 0, 255),
        clamp(Math.round(entry[1] || 0), 0, 255),
        clamp(Math.round(entry[2] || 0), 0, 255)
      ];
    } else {
      const rgb = hexToRgb(String(entry || "#000000"));
      rgbs[i] = [
        clamp(Math.round(rgb[0] || 0), 0, 255),
        clamp(Math.round(rgb[1] || 0), 0, 255),
        clamp(Math.round(rgb[2] || 0), 0, 255)
      ];
    }
  }

  for (let i = 1; i < 7; i++) {
    const prevLum = rec709Luma(rgbs[i - 1][0], rgbs[i - 1][1], rgbs[i - 1][2]);
    let curLum = rec709Luma(rgbs[i][0], rgbs[i][1], rgbs[i][2]);
    if (curLum < prevLum) {
      const denom = Math.max(1e-6, 255 - curLum);
      const t = clamp((prevLum - curLum) / denom, 0, 1);
      rgbs[i][0] = clamp(Math.ceil(rgbs[i][0] + (255 - rgbs[i][0]) * t), 0, 255);
      rgbs[i][1] = clamp(Math.ceil(rgbs[i][1] + (255 - rgbs[i][1]) * t), 0, 255);
      rgbs[i][2] = clamp(Math.ceil(rgbs[i][2] + (255 - rgbs[i][2]) * t), 0, 255);
      curLum = rec709Luma(rgbs[i][0], rgbs[i][1], rgbs[i][2]);
      while (curLum < prevLum && (rgbs[i][0] < 255 || rgbs[i][1] < 255 || rgbs[i][2] < 255)) {
        if (rgbs[i][1] < 255) rgbs[i][1]++;
        else if (rgbs[i][0] < 255) rgbs[i][0]++;
        else if (rgbs[i][2] < 255) rgbs[i][2]++;
        curLum = rec709Luma(rgbs[i][0], rgbs[i][1], rgbs[i][2]);
      }
    }
  }

  return rgbs.map(c => rgbToHex(c).toLowerCase());
}

// @section clamp_step | 将数值按步进对齐并严格钳制在闭区间内
export function clampStep(val, min, max, step = 0.01) {
  const safeStep = Number.isFinite(step) && step > 0 ? step : 0.01;
  const clamped = clamp(Number.isFinite(val) ? val : min, min, max);
  const snapped = min + Math.round((clamped - min) / safeStep) * safeStep;
  const fixed = Number(snapped.toFixed(4));
  return clamp(fixed, min, max);
}

const _scratchPool = new Map();

// @section acquire_scratch_surface | 获取可重入安全的复用临时白模画布
export function acquireScratchSurface(w, h) {
  const key = `${w}x${h}`;
  let slot = _scratchPool.get(key);
  if (!slot) {
    slot = { surfA: new IndexSurface(w, h), inUseA: false, surfB: new IndexSurface(w, h), inUseB: false };
    if (_scratchPool.size >= 4) _scratchPool.clear();
    _scratchPool.set(key, slot);
  }
  if (!slot.inUseA) {
    slot.inUseA = true;
    slot.surfA.clear();
    return { surf: slot.surfA, slot, which: 0 };
  }
  if (!slot.inUseB) {
    slot.inUseB = true;
    slot.surfB.clear();
    return { surf: slot.surfB, slot, which: 1 };
  }
  return { surf: new IndexSurface(w, h), slot: null, which: -1 };
}

// @section release_scratch_surface | 释放临时白模画布占用标记
export function releaseScratchSurface(handle) {
  if (!handle || !handle.slot) return;
  if (handle.which === 0) handle.slot.inUseA = false;
  else if (handle.which === 1) handle.slot.inUseB = false;
}

// @section transform_point | 按镜像、90 度旋转与中心缩放变换遥测焦点坐标
export function transformPoint(x, y, w, h, opts = {}) {
  const cx = w * 0.5;
  const cy = h * 0.5;
  const sc = Number.isFinite(opts.scale) && opts.scale > 0 ? opts.scale : 1;
  let dx = (Number.isFinite(x) ? x : cx) - cx;
  let dy = (Number.isFinite(y) ? y : cy) - cy;
  if (opts.mirrorX) dx = -dx;
  if (opts.mirrorY) dy = -dy;
  const qt = (opts.quarterTurns || 0) & 3;
  if (qt === 1) { const tmp = dx; dx = -dy; dy = tmp; }
  else if (qt === 2) { dx = -dx; dy = -dy; }
  else if (qt === 3) { const tmp = dx; dx = dy; dy = -tmp; }
  return {
    x: clamp(cx + dx * sc, 0, w),
    y: clamp(cy + dy * sc, 0, h)
  };
}

// @section blit_transformed_surface | 将临时白模画布经镜像、旋转、缩放与等级微调合成到目标画布
export function blitTransformedSurface(src, dst, opts = {}) {
  const w = dst.w;
  const h = dst.h;
  const mirrorX = opts.mirrorX === true;
  const mirrorY = opts.mirrorY === true;
  const qt = (opts.quarterTurns || 0) & 3;
  const sc = Number.isFinite(opts.scale) && opts.scale > 0 ? opts.scale : 1;
  const invSc = 1 / sc;
  const lvBoost = opts.lvBoost | 0;
  const b = src.scanBounds();
  const hasLv = b.minX <= b.maxX;
  const hasLt = src._lMaxY >= src._lMinY;
  if (!hasLv && !hasLt) return;

  const sLevel = src.level;
  const sZone = src.zone;
  const sFlowX = src.flowX;
  const sFlowY = src.flowY;
  const sLight = src.light;
  const sLightTint = src.lightTint;
  const dLevel = dst.level;
  const dTint = dst.tint;
  const dZone = dst.zone;
  const dFlowX = dst.flowX;
  const dFlowY = dst.flowY;
  const dLight = dst.light;
  const dLightTint = dst.lightTint;
  const activeTint = dst.activeTint;
  const srcHasFlow = src._wroteFlow || src._fMaxY >= src._fMinY;

  const cx = (w - 1) * 0.5;
  const cy = (h - 1) * 0.5;
  const wm1 = w - 1;
  const hm1 = h - 1;
  let fMinY = h, fMaxY = -1;
  let lMinY = h, lMaxY = -1;

  for (let y = 1; y < hm1; y++) {
    const ry = (y - cy) * invSc;
    const dRow = y * w;
    for (let x = 1; x < wm1; x++) {
      const rx = (x - cx) * invSc;
      let ix = rx;
      let iy = ry;
      if (qt === 1) { const tmp = ix; ix = iy; iy = -tmp; }
      else if (qt === 2) { ix = -ix; iy = -iy; }
      else if (qt === 3) { const tmp = ix; ix = -iy; iy = tmp; }
      if (mirrorX) ix = -ix;
      if (mirrorY) iy = -iy;

      const sx = Math.round(cx + ix);
      const sy = Math.round(cy + iy);
      if (sx < 1 || sy < 1 || sx >= wm1 || sy >= hm1) continue;
      const si = sy * w + sx;
      const di = dRow + x;

      if (hasLv) {
        const rawLv = sLevel[si];
        if (rawLv > 0) {
          let lv = rawLv + lvBoost;
          if (lv < 1) lv = 1;
          else if (lv > 6) lv = 6;
          if (lv > dLevel[di]) {
            dLevel[di] = lv;
            dTint[di] = activeTint;
            dZone[di] = sZone[si];
            if (srcHasFlow) {
              let fx = sFlowX[si];
              let fy = sFlowY[si];
              if (fx || fy) {
                if (mirrorX) fx = -fx;
                if (mirrorY) fy = -fy;
                if (qt === 1) { const tmp = fx; fx = -fy; fy = tmp; }
                else if (qt === 2) { fx = -fx; fy = -fy; }
                else if (qt === 3) { const tmp = fx; fx = fy; fy = -tmp; }
                dFlowX[di] = fx;
                dFlowY[di] = fy;
                if (y < fMinY) fMinY = y;
                if (y > fMaxY) fMaxY = y;
              }
            }
          }
        }
      }

      if (hasLt && sy >= src._lMinY && sy <= src._lMaxY) {
        const sl = sLight[si];
        if (sl > 0.04) {
          if (sl > dLight[di] * 0.5) dLightTint[di] = sLightTint[si];
          dLight[di] += sl;
          if (y < lMinY) lMinY = y;
          if (y > lMaxY) lMaxY = y;
        }
      }
    }
  }

  if (fMaxY >= fMinY) {
    if (fMinY < dst._fMinY) dst._fMinY = fMinY;
    if (fMaxY > dst._fMaxY) dst._fMaxY = fMaxY;
  }
  if (lMaxY >= lMinY) {
    if (lMinY < dst._lMinY) dst._lMinY = lMinY;
    if (lMaxY > dst._lMaxY) dst._lMaxY = lMaxY;
  }
}

// @section make_asset_search_blob | 为资产元数据预构建小写全文检索串
export function makeAssetSearchBlob(meta) {
  const parts = [
    meta.id || "",
    meta.type || "",
    meta.name || "",
    meta.description || "",
    meta.family || "",
    meta.baseId || ""
  ];
  if (Array.isArray(meta.tags)) {
    for (let i = 0; i < meta.tags.length; i++) parts.push(meta.tags[i]);
  }
  return parts.join(" ").toLowerCase();
}

// @section count_family_facets | 统计元数据集合按族分组的分面计数
export function countFamilyFacets(metas) {
  const families = Object.create(null);
  let curatedCount = 0;
  for (let i = 0; i < metas.length; i++) {
    const m = metas[i];
    const fam = m.family || m.baseId || "other";
    families[fam] = (families[fam] || 0) + 1;
    if (m.curated) curatedCount++;
  }
  return { families, curatedCount, totalCount: metas.length };
}

// @section filter_and_paginate_metas | 对资产元数据执行多词搜索、分面过滤与分页切片
export function filterAndPaginateMetas(metas, blobs, opts = {}) {
  const rawQ = typeof opts.q === "string" ? opts.q : (typeof opts.search === "string" ? opts.search : "");
  const tokens = rawQ.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const familyFilter = Array.isArray(opts.family)
    ? new Set(opts.family.filter(Boolean))
    : (typeof opts.family === "string" && opts.family.trim() ? new Set([opts.family.trim()]) : null);
  const baseIdFilter = typeof opts.baseId === "string" && opts.baseId.trim() ? opts.baseId.trim() : null;
  const curatedFilter = typeof opts.curated === "boolean" ? opts.curated : null;
  const tagFilters = Array.isArray(opts.tags)
    ? opts.tags.filter(Boolean).map(t => String(t).toLowerCase())
    : (typeof opts.tag === "string" && opts.tag.trim() ? [opts.tag.trim().toLowerCase()] : []);

  const matched = [];
  const families = Object.create(null);
  let curatedCount = 0;

  for (let i = 0; i < metas.length; i++) {
    const m = metas[i];
    if (familyFilter && !familyFilter.has(m.family)) continue;
    if (baseIdFilter && m.baseId !== baseIdFilter) continue;
    if (curatedFilter !== null && Boolean(m.curated) !== curatedFilter) continue;
    if (tagFilters.length > 0) {
      const mTags = Array.isArray(m.tags) ? m.tags : [];
      let allTags = true;
      for (let ti = 0; ti < tagFilters.length; ti++) {
        const want = tagFilters[ti];
        let found = false;
        for (let k = 0; k < mTags.length; k++) {
          if (String(mTags[k]).toLowerCase() === want) { found = true; break; }
        }
        if (!found) { allTags = false; break; }
      }
      if (!allTags) continue;
    }
    if (tokens.length > 0) {
      const blob = blobs[i];
      let allTokens = true;
      for (let ti = 0; ti < tokens.length; ti++) {
        if (!blob.includes(tokens[ti])) { allTokens = false; break; }
      }
      if (!allTokens) continue;
    }
    matched.push(m);
    const fam = m.family || m.baseId || "other";
    families[fam] = (families[fam] || 0) + 1;
    if (m.curated) curatedCount++;
  }

  const total = matched.length;
  const rawOffset = typeof opts.offset === "number"
    ? (Number.isFinite(opts.offset) ? Math.floor(opts.offset) : (opts.offset > 0 ? total : 0))
    : 0;
  const offset = clamp(rawOffset, 0, total);
  const rawLimit = Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 60;
  const limit = clamp(rawLimit, 1, 5000);
  const items = matched.slice(offset, offset + limit).map(m => ({
    id: m.id,
    type: m.type,
    name: m.name,
    description: m.description,
    family: m.family,
    baseId: m.baseId,
    curated: Boolean(m.curated),
    tags: Array.isArray(m.tags) ? m.tags.slice() : []
  }));

  return {
    total,
    offset,
    limit,
    items,
    facets: {
      families,
      curatedCount,
      totalCount: total
    }
  };
}
