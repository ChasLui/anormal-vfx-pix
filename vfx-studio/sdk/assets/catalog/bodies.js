import { clamp, mulberry32 } from "../../core/math.js";
import {
  STYLE_VARIANTS_99,
  VALID_AUDIO_MATERIALS,
  acquireScratchSurface,
  blitTransformedSurface,
  releaseScratchSurface,
  transformPoint
} from "./shared.js";

const BODY_PALETTE_POOL = Object.freeze([
  "azure", "aurum", "crimson", "jade", "amethyst", "ink",
  "elem_fire", "elem_ice", "elem_thunder", "elem_venom", "elem_void",
  "elem_holy", "elem_wind", "elem_water", "elem_earth", "elem_blood",
  "elem_arcane", "cyber_neon", "sakura", "solar_flare", "ghost_teal", "obsidian_gold"
]);

const BODY_MATERIAL_ALT = Object.freeze({
  steel: ["steel", "arc", "glass", "blast"],
  gravity: ["gravity", "blast", "arc", "air"],
  blast: ["blast", "flame", "gravity", "steel"],
  glass: ["glass", "arc", "steel", "air"],
  arc: ["arc", "steel", "glass", "blast"],
  flame: ["flame", "blast", "air", "arc"],
  air: ["air", "glass", "steel", "flame"]
});

const RADIAL_OPTIONS = [1, 1, 1, 2, 1, 3, 1, 4, 1, 1, 6];

// @section body_variant_meta | 构建单个参数化主体的轻量元数据
export function buildBodyVariantMeta(base, variantIdx) {
  const st = STYLE_VARIANTS_99[variantIdx];
  const baseMat = base.audio?.material || "steel";
  const altList = BODY_MATERIAL_ALT[baseMat] || VALID_AUDIO_MATERIALS;
  const material = (st.mi % 3 === 0) ? baseMat : altList[(st.gi + st.mi) % altList.length];
  const id = `${base.id}_${st.slug}`;
  return {
    id,
    type: "body",
    name: `${base.name}·${st.label}`,
    description: `${base.description || base.name}（${st.label}形体变体）`,
    family: base.id,
    baseId: base.id,
    curated: false,
    tags: ["variant", "body", base.archetype || "detached", base.id, material, st.groupSlug, st.modSlug]
  };
}

// @section materialize_body_variant | 按需物化单个参数化离体或命中主体资产
export function materializeBodyVariant(base, variantIdx, meta) {
  const st = STYLE_VARIANTS_99[variantIdx];
  const baseMat = base.audio?.material || "steel";
  const altList = BODY_MATERIAL_ALT[baseMat] || VALID_AUDIO_MATERIALS;
  const material = (st.mi % 3 === 0) ? baseMat : altList[(st.gi + st.mi) % altList.length];
  const defaultPalette = (st.mi % 4 === 0 && base.defaultPalette)
    ? base.defaultPalette
    : BODY_PALETTE_POOL[(variantIdx + st.gi * 3) % BODY_PALETTE_POOL.length];

  const baseDur = Number.isFinite(base.durationSec) && base.durationSec > 0 ? base.durationSec : 1.0;
  const durationScale = clamp(st.tempo, 0.78, 1.32);
  const durationSec = Number((baseDur * durationScale).toFixed(3));
  const mirrorX = (variantIdx & 1) === 1;
  const mirrorY = ((variantIdx >> 1) & 1) === 1 && (st.gi % 3 !== 0);
  const quarterTurns = (st.gi % 4 === 0) ? 0 : ((st.gi + st.mi) & 3);
  const scale = clamp(st.scale, 0.72, 1.18);
  const radialSymmetry = RADIAL_OPTIONS[st.mi % RADIAL_OPTIONS.length];
  const reverse = (variantIdx % 7) === 3;
  const doubleHit = (variantIdx % 5) === 2;
  const lvBoost = (variantIdx % 6 === 1) ? 1 : ((variantIdx % 6 === 4) ? -1 : 0);
  const darkRim = (variantIdx % 3) !== 2;
  const baseDraw = base.draw;
  const baseAudioFx = typeof base.audioFx === "function" ? base.audioFx : null;
  const seedOffset = st.seedOffset;

  const transformOpts = { mirrorX, mirrorY, quarterTurns, scale, lvBoost };

  const variant = {
    id: meta.id,
    type: "body",
    archetype: base.archetype || "detached",
    name: meta.name,
    description: meta.description,
    family: meta.family,
    baseId: meta.baseId,
    baseBodyId: base.id,
    curated: false,
    tags: meta.tags.slice(),
    durationSec,
    defaultPalette,
    audio: { material },
    draw(surf, t) {
      const cx = surf.w * 0.5;
      const cy = surf.h * 0.5;
      if (!(t >= 0 && t < durationSec)) {
        return { impact: 0, energy: 0, headX: cx, headY: cy };
      }

      const normT = t / durationSec;
      const mappedT = reverse
        ? clamp((1 - normT) * baseDur, 0.0005, baseDur - 0.0005)
        : clamp(normT * baseDur, 0, baseDur - 0.0005);

      const handle = acquireScratchSurface(surf.w, surf.h);
      try {
        const scratch = handle.surf;
        scratch.activeTint = surf.activeTint;
        scratch.activeZone = surf.activeZone;
        const rawTele = baseDraw(scratch, mappedT) || {};

        if (doubleHit) {
          const echoOffset = baseDur * 0.14;
          const echoT = reverse ? mappedT + echoOffset : mappedT - echoOffset;
          if (echoT > 0.001 && echoT < baseDur - 0.001) {
            const echoHandle = acquireScratchSurface(surf.w, surf.h);
            try {
              const eSurf = echoHandle.surf;
              eSurf.activeTint = surf.activeTint;
              eSurf.activeZone = surf.activeZone;
              baseDraw(eSurf, echoT);
              blitTransformedSurface(eSurf, scratch, {
                mirrorX: true,
                mirrorY: false,
                quarterTurns: 0,
                scale: 0.90,
                lvBoost: -1
              });
            } finally {
              releaseScratchSurface(echoHandle);
            }
          }
        }

        if (radialSymmetry > 1) {
          scratch.applySymmetry({ radialSymmetry });
        }
        if (darkRim) {
          scratch.addDarkRim(3);
        }

        blitTransformedSurface(scratch, surf, transformOpts);

        const pt = transformPoint(
          Number.isFinite(rawTele.headX) ? rawTele.headX : cx,
          Number.isFinite(rawTele.headY) ? rawTele.headY : cy,
          surf.w,
          surf.h,
          transformOpts
        );
        const impact = Number.isFinite(rawTele.impact) ? clamp(rawTele.impact, 0, 1) : 0;
        const energy = Number.isFinite(rawTele.energy) ? clamp(rawTele.energy, 0, 1) : 0;
        return {
          ...rawTele,
          impact,
          energy,
          headX: pt.x,
          headY: pt.y
        };
      } finally {
        releaseScratchSurface(handle);
      }
    }
  };
  if (baseAudioFx) {
    variant.audioFx = (L, R, ctx) => {
      const sr = Number.isFinite(ctx?.sr) && ctx.sr > 0 ? ctx.sr : 44100;
      const n = Math.min(L?.length || 0, R?.length || 0);
      if (n <= 0) return;
      const nBase = Math.max(1, Math.round(baseDur * sr));
      const varSeed = (((Number.isFinite(ctx?.seed) ? ctx.seed : 9173) | 0) + seedOffset) >>> 0;
      const bL = new Float32Array(nBase);
      const bR = new Float32Array(nBase);
      baseAudioFx(bL, bR, {
        ...(ctx && typeof ctx === "object" ? ctx : {}),
        sr,
        durationSec: baseDur,
        seed: varSeed,
        rng: mulberry32(varSeed)
      });
      const nBody = Math.max(1, Math.round(durationSec * sr));
      const copyEnd = Math.min(n, nBody);
      const invDenom = nBody > 1 ? 1 / (nBody - 1) : 0;
      const maxSrc = nBase - 1;
      const rL = doubleHit ? new Float32Array(copyEnd) : null;
      const rR = doubleHit ? new Float32Array(copyEnd) : null;
      for (let i = 0; i < copyEnd; i++) {
        const u = i * invDenom;
        const srcPos = (reverse ? (1 - u) : u) * maxSrc;
        const idx0 = srcPos | 0;
        const idx1 = idx0 < maxSrc ? idx0 + 1 : maxSrc;
        const frac = srcPos - idx0;
        let sL = bL[idx0] + (bL[idx1] - bL[idx0]) * frac;
        let sR = bR[idx0] + (bR[idx1] - bR[idx0]) * frac;
        if (!Number.isFinite(sL)) sL = 0;
        if (!Number.isFinite(sR)) sR = 0;
        L[i] += sL;
        R[i] += sR;
        if (doubleHit) {
          rL[i] = sL;
          rR[i] = sR;
        }
      }
      if (doubleHit) {
        const delay = Math.max(1, Math.round(0.09 * sr));
        const echoEnd = Math.min(n, copyEnd + delay);
        for (let i = delay; i < echoEnd; i++) {
          const si = i - delay;
          L[i] += rR[si] * 0.38;
          R[i] += rL[si] * 0.38;
        }
      }
    };
  }
  return variant;
}
