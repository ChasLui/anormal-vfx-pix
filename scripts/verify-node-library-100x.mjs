#!/usr/bin/env node
import path from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ASSET_TYPES,
  CURATED_ASSET_COUNTS,
  BUILTIN_ASSET_COUNTS,
  BUILTIN_CURATED,
  getAssetCatalogStats,
  createRegistry
} from "../vfx-studio/sdk/assets/registry.js";
import { IndexSurface } from "../vfx-studio/sdk/core/index-surface.js";
import { hexToRgb, mulberry32 } from "../vfx-studio/sdk/core/math.js";
import { createVfxFile, validateVfxFile, compileVfxFile } from "../vfx-studio/sdk/core/vfx-file.js";
import { renderClip, renderClipFrame } from "../vfx-studio/sdk/core/pipeline.js";
import { MATERIALS, bakeClipAudio } from "../vfx-studio/sdk/audio/clip-audio.js";
import { getElementKit } from "../vfx-studio/sdk/audio/element_kits.js";
import { TRAIT_AUDIO_FX } from "../vfx-studio/sdk/audio/trait_fx.js";
import { compileMc3dScene } from "../vfx-studio/sdk/mc3d/compiler.js";
import { registerNodeParallelBackend, unregisterNodeParallelBackend } from "../vfx-studio/sdk/node/parallel.mjs";
import { SHADER_MODE_IDS } from "../vfx-studio/sdk/mc3d/glsl-templates.js";

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPTS_DIR, "..");

const ID_RE = /^[a-z][a-z0-9_]*$/;
const HEX_RE = /^#[0-9a-f]{6}$/;
const EXPECTED_COUNTS = {
  texture: { curated: 9, total: 900 },
  body: { curated: 14, total: 1400 },
  trait: { curated: 13, total: 1300 },
  element: { curated: 11, total: 1100 },
  palette: { curated: 23, total: 2300 },
  mc_shader: { curated: 6, total: 600 },
  mc_postfx: { curated: 6, total: 600 }
};
const VALID_TRAIT_STAGES = new Set(["trail", "surface", "deform", "overlay"]);
const VALID_POSTFX_STAGES = new Set(["bloom", "lighting", "outline", "exposure", "warp", "impact"]);
const VALID_SHADER_KINDS = new Set(Object.keys(SHADER_MODE_IDS));
const VALID_MATERIALS = new Set(Object.keys(MATERIALS));

// @section luma_check | 计算 Rec.709 感知亮度并校验七阶色板单调性
function checkMonotonicPalette(colors, label, issues) {
  if (!Array.isArray(colors) || colors.length !== 7) {
    issues.push(`${label}: expected 7 colors, got ${Array.isArray(colors) ? colors.length : typeof colors}`);
    return;
  }
  let prev = -1;
  for (let i = 0; i < 7; i++) {
    const c = colors[i];
    if (typeof c !== "string" || !HEX_RE.test(c)) {
      issues.push(`${label}: color[${i}] "${c}" must match /^#[0-9a-f]{6}$/`);
      return;
    }
    const [r, g, b] = hexToRgb(c);
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (i > 0 && luma < prev - 1e-9) {
      issues.push(`${label}: non-monotonic Rec.709 luminance at step ${i} (${prev.toFixed(2)} -> ${luma.toFixed(2)})`);
      return;
    }
    prev = luma;
  }
}

// @section measure_cold_boot | 在独立子进程测量冷启动导入、注册表创建与检索耗时
function measureColdBootMs() {
  const regUrl = pathToFileURL(path.join(REPO_ROOT, "vfx-studio", "sdk", "assets", "registry.js")).href;
  const code = `
    import { performance } from "node:perf_hooks";
    const t0 = performance.now();
    const mod = await import(${JSON.stringify(regUrl)});
    const tImport = performance.now() - t0;
    const t1 = performance.now();
    const reg = mod.createRegistry();
    const stats = reg.getStats();
    const q = reg.query("palette", { q: "azure", limit: 10 });
    const tReady = performance.now() - t1;
    const total = performance.now() - t0;
    console.log(JSON.stringify({ importMs: +tImport.toFixed(3), readyMs: +tReady.toFixed(3), totalMs: +total.toFixed(3), totalAssets: stats.total, qTotal: q.total }));
  `;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`Cold-boot probe failed: ${(res.stderr || res.stdout || "").trim()}`);
  }
  return JSON.parse(res.stdout.trim().split("\n").pop());
}

// @section surface_check | 检查画布像素范围与点亮像素数量
function inspectSurface(surf) {
  const lv = surf.level;
  let lit = 0;
  let maxLv = 0;
  for (let i = 0; i < lv.length; i++) {
    const v = lv[i];
    if (v > 0) lit++;
    if (v > maxLv) maxLv = v;
  }
  return { lit, maxLv };
}

// @section bytes_equal | 逐字节比对两块 Uint8Array 像素缓冲是否完全一致
function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// @section seed_test_surface | 生成用于测试特性与元素装饰的确定性白模测试形体
function seedTestSurface(surf) {
  surf.clear();
  surf.disk(64, 64, 18, 4, 1, 0);
  surf.disk(64, 64, 10, 6, 1, 0);
  surf.line(42, 64, 86, 64, 5);
  surf.computeFields(10, true, 3);
}

// @section verify_all_assets | 全量校验 8,200 个内置资产契约、确定性、音频与 MC3D 编译
export function verifyNodeLibrary100x() {
  const tStart = performance.now();
  const issues = [];
  const timings = {};

  const coldBoot = measureColdBootMs();
  timings.coldBoot = coldBoot;
  if (coldBoot.totalMs >= 50) {
    issues.push(`Cold-boot time ${coldBoot.totalMs}ms exceeded 50ms budget`);
  }

  const registry = createRegistry();
  const stats = getAssetCatalogStats(registry);
  if (stats.total !== 8200 || stats.curated !== 82 || stats.procedural !== 8118) {
    issues.push(`Unexpected catalog stats: total=${stats.total}, curated=${stats.curated}, procedural=${stats.procedural}`);
  }

  const tMeta0 = performance.now();
  const allByType = {};
  for (const type of ASSET_TYPES) {
    const exp = EXPECTED_COUNTS[type];
    const curated = registry.listCurated(type);
    const list = registry.list(type);
    allByType[type] = list;
    if (CURATED_ASSET_COUNTS[type] !== exp.curated || curated.length !== exp.curated) {
      issues.push(`${type}: expected ${exp.curated} curated assets, got ${curated.length}`);
    }
    if (BUILTIN_ASSET_COUNTS[type] !== exp.total || list.length !== exp.total) {
      issues.push(`${type}: expected ${exp.total} total assets, got ${list.length}`);
    }
    const seen = new Set();
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (!a || typeof a.id !== "string" || !ID_RE.test(a.id)) {
        issues.push(`${type}[${i}]: invalid id "${a?.id}"`);
        continue;
      }
      if (seen.has(a.id)) {
        issues.push(`${type}: duplicate id "${a.id}"`);
      }
      seen.add(a.id);
      if (i < exp.curated) {
        if (a.id !== BUILTIN_CURATED[type][i].id) {
          issues.push(`${type}[${i}]: curated ordering/id mismatch (${a.id} vs ${BUILTIN_CURATED[type][i].id})`);
        }
        if (a.curated !== true) {
          issues.push(`${type}[${i}]: curated flag expected true on "${a.id}"`);
        }
      } else if (a.curated !== false) {
        issues.push(`${type}[${i}]: curated flag expected false on "${a.id}"`);
      }
      if (!registry.has(type, a.id)) {
        issues.push(`${type}: registry.has("${a.id}") returned false`);
      }
      const meta = registry.getMeta(type, a.id);
      if (!meta || meta.id !== a.id || meta.type !== type || typeof meta.name !== "string"
        || typeof meta.description !== "string" || typeof meta.family !== "string"
        || typeof meta.baseId !== "string" || typeof meta.curated !== "boolean"
        || !Array.isArray(meta.tags)) {
        issues.push(`${type}: invalid metadata shape for "${a.id}"`);
      }
    }
  }
  timings.metaAndIdsMs = +(performance.now() - tMeta0).toFixed(2);

  const tPal0 = performance.now();
  for (const pal of allByType.palette) {
    checkMonotonicPalette(pal.colors, `palette:${pal.id}`, issues);
    if (!Array.isArray(pal.rgb) || pal.rgb.length !== 7) {
      issues.push(`palette:${pal.id}: missing precomputed 7-step rgb`);
    }
  }
  timings.palettesMs = +(performance.now() - tPal0).toFixed(2);

  const tTex0 = performance.now();
  const sGrid = [0.15, 0.35, 0.55, 0.75, 0.90];
  const vGrid = [0.10, 0.30, 0.50, 0.70, 0.88, 0.96];
  const texSamplesA = new Uint8Array(sGrid.length * vGrid.length);
  const texSamplesB = new Uint8Array(sGrid.length * vGrid.length);
  for (const tex of allByType.texture) {
    if (!VALID_MATERIALS.has(tex.audio?.material)) {
      issues.push(`texture:${tex.id}: invalid audio.material "${tex.audio?.material}"`);
    }
    const tl = tex.timeline(0.45, 0.5);
    if (!tl || !Number.isFinite(tl.head) || !Number.isFinite(tl.tail) || !Number.isFinite(tl.erode)
      || tl.tail < -1e-6 || tl.head > 1 + 1e-6 || tl.head < tl.tail - 1e-6) {
      issues.push(`texture:${tex.id}: invalid timeline state`);
    }
    let lit = 0;
    let idx = 0;
    for (let si = 0; si < sGrid.length; si++) {
      for (let vi = 0; vi < vGrid.length; vi++) {
        const lv = tex.sample({
          s: sGrid[si], v: vGrid[vi], rel: 0.65, cross: 14,
          life: 0.45, erode: 0.08, reveal: 0.9, seed: 101
        });
        if (!Number.isInteger(lv) || lv < 0 || lv > 6) {
          issues.push(`texture:${tex.id}: invalid sample level ${lv}`);
          break;
        }
        if (lv > 0) lit++;
        texSamplesA[idx++] = lv;
      }
    }
    if (lit === 0) {
      issues.push(`texture:${tex.id}: produced 0 lit pixels across validation grid`);
    }
    idx = 0;
    for (let si = 0; si < sGrid.length; si++) {
      for (let vi = 0; vi < vGrid.length; vi++) {
        texSamplesB[idx++] = tex.sample({
          s: sGrid[si], v: vGrid[vi], rel: 0.65, cross: 14,
          life: 0.45, erode: 0.08, reveal: 0.9, seed: 101
        });
      }
    }
    if (!bytesEqual(texSamplesA, texSamplesB)) {
      issues.push(`texture:${tex.id}: non-deterministic sample output`);
    }
  }
  timings.texturesMs = +(performance.now() - tTex0).toFixed(2);

  const tBody0 = performance.now();
  const surfA = new IndexSurface(128, 128);
  const surfB = new IndexSurface(128, 128);
  for (const body of allByType.body) {
    if (!VALID_MATERIALS.has(body.audio?.material)) {
      issues.push(`body:${body.id}: invalid audio.material "${body.audio?.material}"`);
    }
    if (!Number.isFinite(body.durationSec) || body.durationSec <= 0) {
      issues.push(`body:${body.id}: invalid durationSec ${body.durationSec}`);
      continue;
    }
    if (body.defaultPalette && !registry.has("palette", body.defaultPalette)) {
      issues.push(`body:${body.id}: unknown defaultPalette "${body.defaultPalette}"`);
    }
    const midT = body.durationSec * 0.45;
    surfA.clear();
    const teleA = body.draw(surfA, midT);
    const stA = inspectSurface(surfA);
    if (stA.lit === 0) {
      issues.push(`body:${body.id}: produced 0 lit pixels at t=${midT.toFixed(3)}`);
    }
    if (stA.maxLv > 6) {
      issues.push(`body:${body.id}: pixel level out of range (max=${stA.maxLv})`);
    }
    if (!teleA || !Number.isFinite(teleA.impact) || !Number.isFinite(teleA.energy)
      || !Number.isFinite(teleA.headX) || !Number.isFinite(teleA.headY)) {
      issues.push(`body:${body.id}: non-finite telemetry at t=${midT.toFixed(3)}`);
    }
    surfB.clear();
    body.draw(surfB, midT);
    if (!bytesEqual(surfA.level, surfB.level)) {
      issues.push(`body:${body.id}: non-deterministic draw output`);
    }
    surfA.clear();
    const postTele = body.draw(surfA, body.durationSec + 0.05);
    const stPost = inspectSurface(surfA);
    if (stPost.lit !== 0) {
      issues.push(`body:${body.id}: lingered ${stPost.lit} pixels after durationSec`);
    }
    if (!postTele || !Number.isFinite(postTele.impact) || !Number.isFinite(postTele.energy)
      || !Number.isFinite(postTele.headX) || !Number.isFinite(postTele.headY)) {
      issues.push(`body:${body.id}: non-finite telemetry after durationSec`);
    }
  }
  timings.bodiesMs = +(performance.now() - tBody0).toFixed(2);

  const tTrait0 = performance.now();
  const baseEl = registry.get("element", "fire");
  for (const trait of allByType.trait) {
    if (!VALID_TRAIT_STAGES.has(trait.stage)) {
      issues.push(`trait:${trait.id}: invalid stage "${trait.stage}"`);
    }
    const audioId = trait.audioTraitId || trait.baseTraitId || trait.id;
    if (!TRAIT_AUDIO_FX[audioId]) {
      issues.push(`trait:${trait.id}: unresolved audioTraitId "${audioId}"`);
    }
    const defParams = {};
    for (const [k, spec] of Object.entries(trait.params || {})) {
      if (!Number.isFinite(spec.value) || spec.value < spec.min - 1e-9 || spec.value > spec.max + 1e-9) {
        issues.push(`trait:${trait.id}: param "${k}" value ${spec.value} out of [${spec.min}, ${spec.max}]`);
      }
      defParams[k] = spec.value;
    }
    const stateA = {};
    const stateB = {};
    const framesToRun = trait.stateful ? [4, 5] : [5];
    for (const f of framesToRun) {
      seedTestSurface(surfA);
      trait.apply(surfA, {
        frame: f, life: 0.45, impact: f === 4 ? 1 : 0.4, seed: 101,
        tele: { headX: 64, headY: 64, impact: 1, energy: 0.9 },
        stage: { width: 128, height: 128 },
        element: baseEl,
        state: stateA,
        rng: mulberry32(101 * 131 + f * 7919)
      }, defParams);

      seedTestSurface(surfB);
      trait.apply(surfB, {
        frame: f, life: 0.45, impact: f === 4 ? 1 : 0.4, seed: 101,
        tele: { headX: 64, headY: 64, impact: 1, energy: 0.9 },
        stage: { width: 128, height: 128 },
        element: baseEl,
        state: stateB,
        rng: mulberry32(101 * 131 + f * 7919)
      }, defParams);
    }
    const stT = inspectSurface(surfA);
    if (stT.maxLv > 6) {
      issues.push(`trait:${trait.id}: pixel level out of range (max=${stT.maxLv})`);
    }
    if (!bytesEqual(surfA.level, surfB.level)) {
      issues.push(`trait:${trait.id}: non-deterministic apply output or cross-instance state leak`);
    }
  }
  timings.traitsMs = +(performance.now() - tTrait0).toFixed(2);

  const tElem0 = performance.now();
  for (const el of allByType.element) {
    checkMonotonicPalette(el.palette, `element:${el.id}`, issues);
    if (!el.motion || !Number.isFinite(el.motion.rise) || !Number.isFinite(el.motion.jitter)
      || !Number.isFinite(el.motion.breakup) || typeof el.motion.hollowCore !== "boolean") {
      issues.push(`element:${el.id}: invalid motion parameters`);
    }
    if (!getElementKit(el.audioKit)) {
      issues.push(`element:${el.id}: invalid audioKit "${el.audioKit}"`);
    }
    seedTestSurface(surfA);
    el.decorate(surfA, surfA.edgePoints, {
      frame: 5, life: 0.45, impact: 0.8, seed: 101,
      tele: { headX: 64, headY: 64, impact: 0.8, energy: 0.9 },
      stage: { width: 128, height: 128 },
      rng: mulberry32(101 * 31 + 5 * 977)
    });
    seedTestSurface(surfB);
    el.decorate(surfB, surfB.edgePoints, {
      frame: 5, life: 0.45, impact: 0.8, seed: 101,
      tele: { headX: 64, headY: 64, impact: 0.8, energy: 0.9 },
      stage: { width: 128, height: 128 },
      rng: mulberry32(101 * 31 + 5 * 977)
    });
    const stE = inspectSurface(surfA);
    if (stE.lit === 0 || stE.maxLv > 6) {
      issues.push(`element:${el.id}: invalid decorated surface (lit=${stE.lit}, maxLv=${stE.maxLv})`);
    }
    if (!bytesEqual(surfA.level, surfB.level)) {
      issues.push(`element:${el.id}: non-deterministic decorate output`);
    }
  }
  timings.elementsMs = +(performance.now() - tElem0).toFixed(2);

  const tSh0 = performance.now();
  for (const sh of allByType.mc_shader) {
    if (!VALID_SHADER_KINDS.has(sh.shaderKind)) {
      issues.push(`mc_shader:${sh.id}: invalid shaderKind "${sh.shaderKind}"`);
    }
    if (typeof sh.blendMode !== "string" || !sh.blendMode) {
      issues.push(`mc_shader:${sh.id}: missing blendMode`);
    }
    for (const [k, spec] of Object.entries(sh.params || {})) {
      if (spec.type === "range") {
        if (!Number.isFinite(spec.value) || spec.value < spec.min - 1e-9 || spec.value > spec.max + 1e-9) {
          issues.push(`mc_shader:${sh.id}: param "${k}" value ${spec.value} out of [${spec.min}, ${spec.max}]`);
        }
      } else if (spec.type === "select") {
        const validOpts = new Set((spec.options || []).map(o => o.value));
        if (!validOpts.has(spec.value)) {
          issues.push(`mc_shader:${sh.id}: select param "${k}" value "${spec.value}" not in options`);
        }
      }
    }
  }
  timings.mcShadersMs = +(performance.now() - tSh0).toFixed(2);

  const tPp0 = performance.now();
  for (const pp of allByType.mc_postfx) {
    if (!VALID_POSTFX_STAGES.has(pp.stage)) {
      issues.push(`mc_postfx:${pp.id}: invalid stage "${pp.stage}"`);
    }
    for (const [k, spec] of Object.entries(pp.params || {})) {
      if (spec.type === "range") {
        if (!Number.isFinite(spec.value) || spec.value < spec.min - 1e-9 || spec.value > spec.max + 1e-9) {
          issues.push(`mc_postfx:${pp.id}: param "${k}" value ${spec.value} out of [${spec.min}, ${spec.max}]`);
        }
      } else if (spec.type === "select") {
        const validOpts = new Set((spec.options || []).map(o => o.value));
        if (!validOpts.has(spec.value)) {
          issues.push(`mc_postfx:${pp.id}: select param "${k}" value "${spec.value}" not in options`);
        }
      }
    }
  }
  timings.mcPostFxMs = +(performance.now() - tPp0).toFixed(2);

  const tE2e0 = performance.now();
  const extTex = allByType.texture[120];
  const extPal = allByType.palette[500];
  const extEl = allByType.element[250];
  const extTrait = allByType.trait.find(t => !t.curated && t.baseTraitId === "afterimage");
  const extBody = allByType.body[300];
  const extShader = allByType.mc_shader.find(s => !s.curated && s.shaderKind === "mc_ink_gold");
  const extPostFxByStage = ["bloom", "lighting", "outline", "exposure", "warp", "impact"].map(st =>
    allByType.mc_postfx.find(p => !p.curated && p.stage === st)
  );

  const file2d = createVfxFile("curve", {
    name: "e2e-100x-2d",
    playback: { frames: 16, fps: 24, mode: "oneshot" }
  });
  const ribNode = file2d.graph.nodes.find(n => n.type === "ribbon" || n.type === "curve");
  const texNode = file2d.graph.nodes.find(n => n.type === "texture");
  const palNode = file2d.graph.nodes.find(n => n.type === "palette");
  texNode.data.assetId = extTex.id;
  palNode.data.assetId = extPal.id;
  file2d.graph.nodes.push(
    { id: "n_el_ext", type: "element", x: 70, y: 300, data: { assetId: extEl.id } },
    { id: "n_tr_ext", type: "trait", x: 200, y: 300, data: { assetId: extTrait.id, params: {} } }
  );
  file2d.graph.wires.push(
    { id: "w_el_ext", from: "n_el_ext", to: ribNode.id, port: "element" },
    { id: "w_tr_ext", from: "n_tr_ext", to: ribNode.id, port: "trait" }
  );
  const v2d = validateVfxFile(file2d, registry);
  if (!v2d.ok) issues.push(`E2E 2D validateVfxFile failed: ${v2d.errors.join("; ")}`);
  const proj2d = compileVfxFile(file2d, registry);
  const ren2d = renderClip(proj2d, registry);
  const frameSingle = renderClipFrame(proj2d, registry, 10);
  if (!bytesEqual(frameSingle.front, ren2d.frames[10].front) || !bytesEqual(frameSingle.back, ren2d.frames[10].back)) {
    issues.push("E2E 2D renderClipFrame mismatch vs renderClip for parametric stateful afterimage trait");
  }
  const audio2d = bakeClipAudio(ren2d, proj2d, registry);
  let audioPeak = 0;
  let audioBad = false;
  for (let i = 0; i < audio2d.wetL.length; i++) {
    const vl = audio2d.wetL[i], vr = audio2d.wetR[i];
    if (!Number.isFinite(vl) || !Number.isFinite(vr)) { audioBad = true; break; }
    const a = Math.max(Math.abs(vl), Math.abs(vr));
    if (a > audioPeak) audioPeak = a;
  }
  if (audioBad || audioPeak < 0.01) {
    issues.push(`E2E 2D bakeClipAudio invalid (bad=${audioBad}, peak=${audioPeak})`);
  }

  const file3d = createVfxFile("mc3d_slash", { name: "e2e-100x-mc3d" });
  const shNode = file3d.graph.nodes.find(n => n.type === "mc_shader");
  shNode.data.assetId = extShader.id;
  shNode.data.params = {};
  file3d.graph.nodes = file3d.graph.nodes.filter(n => n.type !== "mc_postfx");
  for (let i = 0; i < extPostFxByStage.length; i++) {
    file3d.graph.nodes.push({
      id: `n_pp_ext_${i}`,
      type: "mc_postfx",
      x: 680,
      y: 60 + i * 90,
      data: { assetId: extPostFxByStage[i].id, params: {} }
    });
  }
  file3d.graph.nodes.push({
    id: "n_body_ext",
    type: "body",
    x: 380,
    y: 340,
    data: { assetId: extBody.id, frameStart: 0, seed: 77 }
  });
  const v3d = validateVfxFile(file3d, registry);
  if (!v3d.ok) issues.push(`E2E MC3D validateVfxFile failed: ${v3d.errors.join("; ")}`);
  const scene3d = compileMc3dScene(file3d, registry);
  if (scene3d.layers.length < 2) issues.push(`E2E MC3D expected >= 2 layers, got ${scene3d.layers.length}`);
  for (const key of ["bloom", "depthLight", "depthOutline", "envDarken", "spaceWarp", "impactFrame"]) {
    if (!scene3d.postfx[key]?.enabled) {
      issues.push(`E2E MC3D postfx stage "${key}" was not enabled by parametric preset`);
    }
  }

  const extShock = allByType.trait.find(t => !t.curated && t.baseTraitId === "shock_rings");
  const extErode = allByType.trait.find(t => !t.curated && t.baseTraitId === "fbm_erosion");
  const filePar = createVfxFile("body", {
    name: "e2e-100x-parallel",
    playback: { frames: 20, fps: 24, mode: "oneshot" }
  });
  const bodyNode = filePar.graph.nodes.find(n => n.type === "body");
  bodyNode.data.assetId = extBody.id;
  filePar.graph.nodes.push(
    { id: "n_tr_erode", type: "trait", x: 200, y: 240, data: { assetId: extErode.id, params: {} } },
    { id: "n_tr_shock", type: "trait", x: 200, y: 340, data: { assetId: extShock.id, params: {} } }
  );
  filePar.graph.wires.push(
    { id: "w_tr_erode", from: "n_tr_erode", to: bodyNode.id, port: "trait" },
    { id: "w_tr_shock", from: "n_tr_shock", to: bodyNode.id, port: "trait" }
  );
  const projPar = compileVfxFile(filePar, registry);
  unregisterNodeParallelBackend();
  const seqPar = renderClip(projPar, registry);
  registerNodeParallelBackend();
  let parRes = null;
  try {
    parRes = renderClip(projPar, registry);
  } finally {
    unregisterNodeParallelBackend();
  }
  if (parRes) {
    for (let f = 0; f < seqPar.frames.length; f++) {
      if (!bytesEqual(parRes.frames[f].front, seqPar.frames[f].front) || !bytesEqual(parRes.frames[f].back, seqPar.frames[f].back)) {
        issues.push(`E2E parallel renderClip pixel mismatch vs sequential at frame ${f} for parametric shock_rings+fbm_erosion`);
        break;
      }
    }
  }
  timings.e2eMs = +(performance.now() - tE2e0).toFixed(2);
  timings.totalVerifyMs = +(performance.now() - tStart).toFixed(2);

  return {
    ok: issues.length === 0,
    counts: stats,
    timings,
    issueCount: issues.length,
    issues: issues.slice(0, 50)
  };
}

// @section cli_entry | 命令行入口打印 JSON 报告并在失败时返回非零退出码
function isMainEntry() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMainEntry()) {
  const report = verifyNodeLibrary100x();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
