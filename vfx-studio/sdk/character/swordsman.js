/**
 * Demo character: 10-frame pixel swordsman slash (facing right).
 * Frames 0-3 wind-up, 4-6 swing, 7-9 recovery. Used as the default animation to draw effects onto.
 */
const C = {
  outline: [18, 22, 30], dark: [48, 56, 74], mid: [82, 93, 116], light: [124, 137, 161],
  blade: [206, 214, 227], bladeHi: [250, 251, 253], hilt: [140, 112, 68], skin: [176, 160, 146]
};
export const SWORDSMAN_FRAMES = 10;
export const SWORDSMAN_FPS = 12;
const ANG = [-55, -105, -148, -152, -70, 25, 48, 44, 15, -25];
const LEAN = [0, -1, -2, -2, 1, 3, 3, 2, 1, 0];
const CROUCH = [0, 0, 1, 1, 1, 2, 2, 1, 1, 0];

// @section swordsman_pose | 计算像素剑士指定帧的骨骼关节与剑尖坐标
export function swordsmanPose(frame, W, H) {
  const f = Math.max(0, Math.min(SWORDSMAN_FRAMES - 1, frame));
  const baseX = Math.round(W * 0.42), feetY = Math.round(H * 0.82);
  const lean = LEAN[f], cr = CROUCH[f];
  const hipX = baseX + lean, hipY = feetY - 13 + cr;
  const shX = hipX + 1 + Math.round(lean * 0.6), shY = hipY - 12;
  const a = (ANG[f] * Math.PI) / 180;
  const handX = shX + Math.cos(a) * 8, handY = shY + Math.sin(a) * 8 + 1;
  return {
    baseX, feetY, lean, hipX, hipY, shX, shY, a, handX, handY,
    tipX: handX + Math.cos(a) * 27, tipY: handY + Math.sin(a) * 27
  };
}

// @section render_swordsman_frames | 渲染带描边的像素剑士挥斩序列帧缓冲
export function renderSwordsmanFrames(W, H, count = SWORDSMAN_FRAMES) {
  const out = [];
  for (let f = 0; f < count; f++) {
    const buf = new Uint8ClampedArray(W * H * 4);
    const fill = new Uint8Array(W * H);
    const set = (x, y, c) => {
      x = Math.round(x); y = Math.round(y);
      if (x < 0 || y < 0 || x >= W || y >= H) return;
      const i = y * W + x;
      buf[i * 4] = c[0]; buf[i * 4 + 1] = c[1]; buf[i * 4 + 2] = c[2]; buf[i * 4 + 3] = 255;
      fill[i] = 1;
    };
    const disk = (cx, cy, r, c) => {
      for (let y = Math.floor(cy - r); y <= Math.ceil(cy + r); y++)
        for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++)
          if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) set(x, y, c);
    };
    const line = (x0, y0, x1, y1, r, c) => {
      const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 2) + 1;
      for (let k = 0; k <= n; k++) { const t = k / n; disk(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, r, c); }
    };

    const P = swordsmanPose(f % SWORDSMAN_FRAMES, W, H);
    const ca = Math.cos(P.a), sa = Math.sin(P.a);

    line(P.hipX - 1, P.hipY, P.baseX - 6, P.feetY, 1.3, C.dark);
    line(P.baseX - 9, P.feetY, P.baseX - 5, P.feetY, 0.6, C.dark);
    line(P.shX - 1, P.shY + 1, P.shX - 5, P.shY + 8, 1.1, C.dark);
    line(P.hipX, P.hipY, P.shX, P.shY, 2.6, C.mid);
    line(P.hipX + 1, P.hipY - 1, P.shX + 1, P.shY + 1, 0.8, C.light);
    line(P.hipX - 2, P.hipY - 2, P.hipX + 3, P.hipY - 2, 0.5, C.hilt);
    line(P.hipX + 1, P.hipY, P.baseX + 7 + P.lean, P.feetY, 1.4, C.mid);
    line(P.baseX + 6 + P.lean, P.feetY, P.baseX + 10 + P.lean, P.feetY, 0.6, C.mid);
    disk(P.shX, P.shY - 6, 3.4, C.skin);
    disk(P.shX - 1, P.shY - 8, 2.4, C.dark);
    set(P.shX + 2, P.shY - 6, C.outline);
    line(P.handX - ca * 3, P.handY - sa * 3, P.handX, P.handY, 0.7, C.hilt);
    line(P.handX - sa * 2.5, P.handY + ca * 2.5, P.handX + sa * 2.5, P.handY - ca * 2.5, 0.6, C.hilt);
    line(P.handX + ca, P.handY + sa, P.tipX, P.tipY, 0.75, C.blade);
    line(P.handX + ca * 3, P.handY + sa * 3, P.tipX - ca * 2, P.tipY - sa * 2, 0.3, C.bladeHi);
    line(P.shX + 1, P.shY + 1, P.handX, P.handY, 1.2, C.light);

    const o = new Uint8ClampedArray(buf);
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const i = y * W + x;
        if (fill[i]) continue;
        if (fill[i - 1] || fill[i + 1] || fill[i - W] || fill[i + W]) {
          o[i * 4] = C.outline[0]; o[i * 4 + 1] = C.outline[1]; o[i * 4 + 2] = C.outline[2]; o[i * 4 + 3] = 255;
        }
      }
    }
    out.push(o);
  }
  return out;
}

// @section swordsman_default_curve | 生成贴合剑士命中帧肩部的默认斩击弧线
/** Suggested slash arc (semicircle around the shoulder at the impact frame). */
export function swordsmanDefaultCurve(W, H) {
  const P = swordsmanPose(5, W, H);
  const cx = P.shX, cy = P.shY, r = 38;
  const a0 = (-145 * Math.PI) / 180, a1 = (35 * Math.PI) / 180;
  const k = (4 / 3) * r;
  const p0 = [cx + r * Math.cos(a0), cy + r * Math.sin(a0)];
  const p1 = [cx + r * Math.cos(a1), cy + r * Math.sin(a1)];
  const c0 = [p0[0] - k * Math.sin(a0), p0[1] + k * Math.cos(a0)];
  const c1 = [p1[0] + k * Math.sin(a1), p1[1] - k * Math.cos(a1)];
  const round = p => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10];
  return [round(p0), round(c0), round(c1), round(p1)];
}
