/**
 * Zero-dependency browser-safe sprite sheet packer & 5-engine atlas exporters:
 * Aseprite JSON, Godot 4 SpriteFrames (.tres), Phaser 3 MultiAtlas JSON,
 * Unity Sprite Sheet JSON (bottom-left Y origin), and pixel-art CSS @keyframes.
 */

const VALID_ENGINE_FORMATS = new Set(["aseprite", "godot", "phaser", "unity", "css"]);

const ANCHOR_TYPE_BASE = {
  center: { x: 0.5, y: 0.5 },
  weapon: { x: 0.5, y: 0.5 },
  caster: { x: 0.5, y: 0.5 },
  target: { x: 0.5, y: 0.5 },
  body: { x: 0.5, y: 0.5 },
  ground: { x: 0.5, y: 0.85 },
  caster_to_target: { x: 0.15, y: 0.5 }
};

// @section pad_frame_index | 将帧索引格式化为四位补零字符串
function padFrameIndex(index) {
  const s = String(index);
  return s.length >= 4 ? s : "0".repeat(4 - s.length) + s;
}

// @section sanitize_ident | 清理名称中的非法字符生成安全标识符
function sanitizeIdent(raw, fallback = "vfx") {
  const replaced = String(raw || fallback).trim().replace(/[^a-zA-Z0-9_-]+/g, "_");
  let start = 0;
  let end = replaced.length;
  while (start < end && replaced.charCodeAt(start) === 95) start++;
  while (end > start && replaced.charCodeAt(end - 1) === 95) end--;
  return replaced.slice(start, end) || fallback;
}

// @section escape_string_lit | 转义字符串中的反斜杠与双引号用于文本清单
function escapeStringLit(raw) {
  return String(raw).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ");
}

// @section unscaled_source_size | 计算图集打包前的逻辑画布尺寸用于锚点换算
function resolveAnchorSourceSize(packed) {
  const raw = packed?.sourceSize || packed?.frames?.[0]?.sourceSize || null;
  if (!raw) return null;
  const sc = Number.isFinite(packed?.scale) && packed.scale > 0 ? packed.scale : 1;
  const w = Number.isFinite(raw.w) && raw.w > 0 ? raw.w / sc : 128;
  const h = Number.isFinite(raw.h) && raw.h > 0 ? raw.h / sc : 128;
  return { w, h };
}

// @section normalize_anchor | 规范化归一化锚点或工程锚点对象为合法二维坐标
export function normalizeAnchor(anchor, sourceSize = null) {
  if (!anchor || typeof anchor !== "object") {
    return { x: 0.5, y: 0.5 };
  }
  if (Number.isFinite(anchor.x) && Number.isFinite(anchor.y)) {
    return { x: Number(anchor.x), y: Number(anchor.y) };
  }
  if (typeof anchor.type === "string" && Object.prototype.hasOwnProperty.call(ANCHOR_TYPE_BASE, anchor.type)) {
    const base = ANCHOR_TYPE_BASE[anchor.type];
    const w = Number.isFinite(sourceSize?.w) && sourceSize.w > 0
      ? sourceSize.w
      : (Number.isFinite(sourceSize?.width) && sourceSize.width > 0 ? sourceSize.width : 128);
    const h = Number.isFinite(sourceSize?.h) && sourceSize.h > 0
      ? sourceSize.h
      : (Number.isFinite(sourceSize?.height) && sourceSize.height > 0 ? sourceSize.height : 128);
    const dx = Array.isArray(anchor.offset) && Number.isFinite(anchor.offset[0]) ? anchor.offset[0] : 0;
    const dy = Array.isArray(anchor.offset) && Number.isFinite(anchor.offset[1]) ? anchor.offset[1] : 0;
    const x = Math.max(0, Math.min(1, base.x + dx / w));
    const y = Math.max(0, Math.min(1, base.y + dy / h));
    return {
      x: Number(x.toFixed(6)),
      y: Number(y.toFixed(6))
    };
  }
  return { x: 0.5, y: 0.5 };
}

// @section normalize_events | 规范化可选视觉音频打击帧事件列表
function normalizeEvents(events) {
  if (!Array.isArray(events)) return [];
  const out = [];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev && typeof ev === "object") {
      out.push({ ...ev });
    }
  }
  return out;
}

// @section validate_packed | 校验雪碧图打包结构对象合法性
function validatePacked(packed) {
  if (!packed || typeof packed !== "object" || !Array.isArray(packed.frames) || packed.frames.length === 0) {
    throw new TypeError("packed must be a valid packSpriteSheet() result with non-empty frames");
  }
  if (!Number.isInteger(packed.sheetWidth) || packed.sheetWidth <= 0 || !Number.isInteger(packed.sheetHeight) || packed.sheetHeight <= 0) {
    throw new RangeError(`Invalid packed sheet dimensions: ${packed.sheetWidth}x${packed.sheetHeight}`);
  }
  return packed;
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

// @section find_alpha_bounds | 扫描单帧非零透明通道像素的紧致包围盒（32 位快路径）
function findAlphaBounds(rgba, width, height) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  if (IS_LITTLE_ENDIAN && (rgba.byteOffset & 3) === 0) {
    const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height);
    for (let y = 0; y < height; y++) {
      const row = y * width;
      let x = 0;
      const lim4 = width & ~3;
      let rowHas = false;
      while (x < lim4) {
        if ((u32[row + x] | u32[row + x + 1] | u32[row + x + 2] | u32[row + x + 3]) === 0) {
          x += 4;
          continue;
        }
        for (let k = 0; k < 4; k++, x++) {
          if ((u32[row + x] >>> 24) > 0) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            rowHas = true;
          }
        }
      }
      for (; x < width; x++) {
        if ((u32[row + x] >>> 24) > 0) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          rowHas = true;
        }
      }
      if (rowHas) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (maxX < minX) return null;
    return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
  }
  for (let y = 0; y < height; y++) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x++) {
      if (rgba[rowOff + (x << 2) + 3] > 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

// @section blit_region_scaled | 将单帧裁切区域按行拷贝或 32 位最近邻放大写入图集
function blitRegionScaled(dst, sheetWidth, dstX, dstY, src, srcW, cropX, cropY, cropW, cropH, scale) {
  const dstStride = sheetWidth * 4;
  const srcStride = srcW * 4;
  if (scale === 1) {
    const rowBytes = cropW * 4;
    if (cropX === 0 && dstX === 0 && cropW === srcW && sheetWidth === srcW) {
      dst.set(src.subarray(cropY * srcStride, (cropY + cropH) * srcStride), dstY * dstStride);
      return;
    }
    let sOff = cropY * srcStride + cropX * 4;
    let dOff = dstY * dstStride + dstX * 4;
    for (let y = 0; y < cropH; y++, sOff += srcStride, dOff += dstStride) {
      dst.set(src.subarray(sOff, sOff + rowBytes), dOff);
    }
    return;
  }
  if (IS_LITTLE_ENDIAN && (dst.byteOffset & 3) === 0 && (src.byteOffset & 3) === 0) {
    const dst32 = new Uint32Array(dst.buffer, dst.byteOffset, dst.byteLength >>> 2);
    const src32 = new Uint32Array(src.buffer, src.byteOffset, src.byteLength >>> 2);
    const spanPx = cropW * scale;
    for (let y = 0; y < cropH; y++) {
      const sRow = (cropY + y) * srcW + cropX;
      const dRowBase = (dstY + y * scale) * sheetWidth + dstX;
      let di = dRowBase;
      for (let x = 0; x < cropW; x++) {
        const px = src32[sRow + x];
        for (let kx = 0; kx < scale; kx++) dst32[di++] = px;
      }
      const firstRow = dst32.subarray(dRowBase, dRowBase + spanPx);
      for (let ky = 1; ky < scale; ky++) {
        dst32.set(firstRow, dRowBase + ky * sheetWidth);
      }
    }
    return;
  }
  for (let y = 0; y < cropH; y++) {
    const sy = cropY + y;
    const sRow = sy * srcStride;
    const dRowBase = (dstY + y * scale) * dstStride + dstX * 4;
    for (let x = 0; x < cropW; x++) {
      const si = sRow + ((cropX + x) << 2);
      const r = src[si];
      const g = src[si + 1];
      const b = src[si + 2];
      const a = src[si + 3];
      let di = dRowBase + x * scale * 4;
      for (let kx = 0; kx < scale; kx++, di += 4) {
        dst[di] = r;
        dst[di + 1] = g;
        dst[di + 2] = b;
        dst[di + 3] = a;
      }
    }
    if (scale > 1) {
      const spanBytes = cropW * scale * 4;
      const firstRow = dst.subarray(dRowBase, dRowBase + spanBytes);
      for (let ky = 1; ky < scale; ky++) {
        dst.set(firstRow, dRowBase + ky * dstStride);
      }
    }
  }
}

// @section pack_sprite_sheet | 将多帧 RGBA 序列按网格与可选透明裁切打包为图集
export function packSpriteSheet(
  framesRgba,
  width,
  height,
  { cols = 0, trim = false, padding = 0, scale = 1 } = {}
) {
  if (!Array.isArray(framesRgba) || framesRgba.length === 0) {
    throw new RangeError("framesRgba must be a non-empty array");
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Invalid frame dimensions: ${width}x${height}`);
  }
  if (!Number.isInteger(scale) || scale < 1 || scale > 4) {
    throw new RangeError(`scale must be an integer in 1..4, got ${scale}`);
  }
  if (!Number.isInteger(padding) || padding < 0) {
    throw new RangeError(`padding must be a non-negative integer, got ${padding}`);
  }
  if (!Number.isInteger(cols) || cols < 0) {
    throw new RangeError(`cols must be a non-negative integer, got ${cols}`);
  }

  const N = framesRgba.length;
  const frameBytes = width * height * 4;
  for (let f = 0; f < N; f++) {
    const fr = framesRgba[f];
    if (!ArrayBuffer.isView(fr) || !(fr instanceof Uint8Array || fr instanceof Uint8ClampedArray)) {
      throw new TypeError(`framesRgba[${f}] must be a Uint8Array or Uint8ClampedArray`);
    }
    if (fr.length < frameBytes) {
      throw new RangeError(`framesRgba[${f}] length too small: expected at least ${frameBytes}`);
    }
  }

  const srcW = width * scale;
  const srcH = height * scale;
  const effCols = cols > 0 ? Math.min(cols, N) : Math.ceil(Math.sqrt(N));
  const rows = Math.ceil(N / effCols);

  // @section pack_measure_frames | 计算每帧紧致包围盒并在全空帧保留一像素占位
  const specs = new Array(N);
  for (let f = 0; f < N; f++) {
    if (!trim) {
      specs[f] = {
        empty: false,
        rawX: 0,
        rawY: 0,
        rawW: width,
        rawH: height,
        x: 0,
        y: 0,
        w: srcW,
        h: srcH,
        trimmed: false,
        spriteSourceSize: { x: 0, y: 0, w: srcW, h: srcH },
        sourceSize: { w: srcW, h: srcH }
      };
    } else {
      const box = findAlphaBounds(framesRgba[f], width, height);
      if (!box) {
        specs[f] = {
          empty: true,
          rawX: 0,
          rawY: 0,
          rawW: 0,
          rawH: 0,
          x: 0,
          y: 0,
          w: 1,
          h: 1,
          trimmed: true,
          spriteSourceSize: { x: 0, y: 0, w: 1, h: 1 },
          sourceSize: { w: srcW, h: srcH }
        };
      } else {
        const sx = box.x * scale;
        const sy = box.y * scale;
        const sw = box.w * scale;
        const sh = box.h * scale;
        const isTrimmed = sx !== 0 || sy !== 0 || sw !== srcW || sh !== srcH;
        specs[f] = {
          empty: false,
          rawX: box.x,
          rawY: box.y,
          rawW: box.w,
          rawH: box.h,
          x: 0,
          y: 0,
          w: sw,
          h: sh,
          trimmed: isTrimmed,
          spriteSourceSize: { x: sx, y: sy, w: sw, h: sh },
          sourceSize: { w: srcW, h: srcH }
        };
      }
    }
  }

  // @section pack_layout_rows | 按行列紧凑排布图集坐标并计算总尺寸
  let sheetWidth = 1;
  let sheetHeight = 0;
  for (let r = 0; r < rows; r++) {
    const start = r * effCols;
    const end = Math.min(N, start + effCols);
    let curX = 0;
    let rowH = 1;
    for (let i = start; i < end; i++) {
      const sp = specs[i];
      sp.x = curX;
      sp.y = sheetHeight;
      curX += sp.w + (i + 1 < end ? padding : 0);
      if (sp.h > rowH) rowH = sp.h;
    }
    if (curX > sheetWidth) sheetWidth = curX;
    sheetHeight += rowH + (r + 1 < rows ? padding : 0);
  }
  if (sheetHeight < 1) sheetHeight = 1;

  // @section pack_blit_rgba | 将各帧像素块合成至图集 RGBA 缓冲并输出元数据
  const rgba = new Uint8Array(sheetWidth * sheetHeight * 4);
  const frames = new Array(N);
  for (let f = 0; f < N; f++) {
    const sp = specs[f];
    if (!sp.empty) {
      blitRegionScaled(
        rgba,
        sheetWidth,
        sp.x,
        sp.y,
        framesRgba[f],
        width,
        sp.rawX,
        sp.rawY,
        sp.rawW,
        sp.rawH,
        scale
      );
    }
    frames[f] = {
      index: f,
      x: sp.x,
      y: sp.y,
      w: sp.w,
      h: sp.h,
      trimmed: sp.trimmed,
      spriteSourceSize: { ...sp.spriteSourceSize },
      sourceSize: { ...sp.sourceSize },
      pivot: { x: 0.5, y: 0.5 }
    };
  }

  return {
    rgba,
    sheetWidth,
    sheetHeight,
    cols: effCols,
    rows,
    trimmed: Boolean(trim),
    padding,
    scale,
    sourceSize: { w: srcW, h: srcH },
    frames
  };
}

// @section format_aseprite_json | 生成兼容 Aseprite 标准的 JSON Hash 图集清单
export function formatAsepriteJson(
  packed,
  { imageName = null, fps = 24, name = "vfx", events = [], anchor = null } = {}
) {
  validatePacked(packed);
  const safeName = sanitizeIdent(name, "vfx");
  const img = imageName || `${safeName}.png`;
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 24;
  const duration = Math.max(1, Math.round(1000 / safeFps));
  const normAnchor = normalizeAnchor(anchor, resolveAnchorSourceSize(packed));
  const normEvents = normalizeEvents(events);

  const frames = {};
  for (let i = 0; i < packed.frames.length; i++) {
    const f = packed.frames[i];
    const key = `${safeName}_${padFrameIndex(f.index)}.png`;
    frames[key] = {
      frame: { x: f.x, y: f.y, w: f.w, h: f.h },
      rotated: false,
      trimmed: Boolean(f.trimmed),
      spriteSourceSize: {
        x: f.spriteSourceSize.x,
        y: f.spriteSourceSize.y,
        w: f.spriteSourceSize.w,
        h: f.spriteSourceSize.h
      },
      sourceSize: {
        w: f.sourceSize.w,
        h: f.sourceSize.h
      },
      duration
    };
  }

  return {
    frames,
    meta: {
      app: "Anormal VFX Studio",
      version: "1.0",
      image: img,
      format: "RGBA8888",
      size: { w: packed.sheetWidth, h: packed.sheetHeight },
      scale: "1",
      frameTags: [
        {
          name: safeName,
          from: 0,
          to: packed.frames.length - 1,
          direction: "forward"
        }
      ],
      layers: [
        { name: "vfx", opacity: 255, blendMode: "normal" }
      ],
      slices: [],
      anchor: normAnchor,
      vfxEvents: normEvents
    }
  };
}

// @section format_godot_tres | 生成 Godot 4 SpriteFrames 资源文件文本
export function formatGodotTres(
  packed,
  {
    imageName = null,
    fps = 24,
    name = "vfx",
    loop = true,
    resourcePath = null,
    events = [],
    anchor = null
  } = {}
) {
  validatePacked(packed);
  const safeName = sanitizeIdent(name, "vfx");
  const img = imageName || `${safeName}.png`;
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 24;
  const texPath = resourcePath || `res://${img}`;
  const normAnchor = normalizeAnchor(anchor, resolveAnchorSourceSize(packed));
  const normEvents = normalizeEvents(events);
  const loadSteps = packed.frames.length + 2;

  const lines = [];
  lines.push(`[gd_resource type="SpriteFrames" load_steps=${loadSteps} format=3]`);
  lines.push("");
  lines.push(`[ext_resource type="Texture2D" path="${escapeStringLit(texPath)}" id="1_sheet"]`);
  lines.push("");

  // @section godot_atlas_textures | 为每一帧生成含 region 与 margin 的 AtlasTexture 子资源
  const frameEntries = [];
  for (let i = 0; i < packed.frames.length; i++) {
    const f = packed.frames[i];
    const subId = `AtlasTexture_${padFrameIndex(f.index)}`;
    const marginX = f.spriteSourceSize.x;
    const marginY = f.spriteSourceSize.y;
    const marginW = Math.max(0, f.sourceSize.w - f.spriteSourceSize.w);
    const marginH = Math.max(0, f.sourceSize.h - f.spriteSourceSize.h);
    lines.push(`[sub_resource type="AtlasTexture" id="${subId}"]`);
    lines.push('atlas = ExtResource("1_sheet")');
    lines.push(`region = Rect2(${f.x}, ${f.y}, ${f.w}, ${f.h})`);
    lines.push(`margin = Rect2(${marginX}, ${marginY}, ${marginW}, ${marginH})`);
    lines.push("");
    frameEntries.push(`{\n"duration": 1.0,\n"texture": SubResource("${subId}")\n}`);
  }

  lines.push("[resource]");
  lines.push("animations = [{");
  lines.push(`"frames": [${frameEntries.join(", ")}],`);
  lines.push(`"loop": ${loop ? "true" : "false"},`);
  lines.push(`"name": &"${escapeStringLit(safeName)}",`);
  lines.push(`"speed": ${Number.isInteger(safeFps) ? `${safeFps}.0` : safeFps}`);
  lines.push("}]");
  lines.push(`metadata/vfx_anchor = Vector2(${normAnchor.x}, ${normAnchor.y})`);
  if (normEvents.length > 0) {
    lines.push(`metadata/vfx_events = ${JSON.stringify(normEvents)}`);
  }
  return lines.join("\n") + "\n";
}

// @section format_phaser_atlas | 生成 Phaser 3 MultiAtlas 标准 JSON 清单
export function formatPhaserAtlas(
  packed,
  { imageName = null, fps = 24, name = "vfx", events = [], anchor = null } = {}
) {
  validatePacked(packed);
  const safeName = sanitizeIdent(name, "vfx");
  const img = imageName || `${safeName}.png`;
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 24;
  const normAnchor = normalizeAnchor(anchor, resolveAnchorSourceSize(packed));
  const normEvents = normalizeEvents(events);

  const frames = packed.frames.map(f => ({
    filename: `${safeName}_${padFrameIndex(f.index)}`,
    rotated: false,
    trimmed: Boolean(f.trimmed),
    sourceSize: { w: f.sourceSize.w, h: f.sourceSize.h },
    spriteSourceSize: {
      x: f.spriteSourceSize.x,
      y: f.spriteSourceSize.y,
      w: f.spriteSourceSize.w,
      h: f.spriteSourceSize.h
    },
    frame: { x: f.x, y: f.y, w: f.w, h: f.h },
    anchor: { x: normAnchor.x, y: normAnchor.y }
  }));

  return {
    textures: [
      {
        image: img,
        format: "RGBA8888",
        size: { w: packed.sheetWidth, h: packed.sheetHeight },
        scale: 1,
        frames
      }
    ],
    meta: {
      app: "Anormal VFX Studio",
      version: "1.0",
      name: safeName,
      fps: safeFps,
      anchor: normAnchor,
      vfxEvents: normEvents
    }
  };
}

// @section format_unity_atlas | 生成左下角原点坐标系的 Unity 雪碧图元数据
export function formatUnityAtlas(
  packed,
  {
    imageName = null,
    fps = 24,
    name = "vfx",
    pixelsPerUnit = 32,
    events = [],
    anchor = null
  } = {}
) {
  validatePacked(packed);
  const safeName = sanitizeIdent(name, "vfx");
  const img = imageName || `${safeName}.png`;
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 24;
  const ppu = Number.isFinite(pixelsPerUnit) && pixelsPerUnit > 0 ? pixelsPerUnit : 32;
  const normAnchor = normalizeAnchor(anchor, resolveAnchorSourceSize(packed));
  const normEvents = normalizeEvents(events);
  const firstSrc = packed.frames[0].sourceSize;

  const sprites = packed.frames.map(f => {
    const unityY = packed.sheetHeight - f.y - f.h;
    const anchorPxX = normAnchor.x * f.sourceSize.w;
    const anchorPxY = normAnchor.y * f.sourceSize.h;
    const relX = anchorPxX - f.spriteSourceSize.x;
    const relY = anchorPxY - f.spriteSourceSize.y;
    const pivotX = Number((relX / Math.max(1, f.w)).toFixed(6));
    const pivotY = Number(((f.h - relY) / Math.max(1, f.h)).toFixed(6));
    return {
      name: `${safeName}_${padFrameIndex(f.index)}`,
      index: f.index,
      rect: {
        x: f.x,
        y: unityY,
        width: f.w,
        height: f.h
      },
      pivot: { x: pivotX, y: pivotY },
      border: { left: 0, bottom: 0, right: 0, top: 0 },
      trimmed: Boolean(f.trimmed),
      spriteSourceSize: {
        x: f.spriteSourceSize.x,
        y: f.spriteSourceSize.y,
        w: f.spriteSourceSize.w,
        h: f.spriteSourceSize.h
      },
      sourceSize: {
        w: f.sourceSize.w,
        h: f.sourceSize.h
      }
    };
  });

  return {
    format: "unity-sprite-sheet/1",
    image: img,
    name: safeName,
    fps: safeFps,
    pixelsPerUnit: ppu,
    textureSize: { width: packed.sheetWidth, height: packed.sheetHeight },
    sourceSize: { width: firstSrc.w, height: firstSrc.h },
    anchor: normAnchor,
    sprites,
    events: normEvents
  };
}

// @section format_css_keyframes | 生成像素风即插即用 CSS 动画与关键帧代码
export function formatCssKeyframes(
  packed,
  {
    imageName = null,
    fps = 24,
    name = "vfx",
    className = null,
    loop = true,
    events = [],
    anchor = null
  } = {}
) {
  validatePacked(packed);
  const safeName = sanitizeIdent(name, "vfx");
  const img = imageName || `${safeName}.png`;
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 24;
  const cls = sanitizeIdent(className || `vfx-${safeName}`, "vfx-sprite").replace(/_/g, "-");
  const animName = `${cls}-frames`;
  const N = packed.frames.length;
  const durationSec = Number((N / safeFps).toFixed(4));
  const iter = loop ? "infinite" : "1 forwards";
  const srcW = packed.frames[0].sourceSize.w;
  const srcH = packed.frames[0].sourceSize.h;
  const anyTrimmed = Boolean(packed.trimmed) || packed.frames.some(f => f.trimmed);
  const normAnchor = normalizeAnchor(anchor, resolveAnchorSourceSize(packed));
  const normEvents = normalizeEvents(events);
  const isSimpleStrip = Boolean(loop) && N > 1 && !anyTrimmed && packed.rows === 1 && (packed.padding || 0) === 0;

  const lines = [];
  lines.push(`/* Anormal VFX Studio CSS Sprite: ${safeName} (${N} frames @ ${safeFps}fps) */`);
  if (normEvents.length > 0) {
    lines.push(`/* vfx-events: ${JSON.stringify(normEvents)} */`);
  }

  // @section css_untrimmed_steps | 未裁切单行条带输出极简 steps 动画
  if (isSimpleStrip) {
    lines.push(`.${cls} {`);
    lines.push(`  display: inline-block;`);
    lines.push(`  width: ${srcW}px;`);
    lines.push(`  height: ${srcH}px;`);
    lines.push(`  background-image: url("${escapeStringLit(img)}");`);
    lines.push(`  background-repeat: no-repeat;`);
    lines.push(`  background-size: ${packed.sheetWidth}px ${packed.sheetHeight}px;`);
    lines.push(`  transform-origin: ${Number((normAnchor.x * 100).toFixed(2))}% ${Number((normAnchor.y * 100).toFixed(2))}%;`);
    lines.push(`  image-rendering: pixelated;`);
    lines.push(`  animation: ${animName} ${durationSec}s steps(${N}) ${iter};`);
    lines.push("}");
    lines.push("");
    lines.push(`@keyframes ${animName} {`);
    lines.push("  from { background-position: 0px 0px; }");
    lines.push(`  to { background-position: -${packed.sheetWidth}px 0px; }`);
    lines.push("}");
    return lines.join("\n") + "\n";
  }

  // @section css_untrimmed_grid | 未裁切多行网格输出离散关键帧定位
  if (!anyTrimmed) {
    lines.push(`.${cls} {`);
    lines.push(`  display: inline-block;`);
    lines.push(`  width: ${srcW}px;`);
    lines.push(`  height: ${srcH}px;`);
    lines.push(`  background-image: url("${escapeStringLit(img)}");`);
    lines.push(`  background-repeat: no-repeat;`);
    lines.push(`  background-size: ${packed.sheetWidth}px ${packed.sheetHeight}px;`);
    lines.push(`  transform-origin: ${Number((normAnchor.x * 100).toFixed(2))}% ${Number((normAnchor.y * 100).toFixed(2))}%;`);
    lines.push(`  image-rendering: pixelated;`);
    lines.push(`  animation: ${animName} ${durationSec}s steps(1, end) ${iter};`);
    lines.push("}");
    lines.push("");
    lines.push(`@keyframes ${animName} {`);
    for (let i = 0; i < N; i++) {
      const f = packed.frames[i];
      const pct = Number(((i / N) * 100).toFixed(4));
      lines.push(`  ${pct}% { background-position: -${f.x}px -${f.y}px; }`);
    }
    const last = packed.frames[N - 1];
    lines.push(`  100% { background-position: -${last.x}px -${last.y}px; }`);
    lines.push("}");
    return lines.join("\n") + "\n";
  }

  // @section css_trimmed_keyframes | 透明裁切图集输出伪元素精准偏移与尺寸关键帧
  lines.push(`.${cls} {`);
  lines.push(`  position: relative;`);
  lines.push(`  display: inline-block;`);
  lines.push(`  width: ${srcW}px;`);
  lines.push(`  height: ${srcH}px;`);
  lines.push(`  transform-origin: ${Number((normAnchor.x * 100).toFixed(2))}% ${Number((normAnchor.y * 100).toFixed(2))}%;`);
  lines.push("}");
  lines.push("");
  lines.push(`.${cls}::before {`);
  lines.push('  content: "";');
  lines.push("  position: absolute;");
  lines.push("  left: 0px;");
  lines.push("  top: 0px;");
  lines.push(`  background-image: url("${escapeStringLit(img)}");`);
  lines.push("  background-repeat: no-repeat;");
  lines.push(`  background-size: ${packed.sheetWidth}px ${packed.sheetHeight}px;`);
  lines.push("  image-rendering: pixelated;");
  lines.push(`  animation: ${animName} ${durationSec}s steps(1, end) ${iter};`);
  lines.push("}");
  lines.push("");
  lines.push(`@keyframes ${animName} {`);
  for (let i = 0; i < N; i++) {
    const f = packed.frames[i];
    const pct = Number(((i / N) * 100).toFixed(4));
    lines.push(
      `  ${pct}% { left: ${f.spriteSourceSize.x}px; top: ${f.spriteSourceSize.y}px; width: ${f.w}px; height: ${f.h}px; background-position: -${f.x}px -${f.y}px; }`
    );
  }
  const last = packed.frames[N - 1];
  lines.push(
    `  100% { left: ${last.spriteSourceSize.x}px; top: ${last.spriteSourceSize.y}px; width: ${last.w}px; height: ${last.h}px; background-position: -${last.x}px -${last.y}px; }`
  );
  lines.push("}");
  return lines.join("\n") + "\n";
}

// @section build_engine_exports | 按所选引擎格式列表批量生成完整导出产物
export function buildEngineExports(
  packed,
  {
    formats = ["aseprite"],
    imageName = null,
    fps = 24,
    name = "vfx",
    loop = true,
    pixelsPerUnit = 32,
    resourcePath = null,
    className = null,
    events = [],
    anchor = null
  } = {}
) {
  validatePacked(packed);
  if (!Array.isArray(formats)) {
    throw new TypeError("formats must be an array of engine format names");
  }
  const list = formats.includes("all")
    ? ["aseprite", "godot", "phaser", "unity", "css"]
    : formats;

  const out = {};
  for (let i = 0; i < list.length; i++) {
    const fmt = String(list[i]).toLowerCase();
    if (!VALID_ENGINE_FORMATS.has(fmt)) {
      throw new RangeError(`Unsupported export format "${fmt}". Expected one of: aseprite, godot, phaser, unity, css`);
    }
    if (fmt === "aseprite") {
      out.aseprite = formatAsepriteJson(packed, { imageName, fps, name, events, anchor });
    } else if (fmt === "godot") {
      out.godot = formatGodotTres(packed, { imageName, fps, name, loop, resourcePath, events, anchor });
    } else if (fmt === "phaser") {
      out.phaser = formatPhaserAtlas(packed, { imageName, fps, name, events, anchor });
    } else if (fmt === "unity") {
      out.unity = formatUnityAtlas(packed, { imageName, fps, name, pixelsPerUnit, events, anchor });
    } else if (fmt === "css") {
      out.css = formatCssKeyframes(packed, { imageName, fps, name, className, loop, events, anchor });
    }
  }
  return out;
}
