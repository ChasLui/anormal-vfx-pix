/**
 * Deterministic 7-step Pixel VFX Palette Derivation Engine (browser-safe, zero node:*).
 * Applies hue shift, saturation scaling, warm/cool temperature shift, contrast pivot,
 * inversion, and Rec.709 luminance monotonicity enforcement.
 */
import { clamp, rgbToHex } from "./math.js";

const DEFAULT_MONO_HEX = ["#0d0f14", "#2a2f3a", "#4a5262", "#737d90", "#a3acbd", "#d4d9e3", "#ffffff"];

export const PALETTE_DERIVE_PRESETS = Object.freeze({
  shift_warm: Object.freeze({ hueShift: -18, saturation: 1.12, temperature: 0.35, contrast: 1.05, invert: false }),
  shift_cool: Object.freeze({ hueShift: 22, saturation: 1.08, temperature: -0.35, contrast: 1.05, invert: false }),
  high_contrast: Object.freeze({ hueShift: 0, saturation: 1.18, temperature: 0, contrast: 1.35, invert: false }),
  negative: Object.freeze({ hueShift: 180, saturation: 1.0, temperature: 0, contrast: 1.0, invert: true }),
  cyber_shift: Object.freeze({ hueShift: 115, saturation: 1.32, temperature: -0.18, contrast: 1.18, invert: false }),
  golden_hour: Object.freeze({ hueShift: -28, saturation: 1.22, temperature: 0.48, contrast: 1.12, invert: false })
});

// @section parse_color_entry | 解析单条十六进制或数组色值为整型 RGB 三元组
function parseColorEntry(entry) {
  if (Array.isArray(entry) && entry.length >= 3) {
    return [
      clamp(Math.round(Number.isFinite(entry[0]) ? entry[0] : 0), 0, 255),
      clamp(Math.round(Number.isFinite(entry[1]) ? entry[1] : 0), 0, 255),
      clamp(Math.round(Number.isFinite(entry[2]) ? entry[2] : 0), 0, 255)
    ];
  }
  if (typeof entry === "string") {
    const clean = entry.trim().replace(/^#/, "");
    if (/^[0-9a-fA-F]{6}$/.test(clean)) {
      return [
        parseInt(clean.slice(0, 2), 16),
        parseInt(clean.slice(2, 4), 16),
        parseInt(clean.slice(4, 6), 16)
      ];
    }
    if (/^[0-9a-fA-F]{3}$/.test(clean)) {
      return [
        parseInt(clean[0] + clean[0], 16),
        parseInt(clean[1] + clean[1], 16),
        parseInt(clean[2] + clean[2], 16)
      ];
    }
  }
  return [0, 0, 0];
}

// @section hex_list_to_rgb | 批量将十六进制色值列表转换为 RGB 三元组数组
export function hexListToRgb(colors) {
  if (!Array.isArray(colors)) return [];
  return colors.map(parseColorEntry);
}

// @section rec709_luma | 计算 Rec.709 感知亮度值
function rec709Luma(r, g, b) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// @section rgb_to_hsl_norm | 将 0..255 RGB 转换为归一化 HSL 分量
function rgbToHslNorm(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) * 0.5;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
  else if (max === gn) h = ((bn - rn) / d + 2) * 60;
  else h = ((rn - gn) / d + 4) * 60;
  return [h, s, l];
}

// @section hsl_norm_to_rgb | 将归一化 HSL 分量转换回 0..255 RGB
function hslNormToRgb(h, s, l) {
  const hn = ((h % 360) + 360) % 360;
  const sn = clamp(s, 0, 1);
  const ln = clamp(l, 0, 1);
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const x = c * (1 - Math.abs(((hn / 60) % 2) - 1));
  const m = ln - c * 0.5;
  let r = 0, g = 0, b = 0;
  if (hn < 60) [r, g, b] = [c, x, 0];
  else if (hn < 120) [r, g, b] = [x, c, 0];
  else if (hn < 180) [r, g, b] = [0, c, x];
  else if (hn < 240) [r, g, b] = [0, x, c];
  else if (hn < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

// @section fnv1a_hash_hex6 | 对字符串计算确定性 FNV-1a 六位十六进制摘要
function fnv1aHashHex6(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0").slice(0, 6);
}

// @section resolve_derive_options | 合并预设参数与显式覆盖项为有效派生配置
function resolveDeriveOptions(opts = {}) {
  const src = opts && typeof opts === "object" ? opts : {};
  const presetKey = typeof src.preset === "string" && Object.prototype.hasOwnProperty.call(PALETTE_DERIVE_PRESETS, src.preset)
    ? src.preset
    : null;
  const p = presetKey ? PALETTE_DERIVE_PRESETS[presetKey] : null;
  const rawHue = Number.isFinite(src.hueShift) ? src.hueShift : 0;
  const rawSat = Number.isFinite(src.saturation) ? src.saturation : (Number.isFinite(src.satScale) ? src.satScale : 1);
  const rawTemp = Number.isFinite(src.temperature) ? src.temperature : 0;
  const rawContrast = Number.isFinite(src.contrast) ? src.contrast : 1;
  const rawLight = Number.isFinite(src.lightShift) ? src.lightShift : 0;
  return {
    preset: presetKey,
    hueShift: (p ? p.hueShift : 0) + rawHue,
    saturation: clamp((p ? p.saturation : 1) * rawSat, 0, 4),
    temperature: clamp((p ? p.temperature : 0) + rawTemp, -1, 1),
    contrast: clamp((p ? p.contrast : 1) * rawContrast, 0.1, 4),
    lightShift: clamp(rawLight, -1, 1),
    invert: src.invert !== undefined ? Boolean(src.invert) : Boolean(p?.invert),
    monotonic: src.monotonic !== undefined ? Boolean(src.monotonic) : true
  };
}

// @section derive_palette_colors | 按色相饱和度色温对比度确定性派生七阶色板
export function derivePaletteColors(colors, opts = {}) {
  const eff = resolveDeriveOptions(opts);
  const rawRgb = Array.isArray(colors) && colors.length > 0 ? hexListToRgb(colors) : hexListToRgb(DEFAULT_MONO_HEX);

  // @section derive_palette_colors:normalize_seven | 归一化采样输入色阶为固定七阶
  const rgbs = new Array(7);
  const srcLen = rawRgb.length;
  for (let i = 0; i < 7; i++) {
    const idx = srcLen === 7 ? i : Math.min(srcLen - 1, Math.round((i * (srcLen - 1)) / 6));
    const c = rawRgb[idx];
    rgbs[i] = [c[0], c[1], c[2]];
  }

  // @section derive_palette_colors:transform_channels | 依次施加色相饱和度色温对比度与反相变换
  const needHsl = eff.hueShift !== 0 || eff.saturation !== 1 || eff.lightShift !== 0;
  for (let i = 0; i < 7; i++) {
    let [r, g, b] = rgbs[i];
    if (needHsl) {
      const [h, s, l] = rgbToHslNorm(r, g, b);
      const nh = h + eff.hueShift;
      const ns = clamp(s * eff.saturation, 0, 1);
      const nl = clamp(l + eff.lightShift, 0, 1);
      [r, g, b] = hslNormToRgb(nh, ns, nl);
    }
    if (eff.temperature !== 0) {
      r = clamp(r + eff.temperature * 38, 0, 255);
      g = clamp(g + eff.temperature * 10, 0, 255);
      b = clamp(b - eff.temperature * 38, 0, 255);
    }
    if (eff.contrast !== 1) {
      r = clamp((r - 127.5) * eff.contrast + 127.5, 0, 255);
      g = clamp((g - 127.5) * eff.contrast + 127.5, 0, 255);
      b = clamp((b - 127.5) * eff.contrast + 127.5, 0, 255);
    }
    if (eff.invert) {
      r = 255 - r;
      g = 255 - g;
      b = 255 - b;
    }
    rgbs[i] = [
      clamp(Math.round(r), 0, 255),
      clamp(Math.round(g), 0, 255),
      clamp(Math.round(b), 0, 255)
    ];
  }

  // @section derive_palette_colors:enforce_monotonic | 非反相模式下保障 Rec.709 亮度单调递增
  if (!eff.invert && eff.monotonic) {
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
  }

  return rgbs.map(rgb => rgbToHex(rgb).toLowerCase());
}

// @section trim_underscores | 以线性复杂度裁剪字符串首尾下划线
function trimUnderscores(str) {
  let start = 0;
  let end = str.length;
  while (start < end && str.charCodeAt(start) === 95) start++;
  while (end > start && str.charCodeAt(end - 1) === 95) end--;
  return str.slice(start, end);
}

// @section build_derived_palette | 构造带确定性标识与七阶 RGB 的派生色板资产
export function buildDerivedPalette(basePalette, opts = {}, meta = {}) {
  const isArr = Array.isArray(basePalette);
  const rawBaseId = !isArr && typeof basePalette?.id === "string" && basePalette.id.trim()
    ? basePalette.id.trim()
    : "custom";
  const safeBaseId = trimUnderscores(rawBaseId.toLowerCase().replace(/[^a-z0-9_]+/g, "_")) || "pal";
  const baseName = !isArr && typeof basePalette?.name === "string" && basePalette.name.trim()
    ? basePalette.name.trim()
    : rawBaseId;
  const baseColors = isArr
    ? basePalette
    : (Array.isArray(basePalette?.colors)
      ? basePalette.colors
      : (Array.isArray(basePalette?.palette)
        ? basePalette.palette
        : (Array.isArray(basePalette?.rgb) ? basePalette.rgb : DEFAULT_MONO_HEX)));

  const colors = derivePaletteColors(baseColors, opts);
  const rgb = hexListToRgb(colors);
  const eff = resolveDeriveOptions(opts);
  const sig = `${safeBaseId}|${colors.join(",")}|${eff.preset || ""}|${eff.hueShift}|${eff.saturation}|${eff.temperature}|${eff.contrast}|${eff.lightShift}|${eff.invert ? 1 : 0}|${eff.monotonic ? 1 : 0}`;
  const id = typeof meta?.id === "string" && meta.id.trim()
    ? meta.id.trim()
    : `drv_${safeBaseId}_${fnv1aHashHex6(sig)}`;
  const name = typeof meta?.name === "string" && meta.name.trim()
    ? meta.name.trim()
    : `${baseName}（派生）`;
  const description = typeof meta?.description === "string" && meta.description.trim()
    ? meta.description.trim()
    : (eff.preset ? `由 ${baseName} 按 ${eff.preset} 预设派生` : `由 ${baseName} 程序化派生`);

  return {
    id,
    type: "palette",
    name,
    description,
    colors,
    rgb
  };
}
