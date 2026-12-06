/**
 * Procedural pixel-art stage backgrounds for Game Preview Panel.
 */
import { lerp } from "../core/math.js";

const R = (c, x, y, w, h, col) => {
  c.fillStyle = col;
  c.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
};

export const STAGE_SCENES = [
  { id: "cathedral", name: "暮色圣殿" },
  { id: "plains", name: "黄昏原野" },
  { id: "dungeon", name: "幽暗地牢" },
  { id: "dark", name: "纯黑审视" }
];

const stars = Array.from({ length: 42 }, (_, i) => ({
  x: (i * 73 + 17) % 320,
  y: (i * 37 + 9) % 86,
  s: i % 5 === 0 ? 2 : 1,
  ph: i * 0.9
}));

// @section draw_stage_backdrop | 绘制游戏预览面板的程序化像素风舞台背景
/**
 * Draw compact stage backdrop onto any canvas context (e.g. 160x160 or 320x180).
 */
export function drawStageBackdrop(ctx, w, h, sceneId = "cathedral", t = 0) {
  ctx.clearRect(0, 0, w, h);
  if (sceneId === "dark") {
    R(ctx, 0, 0, w, h, "#0b0d12");
    for (let y = 0; y < h; y += 8) {
      for (let x = 0; x < w; x += 8) {
        if (((x >> 3) + (y >> 3)) % 2 === 0) R(ctx, x, y, 8, 8, "#0f1218");
      }
    }
    R(ctx, 0, h * 0.78, w, 1, "rgba(255,255,255,0.08)");
    return;
  }

  const gndY = Math.round(h * 0.76);
  if (sceneId === "plains") {
    const sky = ["#181426", "#2a1f3d", "#4a2c4a", "#783f4d", "#a65c4b"];
    const bh = Math.ceil(gndY / sky.length);
    for (let i = 0; i < sky.length; i++) R(ctx, 0, i * bh, w, bh + 1, sky[i]);
    // Distant hills
    R(ctx, 0, gndY - 14, w * 0.45, 16, "#241c2c");
    R(ctx, w * 0.35, gndY - 18, w * 0.65, 20, "#1d1726");
    // Grass & soil floor
    R(ctx, 0, gndY, w, h - gndY, "#171d1a");
    R(ctx, 0, gndY, w, 2, "#3c5439");
    for (let x = 0; x < w; x += 14) {
      R(ctx, x, gndY + 3, 8, 1, "#263626");
      const sway = Math.round(Math.sin(t * 2.5 + x * 0.2));
      R(ctx, x + 2 + sway, gndY - 3, 1, 3, "#4e6e48");
    }
    return;
  }

  if (sceneId === "dungeon") {
    R(ctx, 0, 0, w, gndY, "#101218");
    for (let y = 8; y < gndY; y += 16) {
      const off = (y % 32 === 8) ? 0 : 12;
      for (let x = -off; x < w; x += 24) {
        R(ctx, x + 1, y + 1, 22, 14, "#171a23");
        R(ctx, x + 1, y + 1, 22, 1, "#212633");
      }
    }
    // Hanging chains & torch glow
    const fl = Math.sin(t * 14) * 1.5;
    R(ctx, w * 0.18 - 10, gndY * 0.42 - 10, 24, 24, "rgba(255,140,48,0.10)");
    R(ctx, w * 0.18, gndY * 0.42 + fl, 4, 5, "#ff7b24");
    R(ctx, w * 0.18 + 1, gndY * 0.42 + 1, 2, 3, "#ffe89e");
    R(ctx, 0, gndY, w, h - gndY, "#13161e");
    R(ctx, 0, gndY, w, 2, "#353c4f");
    return;
  }

  // Default: cathedral
  const sky = ["#0b0f1e", "#121830", "#1a2342", "#263055", "#383c63"];
  const bh = Math.ceil(gndY / sky.length);
  for (let i = 0; i < sky.length; i++) R(ctx, 0, i * bh, w, bh + 1, sky[i]);
  for (let i = 0; i < 16; i++) {
    const sx = (i * 47 + 11) % w, sy = (i * 23 + 7) % Math.max(12, gndY - 18);
    const tw = 0.45 + 0.55 * Math.sin(t * 3 + i);
    R(ctx, sx, sy, 1, 1, `rgba(225,236,255,${tw.toFixed(2)})`);
  }
  // Gothic pillars
  for (let px = Math.round(w * 0.12); px < w; px += Math.round(w * 0.38)) {
    R(ctx, px, gndY - 56, 12, 56, "#192033");
    R(ctx, px + 2, gndY - 56, 3, 56, "#27314c");
  }
  R(ctx, 0, gndY, w, h - gndY, "#151926");
  R(ctx, 0, gndY, w, 2, "#4a5c82");
  for (let x = 0; x < w; x += 22) {
    R(ctx, x, gndY + 5, 20, 8, "#1c2233");
    R(ctx, x, gndY + 5, 20, 1, "#2b354f");
  }
}
