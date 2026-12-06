/**
 * Procedural pixel-art training dummy enemy for `target` and `ground` preview scenes.
 * Supports hit-flash (white flash) and knockback recoil after `triggerFrame`.
 */

const R = (c, x, y, w, h, col) => {
  c.fillStyle = col;
  c.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
};

// @section draw_training_dummy | 绘制带受击闪白与击退摇晃动画的木桩靶子
export function drawTrainingDummy(ctx, cx, groundY, frameIdx, triggerFrame = 6) {
  const dt = frameIdx - triggerFrame;
  const hitFlash = dt >= 0 && dt <= 2;
  let recoil = 0;
  let tilt = 0;
  if (dt >= 0 && dt < 10) {
    const u = dt / 10;
    recoil = Math.round(Math.sin(u * Math.PI) * 5 * (1 - u * 0.4));
    tilt = Math.round(Math.sin(u * Math.PI) * 3);
  }

  const bx = Math.round(cx) + recoil;
  const by = Math.round(groundY);

  // Ground shadow
  R(ctx, cx - 10, by - 1, 20, 3, "rgba(0,0,0,0.5)");

  const woodDark = hitFlash ? "#ffffff" : "#4a3324";
  const woodMid = hitFlash ? "#ffffff" : "#78533a";
  const woodHi = hitFlash ? "#ffffff" : "#a87956";
  const straw = hitFlash ? "#ffffff" : "#cfa968";
  const strawDark = hitFlash ? "#ffffff" : "#8f6f3b";
  const cloth = hitFlash ? "#ffffff" : "#a8323e";

  // Wooden base & post
  R(ctx, bx - 7, by - 3, 14, 3, woodDark);
  R(ctx, bx - 2, by - 22, 4, 19, woodDark);
  R(ctx, bx - 1, by - 22, 2, 19, woodMid);

  // Crossbar arms
  R(ctx, bx - 12 + tilt, by - 26, 24, 3, woodMid);
  R(ctx, bx - 12 + tilt, by - 26, 24, 1, woodHi);

  // Torso straw sack + target bullseye band
  R(ctx, bx - 6 + tilt, by - 31, 12, 15, strawDark);
  R(ctx, bx - 5 + tilt, by - 30, 10, 13, straw);
  R(ctx, bx - 6 + tilt, by - 24, 12, 3, cloth);
  R(ctx, bx - 1 + tilt, by - 24, 2, 3, "#f7e3af");

  // Head
  R(ctx, bx - 5 + tilt, by - 41, 10, 9, strawDark);
  R(ctx, bx - 4 + tilt, by - 40, 8, 7, straw);
  R(ctx, bx - 3 + tilt, by - 37, 2, 2, hitFlash ? "#ffffff" : "#2e221b");
  R(ctx, bx + 1 + tilt, by - 37, 2, 2, hitFlash ? "#ffffff" : "#2e221b");
}
