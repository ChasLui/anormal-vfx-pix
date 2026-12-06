/** Small static previews for asset browsers (textures rendered on a neutral arc). */
import { IndexSurface } from "./index-surface.js";
import { buildRibbon, rasterizeRibbon } from "./ribbon.js";
import { composeSurface } from "./compositor.js";

// @section render_texture_preview | 在标准弧线上光栅化笔触资产的静态预览图
export function renderTexturePreview(texture, w, h, paletteRgb) {
  const surf = new IndexSurface(w, h);
  const geom = {
    mode: "center",
    center: [[3, h * 0.66], [w * 0.33, h * 0.12], [w * 0.66, h * 0.12], [w - 3, h * 0.66]],
    width: { start: 0.1, peak: h * 0.42, end: 0.2, peakAt: 0.55 },
    bias: 0.25,
    flip: true
  };
  const tl = texture.timeline(0.52, 0.5);
  rasterizeRibbon(surf, buildRibbon(geom), texture, tl, { seed: 3 });
  const front = new Uint8ClampedArray(w * h * 4);
  const back = new Uint8ClampedArray(w * h * 4);
  composeSurface(surf, [paletteRgb], front, back, 0);
  return front;
}
