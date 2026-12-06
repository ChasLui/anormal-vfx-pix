/**
 * 符文光带 — Illuminated arcane rune ribbon with crisp twin rails and deterministic pixel glyphs.
 */
import { hash2 } from "../../core/math.js";
import { standardTimeline } from "../../core/timeline.js";

// 6 compact 3x5 arcane pixel glyph masks (15 bits each, row-major)
const RUNE_GLYPHS = [
  0b010_101_111_101_010, // diamond eye
  0b111_010_010_111_010, // arcane staff
  0b101_111_010_111_101, // hourglass sigil
  0b010_111_101_010_111, // crown glyph
  0b111_100_111_001_111, // lightning rune
  0b010_101_010_101_010  // twin chain
];

// Single-element deterministic arc-slice cache
let _cS = NaN, _cLife = NaN, _cSeed = NaN;
let _cUCell = 0, _cCh = 0, _cGx = -1, _cMask = 0;

export default {
  id: "rune_ribbon",
  type: "texture",
  name: "符文光带",
  description: "双轨边线夹持的像素奥术符文序列带，锋端炽亮，消散时逐枚符文崩解",
  darkRim: true,
  audio: { material: "arc" },
  timeline: (life, revealFrac) => standardTimeline(life, revealFrac, { headPow: 2.5, hold: 0.16, thinOut: 0.34 }),
  // @section sample | 采样符文光带双边导轨与单元格位图符文
  sample({ s, v, rel, life, erode, seed }) {
    // @section sample:cell_decode | 沿路径切分符文格并缓存单元格哈希与位图掩码
    if (s !== _cS || life !== _cLife || seed !== _cSeed) {
      _cS = s; _cLife = life; _cSeed = seed;
      const cellPos = s * 14.0 - life * 1.4;
      const cell = Math.floor(cellPos);
      _cUCell = cellPos - cell;
      _cCh = hash2(cell, 31, seed);
      _cGx = Math.floor(((_cUCell - 0.16) / 0.68) * 3);
      _cMask = RUNE_GLYPHS[((_cCh * RUNE_GLYPHS.length) | 0) % RUNE_GLYPHS.length];
    }
    if (_cCh < erode * 1.15 - rel * 0.22) return 0;

    // @section sample:rails | 绘制外刃高亮主轨与内侧暗影副轨
    if (v > 0.86) {
      if (v > 0.92 && (rel > 0.25 || _cUCell > 0.2) && erode < 0.6) return 6;
      return 5;
    }
    if (v < 0.14) {
      return v < 0.07 ? 1 : 3;
    }

    // @section sample:glyph_stamp | 在双轨中段光栅化 3×5 确定性像素符文
    if (_cGx >= 0 && _cGx < 3) {
      const gy = Math.floor(((v - 0.20) / 0.60) * 5);
      if (gy >= 0 && gy < 5) {
        const bit = 14 - (gy * 3 + _cGx);
        if ((_cMask >> bit) & 1) {
          if (rel > 0.78 && erode < 0.55) return 6;
          return _cGx === 1 || gy === 2 ? 5 : 4;
        }
      }
    }

    // Subtle translucent arcane band substrate with dark framing
    if (v < 0.20 || v > 0.80) return 1;
    if (_cUCell < 0.08 || _cUCell > 0.92) return 2;
    return rel > 0.6 ? 2 : 0;
  }
};
