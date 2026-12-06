import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { createRegistry, resolveCustomPaletteBatch, isBuiltinAssetRef, ASSET_TYPES, BUILTIN } from "../assets/registry.js";
import { mulberry32 } from "./math.js";
import {
  getCatalogAsset,
  getCatalogMeta,
  hasCatalogAsset,
  listAllCatalogAssets,
  listCuratedAssets,
  queryCatalogType
} from "../assets/catalog/index.js";
import { PIPELINE_MODES, MC_NODE_TYPES } from "./categories.js";
import { renderClip, renderClipFrame, renderClipFrames, remapLayerFrame } from "./pipeline.js";
import {
  compileVfxFile,
  createVfxFile,
  makeDefaultMcPostFxNode,
  makeDefaultMcShaderNode,
  validateVfxFile
} from "./vfx-file.js";
import { PALETTE_DERIVE_PRESETS, buildDerivedPalette, derivePaletteColors, hexListToRgb } from "./palette-derive.js";
import { inspectVfxRender } from "./inspector.js";
import { remixVfxFile } from "./remix.js";
import { bakeSeamlessCurlFlowmapRgba, bakeSeamlessNoiseRgba } from "./noise-baker.js";
import { encodePngRgba, encodePngRgbaCompositeSheet, encodeWavPcm16 } from "../node/media-encode.mjs";
import { extractAllBuiltinPalettes } from "../node/worker-pool.mjs";
import { compileMc3dScene } from "../mc3d/compiler.js";
import {
  buildBedrockPolyMeshGeo,
  buildLayerPreviewMeshes,
  buildSparkShardsPreviewMesh
} from "../mc3d/mesh-builder.js";
import { generateCommonHeader, generateEntityVertex, generatePostProcessShaders } from "../mc3d/glsl-templates.js";
import { generateEffectProfilesPy, generateModMainPy } from "../mc3d/python-templates.js";
import { exportVfxToMc3d } from "../mc3d/exporter.js";
import { validateMc3dExport } from "../mc3d/validator.js";
import { EMITTER_DEFAULTS, renderEmitterFrame } from "./emitter.js";
import { renderProjectileFrame } from "./projectile.js";
import { renderBeamFrame } from "./beam.js";
import { renderCustomShapeFrame } from "./custom-shape.js";
import { blendRgba, composeSurface } from "./compositor.js";
import { IndexSurface } from "./index-surface.js";
import {
  SR,
  addChestKick,
  addSweptWhoosh,
  biquadStereo,
  combStereo,
  createStereo,
  encodeStereoWavBlob,
  extractEnvelope,
  lutPowFromSqrt,
  masterLimit,
  mixStamp,
  POW078_LUT,
  sampleEnvelope
} from "../audio/dsp_core.js";
import { bakeClipAudio, composeAudio } from "../audio/clip-audio.js";
import { addEnvelopeFollowedBed, getElementKit } from "../audio/element_kits.js";
import { TRAIT_AUDIO_FX } from "../audio/trait_fx.js";
import { encodePng, encodePngSheet, encodeWav, prepareProject, renderPreview, renderToDir } from "../node/render.mjs";
import { withFileLock } from "../node/catalog-lock.mjs";

function litPixels(frames) {
  let total = 0;
  for (const frame of frames) {
    for (let i = 3; i < frame.front.length; i += 4) {
      if (frame.front[i] > 0) total++;
    }
  }
  return total;
}

test("layer cache invalidates when the registry asset changes", () => {
  const registry = createRegistry();
  const file = createVfxFile("impact", { name: "cache probe", playback: { frames: 6, fps: 24 } });
  const project = compileVfxFile(file, registry);
  const cache = new Map();

  const first = renderClip(project, registry, cache);
  const originalPixels = litPixels(first.frames);
  assert.ok(originalPixels > 0);

  registry.register("body", {
    id: "hit_burst",
    type: "body",
    name: "flat probe",
    durationSec: 0.8,
    draw(surf) {
      surf.put(64, 64, 6);
      return { headX: 64, headY: 64 };
    }
  });

  const second = renderClip(project, registry, cache);
  assert.notEqual(litPixels(second.frames), originalPixels);
});


test("single-frame preview matches the full composite", () => {
  const registry = createRegistry([], [{
    id: "glow_probe",
    type: "body",
    name: "glow probe",
    durationSec: 1,
    draw(surf) {
      surf.addLight(64, 64, 16, 0.8);
      return { headX: 64, headY: 64 };
    }
  }]);
  const project = {
    stage: { width: 128, height: 128 },
    clip: { frameCount: 1, fps: 24 },
    layers: [
      { id: "a", kind: "body", bodyId: "glow_probe", frameStart: 0, seed: 1 },
      { id: "b", kind: "body", bodyId: "glow_probe", frameStart: 0, seed: 1 }
    ]
  };
  const full = renderClip(project, registry);
  const preview = renderClipFrame(project, registry, 0);
  assert.deepEqual([...preview.front], [...full.frames[0].front]);
  assert.deepEqual([...preview.back], [...full.frames[0].back]);
});

test("compiler preserves playback lengths up to 240 frames", () => {
  const registry = createRegistry();
  const file = createVfxFile("blank", { playback: { frames: 240, fps: 24 } });
  const project = compileVfxFile(file, registry);
  assert.equal(project.clip.frameCount, 240);
});

test("validator rejects stage values outside the schema", () => {
  const file = createVfxFile("blank");
  assert.equal(validateVfxFile({ ...file, stage: { ...file.stage, scene: "invalid" } }).ok, false);
  assert.equal(validateVfxFile({ ...file, stage: { ...file.stage, zoom: 5 } }).ok, false);
  assert.equal(validateVfxFile({ ...file, stage: { ...file.stage, triggerFrame: 999 } }).ok, false);
});

test("short emitter loops reach half-phase at their last frame", () => {
  const layer = { seed: 7, emitter: { ...EMITTER_DEFAULTS, pattern: "orbit", center: [64, 64] } };
  const two = new IndexSurface(128, 128);
  renderEmitterFrame(two, layer, 1, 2);
  const four = new IndexSurface(128, 128);
  renderEmitterFrame(four, layer, 2, 4);
  assert.deepEqual(two.level, four.level);
  assert.deepEqual(two.light, four.light);
});
test("validator and render preparation reject ribbon nodes without geometry", () => {
  const registry = createRegistry();
  const file = createVfxFile("curve");
  const ribbon = file.graph.nodes.find(node => node.type === "ribbon");
  delete ribbon.data.geometry;

  const check = validateVfxFile(file, registry);
  assert.equal(check.ok, false);
  assert.match(check.errors.join(" "), /geometry\.center/);

  assert.throws(() => prepareProject(file), /Invalid VFX file/);

  const project = compileVfxFile(file, registry);
  assert.doesNotThrow(() => renderClipFrame(project, registry, 5));
});

test("render preparation validates palette IDs against registry and resolves embedded customPalettes", () => {
  const file = createVfxFile("curve");
  file.graph.nodes.find(node => node.type === "palette").data.assetId = "missing_custom_palette";
  assert.throws(() => prepareProject(file), /Invalid VFX file.*missing_custom_palette/);

  const withEmbedded = structuredClone(file);
  withEmbedded.customPalettes = [{
    id: "missing_custom_palette",
    name: "嵌入青焰",
    colors: ["#060c14", "#102438", "#1e4264", "#366c9c", "#5ca2d6", "#a2d6f8", "#f0fbff"]
  }];
  const prepDefault = prepareProject(withEmbedded);
  assert.ok(prepDefault.registry.get("palette", "missing_custom_palette"));
  assert.equal(prepDefault.project.layers[0].paletteId, "missing_custom_palette");

  const baseReg = createRegistry();
  const prepWithReg = prepareProject(withEmbedded, { registry: baseReg });
  assert.ok(prepWithReg.registry.get("palette", "missing_custom_palette"));
  assert.equal(prepWithReg.project.layers[0].paletteId, "missing_custom_palette");
});

test("validator rejects wire ports that do not match the source node", () => {
  const file = createVfxFile("curve");
  const wire = file.graph.wires.find(item => item.port === "texture");
  wire.port = "palette";

  const result = validateVfxFile(file, createRegistry());
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /不匹配/);
});

test("validator and renderer tolerate malformed custom shape curves", () => {
  const registry = createRegistry();
  const file = createVfxFile("blank");
  file.graph.nodes.push({
    id: "shape_bad",
    type: "custom_shape",
    x: 0,
    y: 0,
    data: { name: "bad shape", curves: [null, "bad"] }
  });

  const check = validateVfxFile(file, registry);
  assert.equal(check.ok, false);
  assert.match(check.errors.join(" "), /curves 包含非法条目/);

  const project = compileVfxFile(file, registry);
  assert.doesNotThrow(() => renderClipFrame(project, registry, 0));
});

function decodePng(buf) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  assert.deepEqual([...buf.subarray(0, 8)], sig);
  let off = 8;
  let w = 0, h = 0, bitDepth = 0, colorType = 0;
  let plte = null, trns = null;
  const idatParts = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    const crc = buf.readUInt32BE(off + 8 + len);
    if (typeof zlib.crc32 === "function") {
      assert.equal(crc, zlib.crc32(buf.subarray(off + 4, off + 8 + len)), `CRC mismatch on ${type}`);
    }
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "PLTE") {
      plte = data;
    } else if (type === "tRNS") {
      trns = data;
    } else if (type === "IDAT") {
      idatParts.push(data);
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  const rgba = new Uint8Array(w * h * 4);
  if (colorType === 6 && bitDepth === 8) {
    const stride = 1 + w * 4;
    for (let y = 0; y < h; y++) {
      assert.equal(raw[y * stride], 0);
      rgba.set(raw.subarray(y * stride + 1, (y + 1) * stride), y * w * 4);
    }
  } else if (colorType === 3) {
    const rowBytes = Math.ceil((w * bitDepth) / 8);
    const stride = 1 + rowBytes;
    const mask = (1 << bitDepth) - 1;
    const perByte = 8 / bitDepth;
    for (let y = 0; y < h; y++) {
      assert.equal(raw[y * stride], 0);
      for (let x = 0; x < w; x++) {
        const b = raw[y * stride + 1 + Math.floor(x / perByte)];
        const shift = 8 - bitDepth * ((x % perByte) + 1);
        const idx = (b >> shift) & mask;
        const o = (y * w + x) * 4;
        rgba[o] = plte[idx * 3];
        rgba[o + 1] = plte[idx * 3 + 1];
        rgba[o + 2] = plte[idx * 3 + 2];
        rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
  } else {
    throw new Error(`Unsupported PNG mode colorType=${colorType} bitDepth=${bitDepth}`);
  }
  return { w, h, bitDepth, colorType, rgba };
}

test("cross_flare produces visible flares without an attached element", () => {
  const registry = createRegistry();
  const base = createVfxFile("impact", { playback: { frames: 12, fps: 24 } });
  const without = compileVfxFile(base, registry);
  const withFlare = structuredClone(without);
  withFlare.layers[0].traits = [{ instanceId: "t_flare", traitId: "cross_flare", params: { flareLen: 36, count: 3 } }];

  const rWithout = renderClip(without, registry);
  const rWith = renderClip(withFlare, registry);
  assert.ok(litPixels(rWith.frames) > litPixels(rWithout.frames), "cross_flare should add flare pixels");
});

test("aiGenerated traits receive computed surface fields and edgeDist", () => {
  let sawEdgePoints = 0;
  let sawEdgeDist = false;
  const registry = createRegistry([], [{
    id: "ai_field_probe",
    type: "trait",
    stage: "surface",
    name: "ai probe",
    params: {},
    apply(surf) {
      sawEdgePoints = surf.edgePoints.length;
      for (let i = 0; i < surf.edgeDist.length; i++) {
        if (surf.edgeDist[i] > 0 && surf.edgeDist[i] < 10) { sawEdgeDist = true; break; }
      }
    }
  }]);
  const project = {
    stage: { width: 64, height: 64 },
    clip: { frameCount: 2, fps: 24 },
    layers: [{
      id: "b1", kind: "body", bodyId: "hit_burst", frameStart: 0, seed: 1,
      traits: [{ instanceId: "tr1", traitId: "ai_field_probe", params: {} }]
    }]
  };
  renderClip(project, registry);
  assert.ok(sawEdgePoints > 0);
  assert.equal(sawEdgeDist, true);
});

test("renderClipFrame matches renderClip for stateful shock_rings and high-ghost afterimage", () => {
  const registry = createRegistry();
  for (const trait of [
    { instanceId: "t1", traitId: "shock_rings", params: { power: 1.2, rings: 3 } },
    { instanceId: "t2", traitId: "afterimage", params: { ghosts: 6, decay: 0.78 } }
  ]) {
    const project = {
      stage: { width: 128, height: 128 },
      clip: { frameCount: 16, fps: 24 },
      layers: [{ id: "b1", kind: "body", bodyId: "hit_burst", paletteId: "aurum", frameStart: 0, seed: 42, traits: [trait] }]
    };
    const full = renderClip(project, registry);
    for (let f = 0; f < full.frameCount; f++) {
      const single = renderClipFrame(project, registry, f);
      assert.deepEqual([...single.front], [...full.frames[f].front], `${trait.traitId} front mismatch at frame ${f}`);
      assert.deepEqual([...single.back], [...full.frames[f].back], `${trait.traitId} back mismatch at frame ${f}`);
    }
  }
});

test("projectile, beam, and custom_shape call tex.sample with canonical finite object args", () => {
  const seen = [];
  const probeTex = {
    id: "probe_tex",
    type: "texture",
    timeline: () => ({ life: 0.5, reveal: 1, head: 1, tail: 0, thin: 1, erode: 0 }),
    sample(arg) {
      assert.equal(typeof arg, "object");
      assert.ok(Number.isFinite(arg.s) && Number.isFinite(arg.v) && Number.isFinite(arg.rel));
      assert.ok(Number.isFinite(arg.life) && Number.isFinite(arg.erode) && Number.isFinite(arg.seed));
      seen.push(arg.s);
      return 4;
    }
  };
  const legacyCalls = [];
  const legacyTex = {
    id: "legacy_tex",
    type: "texture",
    timeline: () => ({ life: 0.5, reveal: 1, head: 1, tail: 0, thin: 1, erode: 0 }),
    sample(u, v, ctx) {
      assert.ok(Number.isFinite(u) && Number.isFinite(v) && typeof ctx === "object");
      legacyCalls.push(u);
      return 3;
    }
  };

  const surf = new IndexSurface(64, 64);
  renderProjectileFrame(surf, { seed: 7, frameStart: 0, frameEnd: 8 }, probeTex, 4);
  assert.ok(seen.length > 0);
  const afterProj = seen.length;

  surf.clear();
  renderBeamFrame(surf, { seed: 7, frameStart: 0, chargeFrames: 1, holdFrames: 4, fadeFrames: 2 }, probeTex, 2);
  assert.ok(seen.length > afterProj);
  const afterBeam = seen.length;

  const reg = createRegistry([], [probeTex, legacyTex]);
  surf.clear();
  renderCustomShapeFrame(surf, {
    seed: 7,
    curves: [
      { mode: "freehand", brushId: "probe_tex", points: [[10, 32], [32, 20], [54, 32]], frameStart: 0, frameEnd: 8 },
      { mode: "ellipse", brushId: "probe_tex", cx: 32, cy: 32, rx: 14, ry: 10, frameStart: 0, frameEnd: 8 }
    ]
  }, reg, 4);
  assert.ok(seen.length > afterBeam);

  surf.clear();
  renderProjectileFrame(surf, { seed: 7, frameStart: 0, frameEnd: 8 }, legacyTex, 4);
  assert.ok(legacyCalls.length > 0);
});

test("validator rejects NaN, Infinity, self-loops, invalid wire targets, cycles, and accepts agent source", () => {
  const base = createVfxFile("curve", { source: "agent" });
  assert.equal(validateVfxFile(base).ok, true);

  assert.equal(validateVfxFile({ ...base, anchor: { ...base.anchor, scale: Number.NaN } }).ok, false);
  assert.equal(validateVfxFile({ ...base, anchor: { ...base.anchor, offset: [0, Number.POSITIVE_INFINITY] } }).ok, false);
  assert.equal(validateVfxFile({ ...base, stage: { ...base.stage, zoom: Number.NaN } }).ok, false);
  assert.equal(validateVfxFile({ ...base, meta: { ...base.meta, source: "bogus" } }).ok, false);

  const badNode = structuredClone(base);
  badNode.graph.nodes[0].x = Number.NaN;
  assert.equal(validateVfxFile(badNode).ok, false);

  const selfLoop = structuredClone(base);
  selfLoop.graph.wires.push({ id: "w_self", from: "n_pal_1", to: "n_pal_1", port: "palette" });
  assert.equal(validateVfxFile(selfLoop).ok, false);

  const dupWire = structuredClone(base);
  dupWire.graph.wires.push({ ...dupWire.graph.wires[0] });
  assert.equal(validateVfxFile(dupWire).ok, false);

  const badCycle = createVfxFile("blank");
  badCycle.graph.nodes.push(
    { id: "e1", type: "element", x: 0, y: 0, data: { assetId: "fire" } },
    { id: "t1", type: "trait", x: 10, y: 0, data: { assetId: "afterimage" } }
  );
  badCycle.graph.wires.push(
    { id: "w1", from: "e1", to: "t1", port: "element" },
    { id: "w2", from: "t1", to: "e1", port: "trait" }
  );
  assert.equal(validateVfxFile(badCycle).ok, false);

  // compileVfxFile honors custom_shape frameCount, ribbon brushId fallback, and survives NaN frame bounds
  const reg = createRegistry();
  const customFile = createVfxFile("blank", { playback: { frames: 10, fps: 24 } });
  customFile.graph.nodes.push({
    id: "cs1", type: "custom_shape", x: 0, y: 0,
    data: { name: "cs", frameCount: 36, curves: [{ mode: "freehand", points: [[10, 10], [40, 40]], frameStart: 0, frameEnd: Number.NaN }] }
  });
  const compiled = compileVfxFile(customFile, reg);
  assert.equal(compiled.clip.frameCount, 36);

  const brushFallback = createVfxFile("blank");
  brushFallback.graph.nodes.push({
    id: "r1", type: "ribbon", x: 0, y: 0,
    data: { name: "r", brushId: "ink_brush", frameStart: Number.NaN, frameEnd: Number.NaN }
  });
  const compiledBrush = compileVfxFile(brushFallback, reg);
  assert.equal(compiledBrush.layers[0].textureId, "ink_brush");
  assert.ok(Number.isInteger(compiledBrush.clip.frameCount) && compiledBrush.clip.frameCount >= 1);
});

test("IndexSurface handles odd/tiny dimensions, NaN/Infinity guards, and stale edgeDist hygiene", () => {
  assert.throws(() => new IndexSurface(0, 8), RangeError);
  assert.throws(() => new IndexSurface(8, -1), RangeError);

  const surf = new IndexSurface(5, 7);
  assert.equal(surf.index(Number.NaN, 3), -1);
  surf.put(Number.NaN, 3, 6);
  surf.putBehind(2, Number.NaN, 5);
  surf.line(1, 1, Number.POSITIVE_INFINITY, 2, 5);
  surf.disk(2, 2, Number.NaN, 5);
  surf.addLight(2, 2, 3, Number.NaN);
  surf.quadRibbon([1, 1], [Number.POSITIVE_INFINITY, 2], [3, 3], 1, 2, 1);
  surf.ring(2, 2, Number.POSITIVE_INFINITY, 2, 1);
  assert.equal(surf.level.some(v => v !== 0), false);
  assert.equal(surf.light.some(v => !Number.isFinite(v) || v !== 0), false);

  surf.put(2, 3, 6);
  surf.addDarkRim(2);
  surf.computeFields(10, true);
  assert.ok(surf.edgePoints.length > 0);
  assert.ok(surf.edgeDist.some(v => v < 255));

  // Emptying pixels and recomputing fields must not leave stale edgeDist
  surf.level.fill(0);
  surf.computeFields(10, true);
  assert.equal(surf.edgeDist.every(v => v === 255), true);

  // Compositor tolerates out-of-range direct level writes without throwing
  surf.level[3 * 5 + 2] = 9;
  const front = new Uint8ClampedArray(5 * 7 * 4);
  const back = new Uint8ClampedArray(5 * 7 * 4);
  const pal = [[0, 0, 0], [1, 1, 1], [2, 2, 2], [3, 3, 3], [4, 4, 4], [5, 5, 5], [255, 255, 255]];
  assert.doesNotThrow(() => composeSurface(surf, [pal], front, back, 0));
  assert.equal(front[(3 * 5 + 2) * 4], 255);
});

test("audio DSP handles NaN/Inf, short clips, negative phase offsets, and scratch re-entrancy", async () => {
  // encodeWav & encodeStereoWavBlob turn NaN into 0 (never -32768!)
  const nanL = new Float32Array([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.5]);
  const nanR = new Float32Array([Number.NaN, -1, 1, -0.5]);
  const wav = encodeWav(nanL, nanR, SR);
  assert.equal(wav.readInt16LE(44), 0, "NaN L sample must encode to 0, not -32768");
  assert.equal(wav.readInt16LE(46), 0, "NaN R sample must encode to 0, not -32768");
  assert.equal(wav.readInt16LE(48), 32767);
  assert.equal(wav.readInt16LE(52), -32768);

  const blob = encodeStereoWavBlob(nanL, nanR, SR);
  const blobBuf = Buffer.from(await blob.arrayBuffer());
  assert.equal(blobBuf.readInt16LE(44), 0);
  assert.equal(blobBuf.readInt16LE(46), 0);

  // Short-clip masterLimit (n=100, fadeStart=97 < fadeInEnd=100) does not double-process trailing samples or emit NaN
  const shortL = new Float32Array(100);
  const shortR = new Float32Array(100);
  for (let i = 0; i < 100; i++) {
    const s = Math.sin(i * 0.4) * 0.6;
    shortL[i] = s;
    shortR[i] = s;
  }
  shortL[10] = Number.NaN;
  masterLimit(shortL, shortR, 0.9);
  assert.equal(shortL.every(Number.isFinite), true);
  assert.equal(shortR.every(Number.isFinite), true);
  // Compare against a clean 100-sample sine: trailing sample 99 gets single fade-in * fade-out (not double tanh/ceiling)
  const refL = new Float32Array(100);
  const refR = new Float32Array(100);
  for (let i = 0; i < 100; i++) { refL[i] = Math.sin((i + 1) * 0.15) * 0.5; refR[i] = refL[i]; }
  const dcL = new Float32Array(refL);
  let x1 = 0, y1 = 0, peak = 0;
  for (let i = 0; i < 100; i++) {
    const d = dcL[i] - x1 + 0.996 * y1; x1 = dcL[i]; y1 = d; dcL[i] = d;
    peak = Math.max(peak, Math.abs(d));
  }
  const normGain = peak > 1.35 ? (1.35 / peak) : (peak > 0.05 && peak < 0.55 ? Math.min(1.6, 0.72 / peak) : 1.0);
  const expected99 = Math.tanh(dcL[99] * normGain * 1.08) * 0.9 * (99 / 120) * ((100 - 99) / 3);
  masterLimit(refL, refR, 0.9);
  assert.ok(Math.abs(refL[99] - expected99) < 1e-4, `expected ${expected99}, got ${refL[99]}`);

  // sampleEnvelope never extrapolates negative values on negative or NaN indices
  const env = { data: new Float32Array([0.1, 0.9]), hop: 100, sr: SR };
  assert.equal(sampleEnvelope(env, -500), env.data[0]);
  assert.equal(sampleEnvelope(env, Number.NaN), 0);
  assert.equal(lutPowFromSqrt(POW078_LUT, -0.5), 0);
  assert.equal(lutPowFromSqrt(POW078_LUT, 1.5), POW078_LUT[2048]);
  assert.equal(lutPowFromSqrt(POW078_LUT, Number.NaN), 0);

  // Primitive & filter NaN/short guards
  const tiny = createStereo(Number.NaN);
  assert.equal(tiny.len, 1);
  addChestKick(tiny.L, tiny.R, Number.NaN, 200, 40, 0.1);
  addSweptWhoosh(tiny.L, tiny.R, 0, 0.1, 400, -100);
  mixStamp(tiny.L, tiny.R, tiny.L, tiny.R, 0, 1, 0, 0);
  const filt = biquadStereo(shortL, shortR, "lowpass", Number.NaN, Number.NaN);
  assert.equal(filt.L.every(Number.isFinite), true);
  const comb = combStereo(shortL, shortR, Number.NaN, 1.5, 0.5);
  assert.equal(comb.L.every(Number.isFinite), true);

  // addEnvelopeFollowedBed handles negative phaseOffsetSec cleanly
  const bedL = new Float32Array(256), bedR = new Float32Array(256);
  addEnvelopeFollowedBed(bedL, bedR, getElementKit("fire"), extractEnvelope(shortL, shortR, SR, 16), 0.3, -0.25);
  assert.equal(bedL.every(Number.isFinite), true);

  // Every TRAIT_AUDIO_FX handles very short clips (n=1 and n=100) without NaN/throw
  for (const n of [1, 100]) {
    const dryL = new Float32Array(n).fill(0.2);
    const dryR = new Float32Array(n).fill(0.2);
    const dry = {
      L: dryL, R: dryR, len: n, sr: SR, durationSec: n / SR,
      impacts: [{ t: 0.001, strength: 0.9 }],
      peakSec: 0.001,
      env: extractEnvelope(dryL, dryR, SR, 16)
    };
    const wired = Object.keys(TRAIT_AUDIO_FX).map((traitId, i) => ({
      instanceId: `tr_${i}`, traitId, elementId: i % 2 === 0 ? "fire" : null, params: {}
    }));
    const wet = composeAudio(dry, wired, ["fire"]);
    assert.equal(wet.L.every(Number.isFinite), true, `NaN in wet.L for n=${n}`);
    assert.equal(wet.R.every(Number.isFinite), true, `NaN in wet.R for n=${n}`);
  }

  // Re-entrant custom audioFx calling composeAudio does not corrupt outer clip audio
  const registry = createRegistry([], [{
    id: "reentrant_audio_body",
    type: "body",
    name: "reentrant probe",
    durationSec: 0.25,
    audio: { material: "steel" },
    draw(surf) {
      surf.disk(32, 32, 6, 6);
      return { headX: 32, headY: 32, impact: 0.9, energy: 0.8 };
    },
    audioFx(L, R, ctx) {
      const innerDry = {
        L: new Float32Array(128).fill(0.3), R: new Float32Array(128).fill(0.3),
        len: 128, sr: ctx.sr, durationSec: 128 / ctx.sr,
        impacts: [], peakSec: 0, env: extractEnvelope(new Float32Array(128).fill(0.3), new Float32Array(128).fill(0.3), ctx.sr, 32)
      };
      const inner = composeAudio(innerDry, [{ instanceId: "x", traitId: "fbm_erosion", elementId: "ice", params: {} }], ["ice"]);
      for (let i = 0; i < Math.min(L.length, inner.L.length); i++) {
        L[i] += inner.L[i] * 0.5;
        R[i] += inner.R[i] * 0.5;
      }
    }
  }]);
  const proj = { stage: { width: 64, height: 64 }, clip: { frameCount: 6, fps: 24 }, layers: [{ id: "l1", kind: "body", bodyId: "reentrant_audio_body", frameStart: 0, seed: 1, traits: [] }] };
  const rendered = renderClip(proj, registry);
  const baked = bakeClipAudio(rendered, proj, registry);
  assert.equal(baked.wetL.every(Number.isFinite), true);
  assert.equal(baked.wetR.every(Number.isFinite), true);
});

test("PNG encoder round-trips 1-bit, 4-bit, 8-bit, and >256-color RGBA images including odd widths", () => {
  // 1-bit all-transparent odd width (5x3)
  const empty = new Uint8Array(5 * 3 * 4);
  const dEmpty = decodePng(encodePng(5, 3, empty));
  assert.equal(dEmpty.colorType, 3);
  assert.equal(dEmpty.bitDepth, 1);
  assert.deepEqual(dEmpty.rgba, empty);

  // 4-bit indexed (<=16 colors) odd width (7x5)
  const rgba4 = new Uint8Array(7 * 5 * 4);
  for (let i = 0; i < 7 * 5; i++) {
    const c = i % 5;
    if (c === 0) continue;
    rgba4[i * 4] = c * 50;
    rgba4[i * 4 + 1] = 255 - c * 40;
    rgba4[i * 4 + 2] = c * 30;
    rgba4[i * 4 + 3] = c === 1 ? 145 : 255;
  }
  const d4 = decodePng(encodePng(7, 5, rgba4));
  assert.equal(d4.colorType, 3);
  assert.equal(d4.bitDepth, 4);
  assert.deepEqual(d4.rgba, rgba4);

  // 8-bit indexed (17..256 colors) odd width (19x3)
  const rgba8 = new Uint8Array(19 * 3 * 4);
  for (let i = 0; i < 19 * 3; i++) {
    rgba8[i * 4] = (i * 4) & 255;
    rgba8[i * 4 + 1] = (i * 7) & 255;
    rgba8[i * 4 + 2] = 128;
    rgba8[i * 4 + 3] = 255;
  }
  const d8 = decodePng(encodePng(19, 3, rgba8));
  assert.equal(d8.colorType, 3);
  assert.equal(d8.bitDepth, 8);
  assert.deepEqual(d8.rgba, rgba8);

  // 32-bit RGBA fallback (>256 unique colors) odd width (17x17 = 289 unique colors)
  const rgba32 = new Uint8Array(17 * 17 * 4);
  for (let i = 0; i < 17 * 17; i++) {
    rgba32[i * 4] = i & 255;
    rgba32[i * 4 + 1] = (i >> 8) * 120 + (i % 17);
    rgba32[i * 4 + 2] = (i * 13) & 255;
    rgba32[i * 4 + 3] = 255;
  }
  const d32 = decodePng(encodePng(17, 17, rgba32));
  assert.equal(d32.colorType, 6);
  assert.equal(d32.bitDepth, 8);
  assert.deepEqual(d32.rgba, rgba32);

  // encodePngSheet odd width & multiple-of-4 width
  const fA = new Uint8Array(5 * 4 * 4); fA.set([255, 0, 0, 255], 0);
  const fB = new Uint8Array(5 * 4 * 4); fB.set([0, 255, 0, 255], (4 * 3 + 4) * 4);
  const sheetOdd = decodePng(encodePngSheet([fA, fB], 5, 4, 2));
  assert.equal(sheetOdd.w, 10);
  assert.equal(sheetOdd.h, 4);
  assert.deepEqual([...sheetOdd.rgba.subarray(0, 4)], [255, 0, 0, 255]);

  assert.throws(() => encodePng(0, 4, new Uint8Array(0)), RangeError);
  assert.throws(() => encodePng(4, 4, new Uint8Array(4)), RangeError);
  assert.throws(() => encodePngSheet([], 4, 4, 0), RangeError);
});

test("renderPreview, renderToDir, prepareProject, and catalog lock handle edge cases safely", () => {
  const file = createVfxFile("impact", { name: "edge_probe", playback: { frames: 6, fps: 24 } });
  const prev1 = renderPreview(file, { frameLimit: 1, scale: 2 });
  assert.equal(prev1.frames.length, 1);
  assert.equal(prev1.scale, 2);
  const decoded = decodePng(Buffer.from(prev1.png, "base64"));
  assert.equal(decoded.w, 256);
  assert.equal(decoded.h, 256);

  // Huge scale is clamped to prevent OOM
  const clamped = renderPreview(file, { frameLimit: 1, scale: 999 });
  assert.equal(clamped.scale, 8);

  // prepareProject rejects unsupported formats and malformed raw objects
  assert.throws(() => prepareProject({ format: "vfx-file/99" }), /Unsupported VFX format/);
  assert.throws(() => prepareProject({}), /Invalid compiled project/);

  // renderToDir sanitizes dangerous prefixes and stays inside outDir
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-core-test-"));
  try {
    const out = renderToDir(file, outDir, { prefix: "../evil\0name" });
    assert.ok(path.resolve(out.files.front).startsWith(path.resolve(outDir) + path.sep));
    assert.ok(fs.existsSync(out.files.front));

    // withFileLock verifies owner token before unlink (never unlinks another owner's lock)
    const lockPath = path.join(outDir, "owner.lock");
    withFileLock(lockPath, () => {
      // Simulate lock replaced by a different owner
      fs.writeFileSync(lockPath, "other-owner-token", "utf8");
    });
    assert.equal(fs.existsSync(lockPath), true);
    assert.equal(fs.readFileSync(lockPath, "utf8"), "other-owner-token");
    fs.unlinkSync(lockPath);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("MC3D registry assets, presets, schema 3D stage fields, and wire validation work cleanly", () => {
  assert.ok(ASSET_TYPES.includes("mc_shader"));
  assert.ok(ASSET_TYPES.includes("mc_postfx"));
  assert.deepEqual(PIPELINE_MODES, ["pixel", "mc3d"]);
  assert.equal(MC_NODE_TYPES.has("mc_shader"), true);
  assert.equal(MC_NODE_TYPES.has("mc_postfx"), true);

  const registry = createRegistry();
  assert.equal(registry.listCurated("mc_shader").length, 6);
  assert.equal(registry.listCurated("mc_postfx").length, 6);
  assert.equal(registry.list("mc_shader").length, 600);
  assert.equal(registry.list("mc_postfx").length, 600);
  assert.ok(registry.get("mc_shader", "mc_energy_mesh"));
  assert.ok(registry.get("mc_shader", "mc_ink_gold"));
  assert.ok(registry.get("mc_postfx", "mc_bloom"));
  assert.ok(registry.get("mc_postfx", "mc_depth_light"));

  const shNode = makeDefaultMcShaderNode("n_sh", "mc_hex_shield");
  assert.equal(shNode.type, "mc_shader");
  assert.equal(shNode.data.assetId, "mc_hex_shield");
  const ppNode = makeDefaultMcPostFxNode("n_pp", "mc_space_warp");
  assert.equal(ppNode.type, "mc_postfx");
  assert.equal(ppNode.data.assetId, "mc_space_warp");

  for (const preset of ["mc3d_slash", "mc3d_ink", "mc3d_beam"]) {
    const f = createVfxFile(preset, { name: `preset_${preset}` });
    assert.equal(f.pipeline, "mc3d");
    const check = validateVfxFile(f, registry);
    assert.equal(check.ok, true, `${preset} failed validation: ${check.errors.join("; ")}`);
    const compiled = compileVfxFile(f, registry);
    assert.ok(compiled.layers.length >= 1);
  }

  // Invalid pipeline, invalid 3D stage enums, and mismatched mc_shader wire ports are rejected
  const base = createVfxFile("mc3d_slash");
  assert.equal(validateVfxFile({ ...base, pipeline: "bogus" }, registry).ok, false);
  assert.equal(validateVfxFile({ ...base, stage: { ...base.stage, viewMode: "vr" } }, registry).ok, false);
  assert.equal(validateVfxFile({ ...base, stage: { ...base.stage, cameraMode: "orbit" } }, registry).ok, false);
  assert.equal(validateVfxFile({ ...base, stage: { ...base.stage, mcEnv: "nether" } }, registry).ok, false);
  assert.equal(validateVfxFile({ ...base, stage: { ...base.stage, debugPass: "wireframe" } }, registry).ok, false);

  const badPort = structuredClone(base);
  badPort.graph.wires.find(w => w.port === "shader").port = "palette";
  assert.equal(validateVfxFile(badPort, registry).ok, false);

  const badTarget = structuredClone(base);
  badTarget.graph.wires.push({ id: "w_bad_pp", from: "n_pp_1", to: "n_rib_1", port: "shader" });
  assert.equal(validateVfxFile(badTarget, registry).ok, false);
});

test("all discovered mc3d_*.vfx.json templates pass validateVfxFile, compileVfxFile, and compileMc3dScene", () => {
  const registry = createRegistry();
  const templatesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
  const templateNames = fs.readdirSync(templatesDir)
    .filter(name => name.startsWith("mc3d_") && name.endsWith(".vfx.json"))
    .sort();
  assert.ok(templateNames.length >= 4, `expected at least 4 mc3d templates, found ${templateNames.length}`);
  assert.ok(templateNames.includes("mc3d_cyber_rune_slash.vfx.json"));
  for (const name of templateNames) {
    const raw = JSON.parse(fs.readFileSync(path.join(templatesDir, name), "utf8"));
    const v = validateVfxFile(raw, registry);
    assert.equal(v.ok, true, `${name} failed validateVfxFile: ${v.errors.join("; ")}`);
    const compiled2d = compileVfxFile(raw, registry);
    assert.ok(compiled2d.layers.length >= 1, `${name} should compile layers`);
    const scene3d = compileMc3dScene(raw, registry);
    assert.equal(scene3d.pipeline, "mc3d");
    assert.equal(scene3d.layers.length, compiled2d.layers.length);
    assert.equal(scene3d.postfx.hasExplicitPostFx, true);
    assert.ok(scene3d.durationSec > 0);
  }
});

test("noise-baker and media-encode produce deterministic opaque textures and safe PNG/WAV buffers", () => {
  const noiseA = bakeSeamlessNoiseRgba(32, 1337);
  const noiseB = bakeSeamlessNoiseRgba(32, 1337);
  assert.equal(noiseA.length, 32 * 32 * 4);
  assert.deepEqual(noiseA, noiseB);
  for (let i = 3; i < noiseA.length; i += 4) {
    assert.equal(noiseA[i], 255, "noise alpha must be 255 (K-114)");
  }

  const flowA = bakeSeamlessCurlFlowmapRgba(32, 2048);
  const flowB = bakeSeamlessCurlFlowmapRgba(32, 2048);
  assert.equal(flowA.length, 32 * 32 * 4);
  assert.deepEqual(flowA, flowB);
  for (let i = 3; i < flowA.length; i += 4) {
    assert.equal(flowA[i], 255, "flowmap alpha must be 255 (K-114)");
  }

  assert.throws(() => bakeSeamlessNoiseRgba(0, 1), RangeError);
  assert.throws(() => bakeSeamlessNoiseRgba(5000, 1), RangeError);
  assert.throws(() => bakeSeamlessCurlFlowmapRgba(-8, 1), RangeError);
  assert.doesNotThrow(() => bakeSeamlessNoiseRgba(8, Number.NaN));

  const pngBuf = encodePngRgba(32, 32, noiseA);
  const decoded = decodePng(pngBuf);
  assert.equal(decoded.w, 32);
  assert.equal(decoded.h, 32);
  assert.equal(decoded.colorType, 6);
  assert.deepEqual(decoded.rgba, noiseA);
  assert.throws(() => encodePngRgba(0, 4, new Uint8Array(0)), RangeError);
  assert.throws(() => encodePngRgba(4, 4, new Uint8Array(8)), RangeError);

  const wavBuf = encodeWavPcm16(
    new Float32Array([Number.NaN, Number.POSITIVE_INFINITY, -1, 0.5]),
    new Float32Array([Number.NEGATIVE_INFINITY, 1, 0, -0.5]),
    44100
  );
  assert.equal(wavBuf.toString("ascii", 0, 4), "RIFF");
  assert.equal(wavBuf.toString("ascii", 8, 12), "WAVE");
  assert.equal(wavBuf.readInt16LE(44), 0, "NaN L sample must sanitize to 0");
  assert.equal(wavBuf.readInt16LE(46), 0, "-Inf R sample must sanitize to 0");
  assert.equal(wavBuf.readInt16LE(48), 0, "+Inf L sample must sanitize to 0");
  assert.equal(wavBuf.readInt16LE(50), 32767);
  assert.equal(wavBuf.readInt16LE(52), -32768);
});

test("mc3d compiler, mesh-builder, glsl-templates, and python-templates handle all layer kinds and edge inputs", () => {
  const registry = createRegistry();
  // Null registry & NaN playback resilience
  const malformed = createVfxFile("blank", { playback: { frames: Number.NaN, fps: Number.POSITIVE_INFINITY } });
  malformed.anchor.scale = Number.NaN;
  const fallbackScene = compileMc3dScene(malformed, null);
  assert.ok(fallbackScene.frameCount >= 1 && fallbackScene.fps >= 1);
  assert.equal(fallbackScene.postfx.bloom.enabled, true);

  // Build preview meshes across voxel volume and procedural modes (including beam & emitter imports from cc8c89f)
  for (const preset of ["mc3d_slash", "mc3d_beam", "projectile", "emitter", "impact"]) {
    const file = createVfxFile(preset);
    const scene = compileMc3dScene(file, registry);
    const layer = scene.layers[0];
    const voxelMesh = buildLayerPreviewMeshes(layer, scene);
    assert.ok(voxelMesh.vertexCount > 0 && voxelMesh.indexCount > 0);
    assert.equal(voxelMesh.pixelVolume, true);

    const procMesh = buildLayerPreviewMeshes(layer, scene, { proceduralOnly: true });
    assert.ok(procMesh.vertexCount > 0 && procMesh.indexCount > 0);
  }

  // Procedural custom_shape with valid curve should NOT append an extraneous fallback ground disc
  const customFile = createVfxFile("blank");
  customFile.graph.nodes.push({
    id: "cs1",
    type: "custom_shape",
    x: 0,
    y: 0,
    data: {
      name: "line",
      curves: [{ mode: "freehand", points: [[20, 64], [100, 64]], widthPeak: 12, frameStart: 0, frameEnd: 10 }]
    }
  });
  const csScene = compileMc3dScene(customFile, registry);
  const csMesh = buildLayerPreviewMeshes(csScene.layers[0], csScene, { proceduralOnly: true });
  assert.equal(csMesh.vertexCount, 4, "2-point polyline should produce exactly 4 vertices without fallback disc");
  assert.equal(csMesh.indexCount, 6);

  const sparks = buildSparkShardsPreviewMesh(24);
  assert.equal(sparks.vertexCount, 96);
  assert.equal(sparks.indexCount, 144);

  const geo = buildBedrockPolyMeshGeo("geometry.test_fx", { width: 12, height: 10 });
  assert.equal(geo.format_version, "1.12.0");
  assert.equal(geo["minecraft:geometry"][0].description.identifier, "geometry.test_fx");
  assert.ok(geo["minecraft:geometry"][0].bones[0].poly_mesh.polys.length > 1000);
  assert.throws(() => buildBedrockPolyMeshGeo(""), TypeError);

  // Template generators sanitize identifiers and emit valid ES100 / Python 2.7 contracts
  const commonH = generateCommonHeader("My-NS\n#include");
  assert.ok(commonH.startsWith("// __multiversion__"));
  assert.ok(!commonH.includes("\n#include"));
  const vert = generateEntityVertex("pixvfx", "demo", fallbackScene);
  assert.ok(vert.includes("WORLDVIEWPROJ") && vert.includes("VFX_TAG"));
  const pp = generatePostProcessShaders("pixvfx", "demo", fallbackScene);
  assert.ok(pp.ppMain.includes("0.22") && pp.ppCompose.includes("TEXTURE_3"));
  const modPy = generateModMainPy("pixvfx", "pixvfx_vfx");
  assert.ok(modPy.includes("@Mod.Binding"));
  const profPy = generateEffectProfilesPy([{ slug: 'a"b\nc', entityId: "ns:x", postName: "p", postPassMaterials: [], durationSec: Number.NaN }]);
  assert.ok(!profPy.includes("NaN"));
});

test("mc3d exporter and validator pass end-to-end on all discovered mc3d templates and reject unsafe paths/inputs", () => {
  const registry = createRegistry();
  const templatesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
  const mc3dNames = fs.readdirSync(templatesDir)
    .filter(name => name.startsWith("mc3d_") && name.endsWith(".vfx.json"))
    .sort();
  assert.ok(mc3dNames.length >= 4, `expected at least 4 mc3d templates, found ${mc3dNames.length}`);
  assert.ok(mc3dNames.includes("mc3d_cyber_rune_slash.vfx.json"));
  const files = mc3dNames.map(name => JSON.parse(fs.readFileSync(path.join(templatesDir, name), "utf8")));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-mc3d-test-"));
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-mc3d-outside-"));
  const outDir = path.join(tmpRoot, "pack_out");
  const longOutDir = path.join(tmpRoot, "pack_long");
  try {
    const res = exportVfxToMc3d(files, registry, { outDir, namespace: "testpack", allowedRoot: tmpRoot });
    assert.equal(res.ok, true, `MC3D export validation failed: ${res.validation.errors.join("; ")}`);
    assert.equal(res.effects.length, files.length);
    assert.equal(res.validation.checks.effectsChecked, files.length);
    assert.equal(res.validation.checks.noisePngsChecked, files.length * 2);
    assert.equal(res.validation.checks.pyFilesChecked, 6);
    assert.ok(fs.readFileSync(res.manifestPath, "utf8").length > 0);

    const inkEff = res.effects.find(e => e.slug === "mc3d_ink_gold_crescent");
    assert.equal(inkEff.isDualInk, true);

    const hexBeamEff = res.effects.find(e => e.slug === "mc3d_hex_aegis_beam");
    assert.ok(hexBeamEff, "mc3d_hex_aegis_beam must be exported");
    assert.equal(hexBeamEff.layerCount, 2);

    const cyberEff = res.effects.find(e => e.slug === "mc3d_cyber_rune_slash");
    assert.ok(cyberEff, "mc3d_cyber_rune_slash must be exported");

    // Synthetic 120-frame MC3D file preserves frameCount === 120 without truncation
    const longFile = structuredClone(files[0]);
    longFile.id = "mc3d_long_120";
    longFile.playback = { ...(longFile.playback || {}), frames: 120, fps: 24 };
    const longRes = exportVfxToMc3d([longFile], registry, { outDir: longOutDir, namespace: "testlong", allowedRoot: tmpRoot });
    assert.equal(longRes.ok, true, `120-frame MC3D export failed: ${longRes.validation.errors.join("; ")}`);
    assert.equal(longRes.effects[0].frameCount, 120);

    // Corrupt entity.material triggers .bak backup and clean recovery on re-export
    const entMatPath = path.join(outDir, "RP", "materials", "entity.material");
    fs.writeFileSync(entMatPath, "{corrupt json", "utf8");
    const res2 = exportVfxToMc3d([files[0]], registry, { outDir, namespace: "testpack", allowedRoot: tmpRoot });
    assert.equal(res2.ok, true);
    assert.equal(fs.readFileSync(`${entMatPath}.bak`, "utf8"), "{corrupt json");

    // Exporter rejects invalid inputs, path traversal, null bytes, reserved names, and allowedRoot escape
    assert.throws(() => exportVfxToMc3d([], registry, { outDir }), TypeError);
    assert.throws(() => exportVfxToMc3d([null], registry, { outDir }), TypeError);
    assert.throws(() => exportVfxToMc3d([files[0]], registry, { outDir: `${tmpRoot}/../escape` }), /traversal/i);
    assert.throws(() => exportVfxToMc3d([files[0]], registry, { outDir: `${outDir}\0bad` }), /null byte/i);
    assert.throws(() => exportVfxToMc3d([files[0]], registry, { outDir, namespace: "../evil" }), /Invalid namespace/i);
    assert.throws(() => exportVfxToMc3d([files[0]], registry, { outDir, namespace: "bad\0ns" }), /Invalid namespace/i);
    assert.throws(() => exportVfxToMc3d([files[0]], registry, { outDir, namespace: "CON" }), /Invalid namespace/i);
    assert.throws(() => exportVfxToMc3d([files[0]], registry, { outDir: outsideRoot, allowedRoot: tmpRoot }), /escapes allowedRoot/i);

    // Validator rejects invalid exportResult, path traversal, null bytes, out-of-root paths, and symlinks
    assert.equal(validateMc3dExport(null).ok, false);
    assert.equal(validateMc3dExport({ effects: [] }).ok, false);
    assert.equal(validateMc3dExport({ outDir: `${outDir}\0x`, effects: [res.effects[0]], sharedFiles: {} }).ok, false);
    assert.equal(validateMc3dExport({ outDir: `${tmpRoot}/../bad`, effects: [res.effects[0]], sharedFiles: {} }).ok, false);

    const badTraversalRes = {
      outDir,
      effects: [structuredClone(res.effects[0])],
      sharedFiles: {
        commonH: path.join(outDir, "RP", "shaders", "glsl", "testpack_vfx_common.h"),
        ppQuadVertex: path.join(outDir, "RP", "shaders", "glsl", "testpack_pp_quad.vertex"),
        entityMaterial: entMatPath,
        postMaterial: path.join(outDir, "RP", "materials", "postprocess.material"),
        soundDefs: path.join(outDir, "RP", "sounds", "sound_definitions.json"),
        pyFiles: []
      }
    };
    badTraversalRes.effects[0].files.geo = `${outDir}/../outside.json`;
    badTraversalRes.effects[0].files.entity = path.join(tmpRoot, "outside_entity.json");
    badTraversalRes.effects[0].files.noisePng = `${res.effects[0].files.noisePng}\0`;
    const travCheck = validateMc3dExport(badTraversalRes);
    assert.equal(travCheck.ok, false);
    assert.match(travCheck.errors.join("\n"), /Path traversal/);
    assert.match(travCheck.errors.join("\n"), /escapes export root/);
    assert.match(travCheck.errors.join("\n"), /Null byte/);

    // Symlink escape inside export directory is rejected by validator
    const outsideFile = path.join(tmpRoot, "outside_secret.txt");
    fs.writeFileSync(outsideFile, "// __multiversion__\n", "utf8");
    const symPath = path.join(outDir, "RP", "shaders", "glsl", "evil_link.h");
    fs.symlinkSync(outsideFile, symPath);
    const symCheck = validateMc3dExport({
      outDir,
      effects: [res.effects[0]],
      sharedFiles: { ...badTraversalRes.sharedFiles, commonH: symPath }
    });
    assert.equal(symCheck.ok, false);
    assert.match(symCheck.errors.join("\n"), /Symlink escapes export root/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test("WASM SIMD128 kernels and worker_threads parallel backend match single-threaded output bit-exactly", async () => {
  const {
    registerNodeParallelBackend,
    unregisterNodeParallelBackend,
    renderClipsParallel,
    renderPipelineBatchParallel,
    bakeClipsAudioParallel,
    renderPreviewsParallel,
    shutdownWorkerPool,
    getWorkerPoolInfo
  } = await import("../node/parallel.mjs");
  const { isWasmPixelReady } = await import("./wasm-pixel.js");
  const { getWasmNoisePng } = await import("./wasm-noise.js");
  const { HAS_WASM_AUDIO } = await import("../audio/wasm-audio.js");

  if (process.env.VFX_NO_WASM === "1") {
    assert.equal(isWasmPixelReady(), false, "pixel WASM should be disabled when VFX_NO_WASM=1");
    assert.equal(getWasmNoisePng(), null, "noise/png WASM should be disabled when VFX_NO_WASM=1");
    assert.equal(HAS_WASM_AUDIO, false, "audio WASM should be disabled when VFX_NO_WASM=1");
  } else {
    assert.equal(isWasmPixelReady(), true, "pixel WASM SIMD128 module should initialize on Node >= 20");
    assert.ok(getWasmNoisePng(), "noise/png WASM SIMD128 module should initialize on Node >= 20");
    assert.equal(HAS_WASM_AUDIO, true, "audio WASM SIMD128 module should initialize on Node >= 20");
  }

  const registry = createRegistry();
  const tplNames = [
    "aoe_nuclear.vfx.json",
    "attack_flame_slash.vfx.json",
    "movement_dash.vfx.json",
    "status_burn_aura.vfx.json"
  ];
  const tplDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../templates");
  const raws = tplNames.map(name => JSON.parse(fs.readFileSync(path.join(tplDir, name), "utf8")));
  const projs = raws.map(raw => compileVfxFile(raw, registry));

  // Sequential reference
  unregisterNodeParallelBackend();
  const seqClips = projs.map(p => renderClip(p, registry));
  const seqAudios = seqClips.map((r, i) => bakeClipAudio(r, projs[i], registry));
  const seqPreviews = raws.map(raw => renderPreview(raw, { frameLimit: 8, scale: 4 }));

  // Parallel sync + batch
  registerNodeParallelBackend();
  try {
    for (let i = 0; i < projs.length; i++) {
      const par = renderClip(projs[i], registry);
      assert.equal(par.frameCount, seqClips[i].frameCount);
      for (let f = 0; f < par.frameCount; f++) {
        assert.deepEqual(par.frames[f].front, seqClips[i].frames[f].front, `sync parallel front mismatch ${tplNames[i]} f=${f}`);
        assert.deepEqual(par.frames[f].back, seqClips[i].frames[f].back, `sync parallel back mismatch ${tplNames[i]} f=${f}`);
      }
      assert.deepEqual(par.telemetry, seqClips[i].telemetry, `sync parallel telemetry mismatch ${tplNames[i]}`);
    }

    const batchClips = renderClipsParallel(projs, registry);
    assert.equal(batchClips.length, projs.length);
    for (let i = 0; i < projs.length; i++) {
      for (let f = 0; f < batchClips[i].frameCount; f++) {
        assert.deepEqual(batchClips[i].frames[f].front, seqClips[i].frames[f].front, `batch clip front mismatch ${tplNames[i]} f=${f}`);
        assert.deepEqual(batchClips[i].frames[f].back, seqClips[i].frames[f].back, `batch clip back mismatch ${tplNames[i]} f=${f}`);
      }
    }

    const batchAudios = bakeClipsAudioParallel(
      seqClips.map((render, i) => ({ render, project: projs[i] })),
      registry
    );
    assert.equal(batchAudios.length, seqAudios.length);
    for (let i = 0; i < seqAudios.length; i++) {
      assert.equal(batchAudios[i].wetL.length, seqAudios[i].wetL.length);
      assert.deepEqual(batchAudios[i].wetL, seqAudios[i].wetL, `batch audio wetL mismatch ${tplNames[i]}`);
      assert.deepEqual(batchAudios[i].wetR, seqAudios[i].wetR, `batch audio wetR mismatch ${tplNames[i]}`);
    }

    const batchPreviews = renderPreviewsParallel(raws, { frameLimit: 8, scale: 4 });
    assert.equal(batchPreviews.length, seqPreviews.length);
    for (let i = 0; i < seqPreviews.length; i++) {
      assert.deepEqual(
        decodePng(Buffer.from(batchPreviews[i].png, "base64")).rgba,
        decodePng(Buffer.from(seqPreviews[i].png, "base64")).rgba,
        `batch preview mismatch ${tplNames[i]}`
      );
    }

    const batchFull = renderPipelineBatchParallel(raws);
    assert.equal(batchFull.length, raws.length);
    for (let i = 0; i < raws.length; i++) {
      assert.equal(batchFull[i].width, seqClips[i].width);
      assert.equal(batchFull[i].frameCount, seqClips[i].frameCount);
      assert.ok(batchFull[i].frontPng.length > 0 && batchFull[i].wav.length > 44);
    }

    // Custom non-built-in plugin must safely fall back to sequential execution without throwing
    let customCalled = 0;
    const customReg = createRegistry([], [
      {
        type: "texture",
        id: "custom_test_brush",
        name: "Custom Test Brush",
        timeline: registry.get("texture", "flame_ribbon").timeline,
        sample() { customCalled++; return 4; }
      }
    ]);
    const customProj = structuredClone(projs[1]);
    customProj.layers[0].textureId = "custom_test_brush";
    const customRes = renderClip(customProj, customReg);
    assert.ok(customCalled > 0, "custom plugin should execute via safe main-thread fallback");
    assert.equal(customRes.frameCount, customProj.clip.frameCount);

    // Shutdown and verify clean state
    shutdownWorkerPool();
    assert.equal(getWorkerPoolInfo().active, false);
  } finally {
    unregisterNodeParallelBackend();
    shutdownWorkerPool();
  }
});

test("MC3D regressions: namespace, frameCount sync, incremental array backup, symlink root, WAV/closure, GLSL guards", () => {
  const registry = createRegistry();

  // 1. Namespace validation rejects digit-leading / underscore-leading names
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-mc3d-reg-"));
  const outDir = path.join(tmpRoot, "pack_out");
  try {
    const slashFile = createVfxFile("mc3d_slash", { id: "slash_reg", name: "Slash Reg" });
    for (const badNs of ["123pack", "0abc", "_pack", "__test", "-dash", "   "]) {
      assert.throws(
        () => exportVfxToMc3d([slashFile], registry, { outDir, namespace: badNs, allowedRoot: tmpRoot }),
        /Invalid namespace/i,
        `expected namespace=${JSON.stringify(badNs)} to be rejected`
      );
    }

    // 2. compileMc3dScene frameCount parity with compileVfxFile & renderRes override
    const customShapeFile = createVfxFile("blank", { id: "cs_frames", name: "CS Frames", playback: { frames: 10, fps: 24 } });
    customShapeFile.graph.nodes.push({
      id: "cs_node",
      type: "custom_shape",
      x: 0,
      y: 0,
      data: { name: "cs", frameCount: 34, curves: [] }
    });
    const cs2d = compileVfxFile(customShapeFile, registry);
    const cs3d = compileMc3dScene(customShapeFile, registry);
    assert.equal(cs3d.frameCount, cs2d.clip.frameCount);
    assert.equal(cs3d.frameCount, 34);

    const shortBeamFile = createVfxFile("blank", { id: "beam_short", name: "Short Beam", playback: { frames: 4, fps: 24 } });
    shortBeamFile.graph.nodes.push({
      id: "bm_node",
      type: "beam",
      x: 0,
      y: 0,
      data: { name: "short", frameStart: 1, chargeFrames: 0, holdFrames: 1, fadeFrames: 1 }
    });
    const bm2d = compileVfxFile(shortBeamFile, registry);
    const bm3d = compileMc3dScene(shortBeamFile, registry);
    assert.equal(bm3d.frameCount, bm2d.clip.frameCount);
    assert.equal(bm3d.frameCount, 5);

    const overriddenScene = compileMc3dScene(shortBeamFile, registry, { frames: new Array(11) });
    assert.equal(overriddenScene.frameCount, 11);

    // Zero-active-layer blank file + multi-effect batch (exercises parallel worker path when VFX_WORKERS != 0)
    const blankFile = createVfxFile("blank", { id: "empty_fx", name: "Empty FX", playback: { frames: 20, fps: 24 } });
    const batchRes = exportVfxToMc3d([slashFile, customShapeFile, blankFile], registry, {
      outDir,
      namespace: "My-Pack2",
      allowedRoot: tmpRoot
    });
    assert.equal(batchRes.ok, true, `Batch export failed: ${batchRes.validation.errors.join("; ")}`);
    assert.equal(batchRes.namespace, "my_pack2");
    const emptyEff = batchRes.effects.find(e => e.slug === "empty_fx");
    const emptyFrag = fs.readFileSync(emptyEff.files.fragment, "utf8");
    assert.match(emptyFrag, /const float VFX_FRAME_COUNT = 1\.0;/);

    // 3. Incremental merge backs up and recovers from JSON arrays (top-level and nested)
    const entMatPath = path.join(outDir, "RP", "materials", "entity.material");
    const postMatPath = path.join(outDir, "RP", "materials", "postprocess.material");
    const soundDefsPath = path.join(outDir, "RP", "sounds", "sound_definitions.json");
    fs.writeFileSync(entMatPath, "[]", "utf8");
    fs.writeFileSync(postMatPath, '{"materials":[]}', "utf8");
    fs.writeFileSync(soundDefsPath, '{"sound_definitions":[]}', "utf8");

    const recoverRes = exportVfxToMc3d([slashFile], registry, { outDir, namespace: "my_pack2", allowedRoot: tmpRoot });
    assert.equal(recoverRes.ok, true, `Array recovery failed: ${recoverRes.validation.errors.join("; ")}`);
    assert.equal(fs.readFileSync(`${entMatPath}.bak`, "utf8"), "[]");
    assert.equal(fs.readFileSync(`${postMatPath}.bak`, "utf8"), '{"materials":[]}');
    assert.equal(fs.readFileSync(`${soundDefsPath}.bak`, "utf8"), '{"sound_definitions":[]}');
    const entMatParsed = JSON.parse(fs.readFileSync(entMatPath, "utf8"));
    assert.equal(Array.isArray(entMatParsed.materials), false);
    assert.ok(entMatParsed.materials[recoverRes.effects[0].materialKey]);

    // 4. Validator symlinked export root (simulating macOS /var -> /private/var) passes without false escape
    const symOutDir = path.join(tmpRoot, "sym_pack_out");
    fs.symlinkSync(outDir, symOutDir);
    const sharedFiles = {
      commonH: path.join(recoverRes.outDir, "RP", "shaders", "glsl", "my_pack2_vfx_common.h"),
      ppQuadVertex: path.join(recoverRes.outDir, "RP", "shaders", "glsl", "my_pack2_pp_quad.vertex"),
      entityMaterial: path.join(recoverRes.outDir, "RP", "materials", "entity.material"),
      postMaterial: path.join(recoverRes.outDir, "RP", "materials", "postprocess.material"),
      soundDefs: path.join(recoverRes.outDir, "RP", "sounds", "sound_definitions.json"),
      pyFiles: ["__init__.py", "modMain.py", "camera_view.py", "post_lease.py", "effect_profiles.py", "vfx_client_system.py"]
        .map(fn => path.join(recoverRes.outDir, "BP", "scripts", "my_pack2_vfx", fn))
    };
    const symRootCheck = validateMc3dExport({
      outDir: symOutDir,
      pkgName: "my_pack2_vfx",
      effects: recoverRes.effects,
      sharedFiles
    });
    assert.equal(symRootCheck.ok, true, `Symlinked root validation failed: ${symRootCheck.errors.join("; ")}`);

    // 5. Validator catches frameCount mismatch, corrupt WAV, entity reference closure breaks, and Python pkg mismatch
    const eff0 = recoverRes.effects[0];
    const origFrag = fs.readFileSync(eff0.files.fragment, "utf8");
    fs.writeFileSync(eff0.files.fragment, origFrag.replace(/const float VFX_FRAME_COUNT = [0-9.]+;/, "const float VFX_FRAME_COUNT = 99.0;"), "utf8");
    const badFramesCheck = validateMc3dExport({ outDir: symOutDir, pkgName: "my_pack2_vfx", effects: recoverRes.effects, sharedFiles });
    assert.equal(badFramesCheck.ok, false);
    assert.match(badFramesCheck.errors.join("\n"), /framesPng frame count mismatch/);
    fs.writeFileSync(eff0.files.fragment, origFrag, "utf8");

    const origWav = fs.readFileSync(eff0.files.wav);
    fs.writeFileSync(eff0.files.wav, Buffer.from("NOT_A_WAV_FILE_HEADER_12345678901234567890123456"), undefined);
    const badWavCheck = validateMc3dExport({ outDir: symOutDir, pkgName: "my_pack2_vfx", effects: recoverRes.effects, sharedFiles });
    assert.equal(badWavCheck.ok, false);
    assert.match(badWavCheck.errors.join("\n"), /Invalid WAV RIFF\/WAVE header/);
    fs.writeFileSync(eff0.files.wav, origWav);

    const origEntity = fs.readFileSync(eff0.files.entity, "utf8");
    const brokenEntity = JSON.parse(origEntity);
    brokenEntity["minecraft:client_entity"].description.materials.ghost = "missing_mat_name";
    brokenEntity["minecraft:client_entity"].description.render_controllers.push("controller.render.missing_rc");
    fs.writeFileSync(eff0.files.entity, JSON.stringify(brokenEntity, null, 2), "utf8");
    const badClosureCheck = validateMc3dExport({ outDir: symOutDir, pkgName: "my_pack2_vfx", effects: recoverRes.effects, sharedFiles });
    assert.equal(badClosureCheck.ok, false);
    assert.match(badClosureCheck.errors.join("\n"), /not found in entity\.material/);
    assert.match(badClosureCheck.errors.join("\n"), /not defined in render_controllers JSON/);
    fs.writeFileSync(eff0.files.entity, origEntity, "utf8");

    const modMainPath = sharedFiles.pyFiles.find(p => p.endsWith("modMain.py"));
    const clientSysPath = sharedFiles.pyFiles.find(p => p.endsWith("vfx_client_system.py"));
    const origModMain = fs.readFileSync(modMainPath, "utf8");
    const origClientSys = fs.readFileSync(clientSysPath, "utf8");
    fs.writeFileSync(modMainPath, origModMain.replaceAll("my_pack2_vfx", "_123pack_vfx"), "utf8");
    fs.writeFileSync(clientSysPath, origClientSys.replaceAll("my_pack2_vfx", "_123pack_vfx"), "utf8");
    const badPyPkgCheck = validateMc3dExport({ outDir: symOutDir, pkgName: "my_pack2_vfx", effects: recoverRes.effects, sharedFiles });
    assert.equal(badPyPkgCheck.ok, false);
    assert.match(badPyPkgCheck.errors.join("\n"), /modMain\.py.*does not match disk package/);
    assert.match(badPyPkgCheck.errors.join("\n"), /vfx_client_system\.py imports.*does not match disk package/);
    fs.writeFileSync(modMainPath, origModMain, "utf8");
    fs.writeFileSync(clientSysPath, origClientSys, "utf8");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 6. encodePngRgbaCompositeSheet input validation & valid round-trip
  const px2x2 = new Uint8ClampedArray(2 * 2 * 4);
  px2x2.set([255, 64, 32, 255], 0);
  const empty2x2 = new Uint8ClampedArray(2 * 2 * 4);
  const back2x2 = new Uint8ClampedArray(2 * 2 * 4);
  back2x2.set([0, 128, 255, 255], 4);
  const compSheet = decodePng(encodePngRgbaCompositeSheet(
    [{ front: px2x2, back: empty2x2 }, { front: px2x2, back: back2x2 }],
    2,
    2
  ));
  assert.equal(compSheet.w, 4);
  assert.equal(compSheet.h, 2);
  assert.deepEqual([...compSheet.rgba.subarray(0, 4)], [255, 64, 32, 255]);
  assert.throws(() => encodePngRgbaCompositeSheet(null, 2, 2), TypeError);
  assert.throws(() => encodePngRgbaCompositeSheet([], 2, 2), RangeError);
  assert.throws(() => encodePngRgbaCompositeSheet([{ front: px2x2, back: empty2x2 }], 0, 2), RangeError);
  assert.throws(() => encodePngRgbaCompositeSheet([{ front: px2x2, back: empty2x2 }], 2, 1.5), RangeError);
  assert.throws(() => encodePngRgbaCompositeSheet([null], 2, 2), TypeError);
  assert.throws(() => encodePngRgbaCompositeSheet([{ front: new Float32Array(16), back: empty2x2 }], 2, 2), TypeError);
  assert.throws(() => encodePngRgbaCompositeSheet([{ front: new Uint8Array(4), back: empty2x2 }], 2, 2), RangeError);

  // 7. GLSL post-process safety hardening & compiler null-registry postfx merge & worker-pool palette name pass-through
  const nullRegFile = createVfxFile("mc3d_slash");
  nullRegFile.graph.nodes.push({
    id: "n_pp_warp",
    type: "mc_postfx",
    x: 700,
    y: 400,
    data: { assetId: "mc_space_warp", params: { warpMode: "shock", strength: 0.9, radiusBlocks: Number.POSITIVE_INFINITY } }
  });
  nullRegFile.graph.nodes.push({
    id: "n_pp_imp",
    type: "mc_postfx",
    x: 700,
    y: 520,
    data: { assetId: "mc_impact_frame", params: { strength: 0.75 } }
  });
  const bloomNode = nullRegFile.graph.nodes.find(n => n.type === "mc_postfx" && n.data?.assetId === "mc_bloom");
  bloomNode.data.params = { gain: 2.6, threshold: Number.NaN };
  const dlNode = nullRegFile.graph.nodes.find(n => n.type === "mc_postfx" && n.data?.assetId === "mc_depth_light");
  dlNode.data.params = { radiusBlocks: 0, intensity: Number.NaN };

  const nullRegScene = compileMc3dScene(nullRegFile, null);
  assert.equal(nullRegScene.postfx.bloom.enabled, true);
  assert.equal(nullRegScene.postfx.bloom.gain, 2.6);
  assert.equal(nullRegScene.postfx.bloom.threshold, 0.36);
  assert.equal(nullRegScene.postfx.bloom.spread, 1.25);
  assert.equal(nullRegScene.postfx.spaceWarp.enabled, true);
  assert.equal(nullRegScene.postfx.spaceWarp.warpMode, "shock");
  assert.equal(nullRegScene.postfx.spaceWarp.strength, 0.9);
  assert.equal(nullRegScene.postfx.spaceWarp.radiusBlocks, 7.0);

  const ppSafe = generatePostProcessShaders("pixvfx", "safe_probe", {
    ...nullRegScene,
    postfx: {
      ...nullRegScene.postfx,
      bloom: { ...nullRegScene.postfx.bloom, threshold: Number.NaN, spread: Number.POSITIVE_INFINITY },
      depthLight: { ...nullRegScene.postfx.depthLight, enabled: true, radiusBlocks: 0, intensity: Number.NaN }
    }
  });
  for (const [k, code] of Object.entries(ppSafe)) {
    assert.equal(/\bNaN\b|\bInfinity\b/.test(code), false, `${k} must not contain NaN or Infinity`);
  }
  assert.equal(/\bnormalize\s*\(/.test(ppSafe.ppMain), false, "ppMain must not use bare normalize()");
  assert.match(ppSafe.ppMain, /vfxSafeNorm3\s*\(/);
  assert.match(ppSafe.ppMain, /max\s*\(\s*length\s*\(/);
  assert.match(ppSafe.ppMain, /float rad = max\s*\([^,]+,\s*0\.001\s*\)/);
  assert.equal(/atan\s*\(\s*dc\.y\s*,\s*dc\.x\s*\)/.test(ppSafe.ppMain), false, "impactFrame must guard atan away from (0,0)");

  const namedPalReg = createRegistry([
    {
      id: "custom_named_pal",
      name: "炽金自定义",
      colors: ["#000000", "#111111", "#333333", "#666666", "#999999", "#cccccc", "#ffffff"]
    }
  ]);
  const extractedPals = extractAllBuiltinPalettes(namedPalReg);
  assert.ok(Array.isArray(extractedPals));
  const foundPal = extractedPals.find(p => p.id === "custom_named_pal");
  assert.ok(foundPal);
  assert.equal(foundPal.name, "炽金自定义");
});

test("palette-derive guarantees Rec.709 monotonicity, determinism, presets, and invert behavior", () => {
  const azure = ["#070418", "#18104a", "#322596", "#2c6fe0", "#45dcff", "#bcf7ff", "#ffffff"];
  const luma = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

  // All 6 presets exist and produce 7 lowercase #rrggbb strings
  const expectedPresets = ["shift_warm", "shift_cool", "high_contrast", "negative", "cyber_shift", "golden_hour"];
  for (const preset of expectedPresets) {
    assert.ok(PALETTE_DERIVE_PRESETS[preset], `missing preset ${preset}`);
    const derived = derivePaletteColors(azure, { preset });
    assert.equal(derived.length, 7);
    for (const hex of derived) assert.match(hex, /^#[0-9a-f]{6}$/);
    const rgbs = hexListToRgb(derived);
    if (preset !== "negative") {
      for (let i = 1; i < 7; i++) {
        assert.ok(luma(rgbs[i]) >= luma(rgbs[i - 1]), `preset ${preset} broke Rec.709 monotonicity at index ${i}`);
      }
    } else {
      // Negative inverts dark-to-bright into bright-to-dark
      assert.ok(luma(rgbs[0]) > luma(rgbs[6]));
    }
  }

  // Extreme non-inverted transforms still uphold Rec.709 monotonicity
  const extremeA = derivePaletteColors(azure, { hueShift: 147, saturation: 2.2, temperature: -0.9, contrast: 2.4 });
  const extremeB = derivePaletteColors(azure, { hueShift: 147, saturation: 2.2, temperature: -0.9, contrast: 2.4 });
  assert.deepEqual(extremeA, extremeB, "derivePaletteColors must be deterministic");
  const extRgb = hexListToRgb(extremeA);
  for (let i = 1; i < 7; i++) {
    assert.ok(luma(extRgb[i]) >= luma(extRgb[i - 1]), `extreme transform broke monotonicity at ${i}`);
  }

  // buildDerivedPalette generates deterministic drv_<baseId>_<hex6> IDs
  const basePal = { id: "azure", name: "霁蓝", colors: azure };
  const p1 = buildDerivedPalette(basePal, { preset: "cyber_shift" });
  const p2 = buildDerivedPalette(basePal, { preset: "cyber_shift" });
  assert.deepEqual(p1, p2);
  assert.equal(p1.type, "palette");
  assert.match(p1.id, /^drv_azure_[0-9a-f]{6}$/);
  assert.equal(p1.rgb.length, 7);
  const customNamed = buildDerivedPalette(basePal, { hueShift: 45 }, { id: "my_custom_drv", name: "自定义派生" });
  assert.equal(customNamed.id, "my_custom_drv");
  assert.equal(customNamed.name, "自定义派生");
});

test("IndexSurface.applySymmetry supports mirrorX, mirrorY, and radialSymmetry with scratch reuse", () => {
  const W = 32, H = 32;
  const surf = new IndexSurface(W, H);

  // mirrorX: bilateral horizontal symmetry around W-1-x
  surf.put(6, 10, 5);
  surf.addLight(6, 10, 3, 0.8);
  surf.applySymmetry({ mirrorX: true });
  assert.equal(surf.level[10 * W + 6], 5);
  assert.equal(surf.level[10 * W + (W - 1 - 6)], 5);
  assert.ok(surf.light[10 * W + (W - 1 - 6)] > 0.7);

  // mirrorY: bilateral vertical symmetry around H-1-y and updates _lMaxY
  surf.clear();
  surf.put(8, 5, 6);
  surf.addLight(8, 5, 2, 0.9);
  surf.applySymmetry({ mirrorY: true });
  assert.equal(surf.level[5 * W + 8], 6);
  assert.equal(surf.level[(H - 1 - 5) * W + 8], 6);
  assert.ok(surf._lMaxY >= H - 1 - 5);
  assert.ok(surf.light[(H - 1 - 5) * W + 8] > 0.8);

  // radialSymmetry: 4-fold rotation around (W-1)/2, (H-1)/2
  surf.clear();
  surf.disk(24, 15, 2, 6);
  surf.addLight(24, 15, 3, 0.7);
  surf.applySymmetry({ radialSymmetry: 4 });
  const firstScratchRef = surf._symLevel;
  assert.ok(firstScratchRef instanceof Uint8Array);
  // 4 cardinal points around center (15.5, 15.5): right(24,15), top(15,7), left(7,16), bottom(16,24)
  assert.equal(surf.level[15 * W + 24], 6);
  assert.ok(surf.level[16 * W + 7] === 6 || surf.level[15 * W + 7] === 6);
  assert.ok(surf.level[7 * W + 15] === 6 || surf.level[7 * W + 16] === 6);
  assert.ok(surf.level[24 * W + 16] === 6 || surf.level[24 * W + 15] === 6);
  assert.ok(surf._lMinY <= 9 && surf._lMaxY >= 22);

  // Second call reuses scratch buffers without reallocating
  surf.applySymmetry({ radialSymmetry: 6 });
  assert.equal(surf._symLevel, firstScratchRef);
});

test("blendRgba covers over, max, add, subtract, mask modes and opacity scaling", () => {
  const makePx = (r, g, b, a) => new Uint8ClampedArray([r, g, b, a]);

  // over with opacity 0.5 onto transparent dst
  const dOver = makePx(0, 0, 0, 0);
  blendRgba(dOver, makePx(200, 100, 50, 255), "over", 0.5);
  assert.equal(dOver[0], 200);
  assert.ok(Math.abs(dOver[3] - 128) <= 1);

  // max picks per-channel maximum
  const dMax = makePx(100, 220, 40, 255);
  blendRgba(dMax, makePx(180, 50, 200, 255), "max", 1);
  assert.deepEqual([...dMax], [180, 220, 200, 255]);

  // add clamps at 255
  const dAdd = makePx(200, 150, 50, 255);
  blendRgba(dAdd, makePx(100, 150, 60, 255), "add", 1);
  assert.deepEqual([...dAdd], [255, 255, 110, 255]);

  // subtract reduces RGB and lowers alpha
  const dSub = makePx(200, 200, 200, 255);
  blendRgba(dSub, makePx(100, 100, 100, 255), "subtract", 1);
  assert.equal(dSub[0], 100);
  assert.ok(dSub[3] < 200 && dSub[3] > 0);

  // mask clips dst where src alpha is 0 and preserves where src alpha is 255
  const dMask = new Uint8ClampedArray([255, 100, 50, 255, 255, 100, 50, 255]);
  const sMask = new Uint8ClampedArray([0, 0, 0, 0, 10, 20, 30, 255]);
  blendRgba(dMask, sMask, "mask", 1);
  assert.deepEqual([...dMask.subarray(0, 4)], [0, 0, 0, 0]);
  assert.deepEqual([...dMask.subarray(4, 8)], [255, 100, 50, 255]);
});

test("pipeline multipliers (timeOffset, timeScale, seamlessLoop, symmetry, blend, paletteTransform) match across serial, cache, single-frame, sparse, and parallel", async () => {
  const { registerNodeParallelBackend, unregisterNodeParallelBackend, shutdownWorkerPool } = await import("../node/parallel.mjs");
  const registry = createRegistry();

  // vfx-file validation for new fields + customPalettes fix
  const file = createVfxFile("curve", { name: "mult_probe", playback: { frames: 20, fps: 24 } });
  file.customPalettes = [
    { id: "file_custom_pal", name: "文件内自定义", colors: ["#080814", "#1b1d3c", "#344075", "#5170b5", "#76b2ef", "#bbe4ff", "#ffffff"] }
  ];
  const palNode = file.graph.nodes.find(n => n.type === "palette");
  palNode.data.assetId = "file_custom_pal";
  palNode.data.derive = { preset: "shift_warm", hueShift: 15 };
  const ribNode = file.graph.nodes.find(n => n.type === "ribbon");
  ribNode.data.transform = { mirrorX: true, radialSymmetry: 4 };
  ribNode.data.blend = "add";
  ribNode.data.opacity = 0.8;
  ribNode.data.timeOffset = 3;
  ribNode.data.timeScale = 1.5;
  ribNode.data.seamlessLoop = true;

  const valOk = validateVfxFile(file, registry);
  assert.equal(valOk.ok, true, `expected customPalettes + multiplier fields valid: ${valOk.errors.join("; ")}`);

  // Reject invalid optional fields
  const badBlend = structuredClone(file);
  badBlend.graph.nodes.find(n => n.type === "ribbon").data.blend = "multiply";
  assert.equal(validateVfxFile(badBlend, registry).ok, false);
  const badScale = structuredClone(file);
  badScale.graph.nodes.find(n => n.type === "ribbon").data.timeScale = 0;
  assert.equal(validateVfxFile(badScale, registry).ok, false);
  const badRadial = structuredClone(file);
  badRadial.graph.nodes.find(n => n.type === "ribbon").data.transform.radialSymmetry = 99;
  assert.equal(validateVfxFile(badRadial, registry).ok, false);

  // Verify remapLayerFrame arithmetic
  const mapShift = remapLayerFrame({ layer: { kind: "ribbon", frameStart: 5, timeOffset: 4, timeScale: 1, seamlessLoop: false } }, 9, 20);
  assert.equal(mapShift.frame, 5);
  assert.equal(mapShift.secondaryFrame, null);
  const mapLoop = remapLayerFrame({ layer: { kind: "ribbon", frameStart: 5, timeOffset: 0, timeScale: 1, seamlessLoop: true } }, 0, 20);
  assert.equal(mapLoop.wrapped, true);
  assert.equal(mapLoop.frame, 0);
  assert.equal(mapLoop.secondaryFrame, 10);

  // Build 2-layer project combining stateless + stateful (afterimage + seamlessLoop + timeScale != 1) + custom blend/opacity/symmetry/derive
  const proj = {
    id: "mult_parity",
    name: "Multiplier Parity",
    stage: { width: 128, height: 128 },
    clip: { frameCount: 16, fps: 24 },
    layers: [
      {
        id: "l_base",
        kind: "ribbon",
        seed: 101,
        textureId: "crescent_blade",
        paletteId: "azure",
        paletteTransform: { preset: "cyber_shift" },
        frameStart: 2,
        frameEnd: 12,
        peakFrame: 7,
        geometry: ribNode.data.geometry,
        transform: { mirrorX: true, radialSymmetry: 3 },
        timeOffset: 2,
        timeScale: 1.25,
        seamlessLoop: true,
        traits: []
      },
      {
        id: "l_top",
        kind: "body",
        bodyId: "hit_burst",
        seed: 202,
        paletteId: "crimson",
        frameStart: 0,
        blend: "add",
        opacity: 0.75,
        timeOffset: 1,
        timeScale: 0.8,
        seamlessLoop: true,
        traits: [{ instanceId: "tr_ai", traitId: "afterimage", params: { ghosts: 3, decay: 0.75 } }]
      }
    ]
  };

  // Sequential reference
  unregisterNodeParallelBackend();
  const seq = renderClip(proj, registry);
  assert.ok(litPixels(seq.frames) > 0);

  // Layer-cache path bit-exact match
  const cache = new Map();
  const cachedRes = renderClip(proj, registry, cache);
  for (let f = 0; f < seq.frameCount; f++) {
    assert.deepEqual(cachedRes.frames[f].front, seq.frames[f].front, `layerCache front mismatch f=${f}`);
    assert.deepEqual(cachedRes.frames[f].back, seq.frames[f].back, `layerCache back mismatch f=${f}`);
  }

  // Single-frame & sparse frames bit-exact match
  const sparseIdx = [0, 3, 7, 15];
  const sparse = renderClipFrames(proj, registry, sparseIdx);
  for (let i = 0; i < sparseIdx.length; i++) {
    const f = sparseIdx[i];
    assert.deepEqual(sparse.frames[i].front, seq.frames[f].front, `sparse front mismatch f=${f}`);
    assert.deepEqual(sparse.frames[i].back, seq.frames[f].back, `sparse back mismatch f=${f}`);
    const single = renderClipFrame(proj, registry, f);
    assert.deepEqual(single.front, seq.frames[f].front, `single front mismatch f=${f}`);
    assert.deepEqual(single.back, seq.frames[f].back, `single back mismatch f=${f}`);
  }

  // Parallel backend (both stateless multi-layer with multipliers AND stateful+seamlessLoop fallback)
  const statelessProj = { ...proj, layers: [proj.layers[0], { ...proj.layers[1], traits: [] }] };
  const seqStateless = renderClip(statelessProj, registry);
  registerNodeParallelBackend();
  try {
    const parStateful = renderClip(proj, registry);
    const parStateless = renderClip(statelessProj, registry);
    for (let f = 0; f < seq.frameCount; f++) {
      assert.deepEqual(parStateful.frames[f].front, seq.frames[f].front, `parallel stateful+loop front mismatch f=${f}`);
      assert.deepEqual(parStateful.frames[f].back, seq.frames[f].back, `parallel stateful+loop back mismatch f=${f}`);
      assert.deepEqual(parStateless.frames[f].front, seqStateless.frames[f].front, `parallel stateless front mismatch f=${f}`);
      assert.deepEqual(parStateless.frames[f].back, seqStateless.frames[f].back, `parallel stateless back mismatch f=${f}`);
    }
    assert.deepEqual(parStateless.telemetry, seqStateless.telemetry);
  } finally {
    unregisterNodeParallelBackend();
    shutdownWorkerPool();
  }
});

test("inspector.js evaluates visual + audio telemetry, exact levelHistogram, scoring, and all warning codes", () => {
  const registry = createRegistry();
  const file = createVfxFile("curve", { name: "inspect_probe", playback: { frames: 16, fps: 24 } });
  const proj = compileVfxFile(file, registry);
  const render = renderClip(proj, registry);
  const audio = bakeClipAudio(render, proj, registry);

  const rep = inspectVfxRender(render, { audio, project: proj, registry, perFrame: true });
  assert.equal(rep.ok, true);
  assert.equal(rep.width, 128);
  assert.equal(rep.height, 128);
  assert.equal(rep.frameCount, render.frameCount);
  assert.equal(rep.visual.levelHistogram.length, 7);
  assert.ok(rep.visual.activeFrameCount > 0);
  assert.ok(rep.visual.uniqueColorCount > 1);
  assert.ok(rep.score >= 0 && rep.score <= 100);
  assert.ok(["S", "A", "B", "C", "D"].includes(rep.grade));
  assert.equal(rep.frames.length, render.frameCount);
  assert.ok(rep.audio && rep.audio.sampleRate === SR && rep.audio.clippingSamples === 0);

  // Fallback RGBA histogram (without project/registry)
  const fallbackRep = inspectVfxRender(render);
  assert.equal(fallbackRep.ok, true);
  assert.equal(fallbackRep.visual.levelHistogram.length, 7);
  assert.equal(fallbackRep.audio, undefined);

  // Trigger EMPTY_CLIP + AUDIO_SILENT
  const emptyFrame = () => ({ front: new Uint8ClampedArray(16 * 16 * 4), back: new Uint8ClampedArray(16 * 16 * 4) });
  const emptyRep = inspectVfxRender(
    { width: 16, height: 16, fps: 24, frames: [emptyFrame(), emptyFrame()] },
    { audio: { wetL: new Float32Array(256), wetR: new Float32Array(256), sr: 44100, impacts: [] } }
  );
  assert.equal(emptyRep.ok, false);
  const emptyCodes = new Set(emptyRep.warnings.map(w => w.code));
  assert.ok(emptyCodes.has("EMPTY_CLIP"));
  assert.ok(emptyCodes.has("AUDIO_SILENT"));

  // Trigger CANVAS_CLIPPING, HOT_CORE_OVERBLOWN, LOW_RIM_CONTRAST, LOOP_SEAM_POP, AUDIO_CLIPPING
  const f0 = new Uint8ClampedArray(16 * 16 * 4);
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const o = (y * 16 + x) * 4;
      f0[o] = 255; f0[o + 1] = 255; f0[o + 2] = 255; f0[o + 3] = 255;
    }
  }
  const f1 = new Uint8ClampedArray(16 * 16 * 4);
  for (let y = 8; y < 16; y++) {
    for (let x = 8; x < 16; x++) {
      const o = (y * 16 + x) * 4;
      f1[o] = 255; f1[o + 1] = 255; f1[o + 2] = 255; f1[o + 3] = 255;
    }
  }
  const clipAudioL = new Float32Array(64).fill(1.2);
  const clipAudioR = new Float32Array(64).fill(-1.1);
  const badRep = inspectVfxRender(
    { width: 16, height: 16, fps: 24, frames: [{ front: f0, back: new Uint8ClampedArray(16 * 16 * 4) }, { front: f1, back: new Uint8ClampedArray(16 * 16 * 4) }] },
    { audio: { wetL: clipAudioL, wetR: clipAudioR, sr: 44100, impacts: [] } }
  );
  const badCodes = new Set(badRep.warnings.map(w => w.code));
  assert.ok(badCodes.has("CANVAS_CLIPPING"), `missing CANVAS_CLIPPING in ${[...badCodes]}`);
  assert.ok(badCodes.has("HOT_CORE_OVERBLOWN"), `missing HOT_CORE_OVERBLOWN in ${[...badCodes]}`);
  assert.ok(badCodes.has("LOW_RIM_CONTRAST"), `missing LOW_RIM_CONTRAST in ${[...badCodes]}`);
  assert.ok(badCodes.has("LOOP_SEAM_POP"), `missing LOOP_SEAM_POP in ${[...badCodes]}`);
  assert.ok(badCodes.has("AUDIO_CLIPPING"), `missing AUDIO_CLIPPING in ${[...badCodes]}`);
});

test("remix.js generates deterministic, valid, non-mutating variants across all variation switches", () => {
  const registry = createRegistry();
  const src = createVfxFile("curve", { id: "remix_src", name: "基准斩击" });
  const srcSnapshot = structuredClone(src);
  const opts = {
    count: 5,
    seed: 4242,
    varySeed: true,
    varyPalette: true,
    varyElement: true,
    varyTrait: true,
    varySymmetry: true,
    varyTiming: true,
    hueShift: 45
  };

  const runA = remixVfxFile(src, registry, opts);
  const runB = remixVfxFile(src, registry, opts);

  assert.deepEqual(src, srcSnapshot, "remixVfxFile must not mutate source file");
  assert.equal(runA.ok, true, `variants failed validation: ${JSON.stringify(runA.variants.map(v => v.errors))}`);
  assert.equal(runA.count, 5);
  assert.equal(runA.sourceId, "remix_src");
  assert.equal(runA.seed, 4242);
  assert.deepEqual(runA, runB, "remixVfxFile must be 100% deterministic");

  for (const v of runA.variants) {
    assert.equal(v.valid, true, `variant ${v.index} errors: ${v.errors.join("; ")}`);
    assert.ok(v.changes.length >= 6);
    const compiled = compileVfxFile(v.file, registry);
    const single = renderClipFrame(compiled, registry, Math.min(8, compiled.clip.frameCount - 1));
    assert.equal(single.front.length, 128 * 128 * 4);
  }
});

test("mc3d compiler resolves fileObj.customPalettes and palette node data.derive", () => {
  const registry = createRegistry();
  const baseFile = createVfxFile("mc3d_slash", { id: "mc3d_drv_probe", name: "MC3D Derive Probe" });
  baseFile.customPalettes = [
    {
      id: "mc3d_file_pal",
      name: "秘境青焰",
      colors: ["#041214", "#0c2d33", "#185662", "#288ca0", "#4cd4eb", "#b8f4ff", "#f6ffff"]
    }
  ];
  const palNode = baseFile.graph.nodes.find(n => n.type === "palette");
  palNode.data.assetId = "mc3d_file_pal";

  const plainScene = compileMc3dScene(baseFile, registry);
  assert.equal(plainScene.layers[0].palette.id, "mc3d_file_pal");
  assert.equal(plainScene.layers[0].palette.colorsHex[0], "#041214");

  const derivedFile = structuredClone(baseFile);
  derivedFile.graph.nodes.find(n => n.type === "palette").data.derive = { preset: "shift_warm", hueShift: 30 };
  const derivedScene = compileMc3dScene(derivedFile, registry);
  const expectedHex = derivePaletteColors(baseFile.customPalettes[0].colors, { preset: "shift_warm", hueShift: 30 });
  assert.deepEqual(derivedScene.layers[0].palette.colorsHex, expectedHex);
  assert.notDeepEqual(derivedScene.layers[0].palette.midRgb, plainScene.layers[0].palette.midRgb);
});

test("chromatic_split copies dy padding rows so dirty scratch memory cannot leak across frames", () => {
  const registry = createRegistry();
  const trait = registry.get("trait", "chromatic_split");
  assert.ok(trait);

  const dirty = new IndexSurface(32, 32);
  dirty.level.fill(6);
  trait.apply(dirty, { impact: 0.9 }, { offset: 2, intensity: 1.0 });

  const makeProbe = () => {
    const s = new IndexSurface(32, 32);
    for (let y = 10; y <= 14; y++) {
      for (let x = 10; x <= 14; x++) {
        s.level[y * 32 + x] = 5;
        s.zone[y * 32 + x] = 1;
      }
    }
    return s;
  };

  const afterDirty = makeProbe();
  trait.apply(afterDirty, { impact: 0.9 }, { offset: 2, intensity: 1.0 });

  // Clean scratch by running on an empty-padded surface first, then compare bit-for-bit
  const cleanZero = new IndexSurface(32, 32);
  cleanZero.level[16 * 32 + 16] = 2;
  cleanZero.level[1 * 32 + 1] = 2;
  cleanZero.level[30 * 32 + 30] = 2;
  trait.apply(cleanZero, { impact: 0.9 }, { offset: 2, intensity: 1.0 });

  const afterClean = makeProbe();
  trait.apply(afterClean, { impact: 0.9 }, { offset: 2, intensity: 1.0 });

  assert.deepEqual(Array.from(afterDirty.level), Array.from(afterClean.level));
  // Specifically verify the row y = minY - dy (= 9) at x + dx (= 13..17) received highlight lv >= 5
  assert.ok(afterDirty.level[9 * 32 + 15] >= 5, `expected highlight on row minY-1, got ${afterDirty.level[9 * 32 + 15]}`);
});

test("all 26 templates and every built-in element, trait, texture, and body render with audio and inspect cleanly", () => {
  const registry = createRegistry();
  const templatesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
  const templateNames = fs.readdirSync(templatesDir).filter(f => f.endsWith(".vfx.json")).sort();
  assert.ok(templateNames.length >= 26, `expected >= 26 templates, got ${templateNames.length}`);
  assert.ok(templateNames.includes("status_frost_orbit.vfx.json"));

  for (const name of templateNames) {
    const raw = JSON.parse(fs.readFileSync(path.join(templatesDir, name), "utf8"));
    const check = validateVfxFile(raw, registry);
    assert.equal(check.ok, true, `${name} failed validateVfxFile: ${check.errors.join("; ")}`);

    const proj = compileVfxFile(raw, registry);
    const render = renderClip(proj, registry);
    let totalLit = 0;
    for (const frame of render.frames) {
      for (let i = 3; i < frame.front.length; i += 4) {
        if (frame.front[i] > 0 || frame.back[i] > 0) { totalLit++; break; }
      }
      if (totalLit > 0) break;
    }
    assert.ok(totalLit > 0, `${name} rendered completely empty frames`);

    const audio = bakeClipAudio(render, proj, registry);
    let peakAudio = 0;
    for (let i = 0; i < audio.wetL.length; i++) {
      const a = Math.max(Math.abs(audio.wetL[i]), Math.abs(audio.wetR[i]));
      if (a > peakAudio) peakAudio = a;
    }
    assert.ok(peakAudio > 1e-4, `${name} produced silent audio (peak=${peakAudio})`);

    const report = inspectVfxRender(render, { audio, project: proj, registry });
    const warnCodes = report.warnings.map(w => w.code);
    assert.equal(warnCodes.includes("AUDIO_SILENT"), false, `${name} triggered AUDIO_SILENT`);
    assert.equal(warnCodes.includes("LOOP_SEAM_POP"), false, `${name} triggered LOOP_SEAM_POP`);
  }

  // Every built-in element (11), trait (13), texture (9), and body (14) renders cleanly without throwing
  const elements = registry.list("element");
  const traits = registry.list("trait");
  const textures = registry.list("texture");
  const bodies = registry.list("body");
  assert.ok(elements.length >= 11);
  assert.ok(traits.length >= 13);
  assert.ok(textures.length >= 9);
  assert.ok(bodies.length >= 14);

  const baseCurve = compileVfxFile(createVfxFile("curve", { playback: { frames: 4, fps: 24 } }), registry);
  baseCurve.clip.frameCount = 4;
  const baseBody = compileVfxFile(createVfxFile("impact", { playback: { frames: 4, fps: 24 } }), registry);
  baseBody.clip.frameCount = 4;

  for (const el of elements) {
    const p = structuredClone(baseBody);
    p.layers[0].elementId = el.id;
    const r = renderClip(p, registry);
    assert.equal(r.frames.length, 4, `element ${el.id} frame count`);
  }
  for (const tr of traits) {
    const p = structuredClone(baseBody);
    p.layers[0].traits = [{ instanceId: `tr_${tr.id}`, traitId: tr.id, params: {} }];
    const r = renderClip(p, registry);
    assert.equal(r.frames.length, 4, `trait ${tr.id} frame count`);
  }
  for (const tex of textures) {
    const p = structuredClone(baseCurve);
    p.layers[0].textureId = tex.id;
    const r = renderClip(p, registry);
    assert.equal(r.frames.length, 4, `texture ${tex.id} frame count`);
  }
  for (const body of bodies) {
    const p = structuredClone(baseBody);
    p.layers[0].bodyId = body.id;
    const r = renderClip(p, registry);
    assert.equal(r.frames.length, 4, `body ${body.id} frame count`);
  }
});

test("WASM SIMD128 and pure-JS (VFX_NO_WASM=1) produce bit-identical pixels/noise and matching audio DSP", async () => {
  const templatesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
  const parityTemplates = [
    "cast_magic_sigil.vfx.json",
    "impact_ice_shatter.vfx.json",
    "attack_flame_slash.vfx.json",
    "attack_wind_gale.vfx.json",
    "attack_crescent.vfx.json"
  ];
  const coreDir = path.dirname(fileURLToPath(import.meta.url));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-wasm-parity-"));
  const childOutPath = path.join(tmpDir, "child-result.json");
  const parentDisabledWasm = process.env.VFX_NO_WASM === "1";

  const sha256 = buf => crypto.createHash("sha256").update(buf).digest("hex");

  try {
    // Run in-process reference (WASM enabled unless parent was launched with VFX_NO_WASM=1)
    const registry = createRegistry();
    const localNoiseHash = sha256(bakeSeamlessNoiseRgba(32, 1337));
    const localFlowHash = sha256(bakeSeamlessCurlFlowmapRgba(32, 2048));
    const localData = {};

    for (const name of parityTemplates) {
      const raw = JSON.parse(fs.readFileSync(path.join(templatesDir, name), "utf8"));
      const proj = compileVfxFile(raw, registry);
      const render = renderClip(proj, registry);
      const audio = bakeClipAudio(render, proj, registry);
      const frameHasher = crypto.createHash("sha256");
      for (const f of render.frames) {
        frameHasher.update(f.front);
        frameHasher.update(f.back);
      }
      localData[name] = {
        pixelHash: frameHasher.digest("hex"),
        dryL: audio.dryL,
        dryR: audio.dryR,
        wetL: audio.wetL,
        wetR: audio.wetR
      };
    }

    // Spawn opposite-mode child process (pure JS when parent uses WASM, or WASM when parent uses pure JS)
    const childScript = `
      import fs from "node:fs";
      import path from "node:path";
      import crypto from "node:crypto";
      import { pathToFileURL } from "node:url";

      const coreDir = ${JSON.stringify(coreDir)};
      const templatesDir = ${JSON.stringify(templatesDir)};
      const names = ${JSON.stringify(parityTemplates)};
      const outPath = ${JSON.stringify(childOutPath)};

      const { createRegistry } = await import(pathToFileURL(path.join(coreDir, "..", "assets", "registry.js")).href);
      const { compileVfxFile } = await import(pathToFileURL(path.join(coreDir, "vfx-file.js")).href);
      const { renderClip } = await import(pathToFileURL(path.join(coreDir, "pipeline.js")).href);
      const { bakeClipAudio } = await import(pathToFileURL(path.join(coreDir, "..", "audio", "clip-audio.js")).href);
      const { bakeSeamlessNoiseRgba, bakeSeamlessCurlFlowmapRgba } = await import(pathToFileURL(path.join(coreDir, "noise-baker.js")).href);
      const { isWasmPixelReady } = await import(pathToFileURL(path.join(coreDir, "wasm-pixel.js")).href);
      const { getWasmNoisePng } = await import(pathToFileURL(path.join(coreDir, "wasm-noise.js")).href);
      const { HAS_WASM_AUDIO } = await import(pathToFileURL(path.join(coreDir, "..", "audio", "wasm-audio.js")).href);

      const sha256 = buf => crypto.createHash("sha256").update(buf).digest("hex");
      const toB64 = f32 => Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength).toString("base64");

      const registry = createRegistry();
      const templates = {};
      for (const name of names) {
        const raw = JSON.parse(fs.readFileSync(path.join(templatesDir, name), "utf8"));
        const proj = compileVfxFile(raw, registry);
        const render = renderClip(proj, registry);
        const audio = bakeClipAudio(render, proj, registry);
        const frameHasher = crypto.createHash("sha256");
        for (const f of render.frames) {
          frameHasher.update(f.front);
          frameHasher.update(f.back);
        }
        templates[name] = {
          pixelHash: frameHasher.digest("hex"),
          dryL: toB64(audio.dryL),
          dryR: toB64(audio.dryR),
          wetL: toB64(audio.wetL),
          wetR: toB64(audio.wetR)
        };
      }
      fs.writeFileSync(outPath, JSON.stringify({
        wasmPixel: isWasmPixelReady(),
        wasmNoise: Boolean(getWasmNoisePng()),
        wasmAudio: Boolean(HAS_WASM_AUDIO),
        noiseHash: sha256(bakeSeamlessNoiseRgba(32, 1337)),
        flowHash: sha256(bakeSeamlessCurlFlowmapRgba(32, 2048)),
        templates
      }), "utf8");
    `;

    const childEnv = {
      ...process.env,
      VFX_NO_WASM: parentDisabledWasm ? "0" : "1",
      VFX_WORKERS: "0"
    };
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], {
      env: childEnv,
      encoding: "utf8",
      timeout: 30000
    });
    assert.equal(res.status, 0, `parity child failed: ${res.stderr || res.stdout}`);

    const child = JSON.parse(fs.readFileSync(childOutPath, "utf8"));
    if (parentDisabledWasm) {
      assert.equal(child.wasmPixel, true);
      assert.equal(child.wasmNoise, true);
      assert.equal(child.wasmAudio, true);
    } else {
      assert.equal(child.wasmPixel, false);
      assert.equal(child.wasmNoise, false);
      assert.equal(child.wasmAudio, false);
    }

    assert.equal(localNoiseHash, child.noiseHash, "seamless noise must be bit-identical between WASM and JS");
    assert.equal(localFlowHash, child.flowHash, "curl flowmap must be bit-identical between WASM and JS");

    const fromB64 = b64 => {
      const buf = Buffer.from(b64, "base64");
      const copy = new Uint8Array(buf.length);
      copy.set(buf);
      return new Float32Array(copy.buffer);
    };

    for (const name of parityTemplates) {
      const loc = localData[name];
      const rem = child.templates[name];
      assert.equal(loc.pixelHash, rem.pixelHash, `pixel frames must be bit-identical for ${name}`);

      const remDryL = fromB64(rem.dryL);
      const remDryR = fromB64(rem.dryR);
      const remWetL = fromB64(rem.wetL);
      const remWetR = fromB64(rem.wetR);
      assert.equal(loc.dryL.length, remDryL.length, `dryL length mismatch for ${name}`);
      assert.equal(loc.wetL.length, remWetL.length, `wetL length mismatch for ${name}`);

      let dryMaxDiff = 0;
      for (let i = 0; i < loc.dryL.length; i++) {
        const dL = Math.abs(loc.dryL[i] - remDryL[i]);
        const dR = Math.abs(loc.dryR[i] - remDryR[i]);
        if (dL > dryMaxDiff) dryMaxDiff = dL;
        if (dR > dryMaxDiff) dryMaxDiff = dR;
      }
      assert.ok(dryMaxDiff < 1e-4, `${name} dry audio maxDiff=${dryMaxDiff} >= 1e-4`);

      let wetSqSum = 0;
      for (let i = 0; i < loc.wetL.length; i++) {
        const dL = loc.wetL[i] - remWetL[i];
        const dR = loc.wetR[i] - remWetR[i];
        wetSqSum += dL * dL + dR * dR;
      }
      const wetRmsDiff = Math.sqrt(wetSqSum / Math.max(1, loc.wetL.length * 2));
      assert.ok(wetRmsDiff < 1e-4, `${name} wet audio rmsDiff=${wetRmsDiff} >= 1e-4`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Wave 1/2A fixes: compiler playback/anchor/satScale, strict validator, inspector opacity:0, lightShift ID, remix customPalettes/pools, parallel impacts & registry merge", async () => {
  const registry = createRegistry();

  // 1. compileVfxFile preserves playback/anchor and canonicalizes satScale -> saturation
  const srcFile = createVfxFile("curve", {
    id: "wave_compile_probe",
    name: "Wave Compile Probe",
    playback: { frames: 20, fps: 30, mode: "loop" },
    anchor: { type: "ground", offset: [12, -16], scale: 1.5 }
  });
  const palNode = srcFile.graph.nodes.find(n => n.type === "palette");
  palNode.data.derive = { satScale: 1.35, hueShift: 15 };
  const ribNode = srcFile.graph.nodes.find(n => n.type === "ribbon");
  ribNode.data.paletteTransform = { satScale: 1.25 };
  const compiled = compileVfxFile(srcFile, registry);
  assert.deepEqual(compiled.playback, { fps: 30, frames: 20, mode: "loop" });
  assert.deepEqual(compiled.anchor, { type: "ground", offset: [12, -16], scale: 1.5 });
  assert.equal(compiled.layers[0].paletteTransform.saturation, 1.25);
  assert.equal(compiled.layers[0].paletteTransform.satScale, undefined);
  assert.equal(compiled.layers[0].paletteTransform.hueShift, 15);

  // 2. validateVfxFile rejects bad customPalettes, invalid projectile/emitter enums, frameStart > frameEnd, and mc_shader in pixel pipeline
  const badCpNotArr = { ...createVfxFile("impact"), customPalettes: "nope" };
  assert.equal(validateVfxFile(badCpNotArr, registry).ok, false);

  const badCpEmpty = { ...createVfxFile("impact"), customPalettes: [{ id: "cp_empty" }] };
  assert.equal(validateVfxFile(badCpEmpty, registry).ok, false);

  const badCpColors = { ...createVfxFile("impact"), customPalettes: [{ id: "cp_bad", colors: ["#111111", "not_hex"] }] };
  assert.equal(validateVfxFile(badCpColors, registry).ok, false);

  const badProj = createVfxFile("projectile");
  const projNode = badProj.graph.nodes.find(n => n.type === "projectile");
  projNode.data.shape = "laser_cube";
  projNode.data.path = "zigzag";
  projNode.data.easing = "bounce";
  const projCheck = validateVfxFile(badProj, registry);
  assert.equal(projCheck.ok, false);
  assert.match(projCheck.errors.join("\n"), /shape 无效/);
  assert.match(projCheck.errors.join("\n"), /path 无效/);
  assert.match(projCheck.errors.join("\n"), /easing 无效/);

  const badEmit = createVfxFile("emitter");
  badEmit.graph.nodes.find(n => n.type === "emitter").data.pattern = "tornado";
  assert.equal(validateVfxFile(badEmit, registry).ok, false);

  const badFrames = createVfxFile("curve");
  const badRib = badFrames.graph.nodes.find(n => n.type === "ribbon");
  badRib.data.frameStart = 12;
  badRib.data.frameEnd = 4;
  assert.equal(validateVfxFile(badFrames, registry).ok, false);

  const pixelWithMcShader = createVfxFile("curve");
  pixelWithMcShader.pipeline = "pixel";
  pixelWithMcShader.graph.nodes.push(makeDefaultMcShaderNode("n_mc_bad", "molten_emissive", 100, 100));
  pixelWithMcShader.graph.wires.push({ id: "w_mc_bad", from: "n_mc_bad", to: pixelWithMcShader.graph.nodes.find(n => n.type === "ribbon").id, port: "shader" });
  const mcCheck = validateVfxFile(pixelWithMcShader, registry);
  assert.equal(mcCheck.ok, false);
  assert.match(mcCheck.errors.join("\n"), /pixel 管线不支持 mc_shader/);
  assert.match(mcCheck.errors.join("\n"), /pixel 管线不支持 shader 连线/);

  // 3. inspector.js skips opacity: 0 layers in exact white-box levelHistogram
  const invisibleProj = {
    stage: { width: 32, height: 32 },
    clip: { frameCount: 2, fps: 24 },
    layers: [{
      id: "hidden_alpha_layer",
      kind: "body",
      bodyId: "hit_burst",
      paletteId: "azure",
      frameStart: 0,
      seed: 1,
      opacity: 0
    }]
  };
  const invRender = renderClip(invisibleProj, registry);
  const invReport = inspectVfxRender(invRender, { project: invisibleProj, registry });
  assert.deepEqual(invReport.visual.levelHistogram, [32 * 32 * 2, 0, 0, 0, 0, 0, 0]);

  // 4. palette-derive.js includes lightShift in derived ID
  const basePal = registry.get("palette", "azure");
  const d0 = buildDerivedPalette(basePal, { hueShift: 10, lightShift: 0 });
  const d1 = buildDerivedPalette(basePal, { hueShift: 10, lightShift: 0.15 });
  assert.notEqual(d0.id, d1.id, "lightShift must change derived palette ID");

  // 5. remixVfxFile supports embedded customPalettes & 11-element / 13-trait fallback pools when registry=null
  const embFile = createVfxFile("curve", { id: "emb_remix_src", name: "嵌入色板变体" });
  embFile.customPalettes = [{
    id: "emb_custom_pal",
    name: "嵌入苍炎",
    colors: ["#080a12", "#142038", "#243c64", "#3c68a4", "#64a0e0", "#a8d8ff", "#f2fbff"]
  }];
  const embRemix = remixVfxFile(embFile, registry, {
    count: 2,
    seed: 17,
    palettes: ["emb_custom_pal"]
  });
  assert.equal(embRemix.ok, true, JSON.stringify(embRemix.variants.map(v => v.errors)));
  assert.equal(embRemix.variants[0].file.graph.nodes.find(n => n.type === "palette").data.assetId, "emb_custom_pal");

  const fallbackRemix = remixVfxFile(createVfxFile("curve"), null, {
    count: 13,
    seed: 9001,
    varyElement: true,
    varyTrait: true
  });
  assert.equal(fallbackRemix.ok, true);
  const seenElements = new Set(
    fallbackRemix.variants.map(v => v.file.graph.nodes.find(n => n.type === "element")?.data?.assetId).filter(Boolean)
  );
  const seenTraits = new Set(
    fallbackRemix.variants.flatMap(v => v.file.graph.nodes.filter(n => n.type === "trait").map(n => n.data?.assetId)).filter(Boolean)
  );
  assert.equal(seenElements.size, 11, `expected all 11 fallback elements, got ${[...seenElements].join(",")}`);
  assert.equal(seenTraits.size, 13, `expected all 13 fallback traits, got ${[...seenTraits].join(",")}`);

  // 6. renderPipelineBatchParallel returns real impacts & merges customPalettes when opts.registry is passed
  const { renderPipelineBatchParallel, shutdownWorkerPool } = await import("../node/parallel.mjs");
  const batchFileA = createVfxFile("impact", { id: "par_imp_a", playback: { frames: 12, fps: 24 } });
  batchFileA.customPalettes = [{
    id: "par_inline_pal",
    name: "并行嵌入色板",
    colors: ["#0b0408", "#200c16", "#42182c", "#742c4c", "#b04874", "#e48ab0", "#ffebf4"]
  }];
  batchFileA.graph.nodes.find(n => n.type === "palette").data.assetId = "par_inline_pal";
  const batchFileB = createVfxFile("curve", { id: "par_imp_b", playback: { frames: 12, fps: 24 } });
  try {
    const batchOut = renderPipelineBatchParallel([batchFileA, batchFileB], { registry });
    assert.equal(batchOut.length, 2);
    assert.ok(Array.isArray(batchOut[0].impacts) && batchOut[0].impacts.length > 0, "impact clip should return real impacts");
    assert.ok(Array.isArray(batchOut[1].impacts) && batchOut[1].impacts.length > 0, "curve clip should return real impacts");
    assert.ok(batchOut[0].frontPng.length > 0);
  } finally {
    shutdownWorkerPool();
  }
});

test("derive-only customPalettes honor basePaletteId without double-derive and WASM tanh_lut_f guards NaN", async () => {
  const { resolveLayerPalette } = await import("./pipeline.js");
  const { derivePaletteColors, hexListToRgb } = await import("./palette-derive.js");
  const baseReg = createRegistry();
  const fireColors = baseReg.get("palette", "elem_fire").colors;
  const expectedRgb = hexListToRgb(derivePaletteColors(fireColors, { hueShift: 120 }));
  const regWithDerived = createRegistry([
    { id: "my_fire_rot", basePaletteId: "elem_fire", derive: { hueShift: 120 } }
  ]);
  const resolved = resolveLayerPalette({ paletteId: "my_fire_rot" }, regWithDerived);
  assert.deepEqual(resolved, expectedRgb, "derive-only customPalette should derive once from basePaletteId=elem_fire");

  const { HAS_WASM_AUDIO, wasmTraitPowerOutline } = await import("../audio/wasm-audio.js");
  if (HAS_WASM_AUDIO && typeof wasmTraitPowerOutline === "function") {
    const n = 32;
    const midL = new Float32Array(n);
    const midR = new Float32Array(n);
    const outL = new Float32Array(n);
    const outR = new Float32Array(n);
    midL[10] = Number.NaN;
    midR[10] = Number.NaN;
    const ok = wasmTraitPowerOutline(midL, midR, outL, outR, n, null, 0, 1, 2.0, 0.0, 0.0);
    assert.equal(ok, true);
    assert.equal(outL[10], 0, `expected NaN input to yield 0, got ${outL[10]}`);
    assert.equal(outR[10], 0, `expected NaN input to yield 0, got ${outR[10]}`);
  }
});

test("2,600-template catalog engine preserves curated-26 disk parity, 100% schema/compile/dedup, and MC3D compile", async () => {
  const {
    BUILTIN_TEMPLATE_FILES,
    CURATED_TEMPLATE_FILES,
    TEMPLATE_COUNT,
    getTemplateById,
    getTemplateMeta,
    getTemplateStats,
    hasTemplate,
    iterateAllTemplates,
    listTemplateMeta,
    resolveTemplateId
  } = await import("../templates/index.js");

  const registry = createRegistry();
  const templatesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
  const diskFiles = fs.readdirSync(templatesDir).filter(f => f.endsWith(".vfx.json")).sort();
  assert.equal(diskFiles.length, 26);
  assert.deepEqual([...CURATED_TEMPLATE_FILES].sort(), diskFiles);
  assert.deepEqual([...BUILTIN_TEMPLATE_FILES].sort(), diskFiles);

  // 1. Curated 26 byte-for-byte structural parity with disk .vfx.json files
  for (const fname of diskFiles) {
    const diskObj = JSON.parse(fs.readFileSync(path.join(templatesDir, fname), "utf8"));
    const catObj = getTemplateById(fname);
    assert.ok(catObj, `Missing curated template in catalog: ${fname}`);
    assert.deepEqual(catObj, diskObj, `Catalog curated template drifted from disk: ${fname}`);
    const stem = fname.replace(/\.vfx\.json$/, "");
    assert.equal(resolveTemplateId(stem), stem);
    assert.equal(resolveTemplateId(fname), stem);
    if (diskObj.id) assert.equal(resolveTemplateId(diskObj.id), stem);
    assert.equal(hasTemplate(stem), true);
  }

  // 2. Exact 2,600 = 2,200 pixel + 400 mc3d counts & curated-first ordering
  const stats = getTemplateStats();
  assert.equal(TEMPLATE_COUNT, 2600);
  assert.equal(stats.total, 2600);
  assert.equal(stats.pixel, 2200);
  assert.equal(stats.mc3d, 400);
  assert.equal(stats.curated, 26);
  assert.equal(stats.procedural, 2574);

  const firstPage = listTemplateMeta({ offset: 0, limit: 26 });
  assert.equal(firstPage.total, 2600);
  assert.equal(firstPage.templates.length, 26);
  assert.equal(firstPage.hasMore, true);
  assert.ok(firstPage.templates.every(t => t.curated === true && t.featured === true), "Curated 26 must be ordered first");

  // 3. 100% schema validation, 2D compile, 400/400 MC3D compile, and uniqueness across all 2,600 templates
  const seenIds = new Set();
  const seenDataIds = new Set();
  const seenFiles = new Set();
  const seenNames = new Set();
  const seenFingerprints = new Set();
  let count = 0;
  let pixelCount = 0;
  let mc3dCount = 0;

  for (const { meta, data } of iterateAllTemplates()) {
    count++;
    if (meta.pipeline === "mc3d") mc3dCount++;
    else pixelCount++;

    assert.equal(seenIds.has(meta.id), false, `Duplicate id: ${meta.id}`);
    seenIds.add(meta.id);
    assert.equal(seenDataIds.has(meta.dataId), false, `Duplicate dataId: ${meta.dataId}`);
    seenDataIds.add(meta.dataId);
    assert.equal(seenFiles.has(meta.fileName), false, `Duplicate fileName: ${meta.fileName}`);
    seenFiles.add(meta.fileName);
    assert.equal(seenNames.has(meta.name), false, `Duplicate name: ${meta.name}`);
    seenNames.add(meta.name);

    const fp = JSON.stringify({
      pipeline: data.pipeline || "pixel",
      playback: data.playback,
      anchor: data.anchor,
      graph: data.graph,
      customPalettes: data.customPalettes || null
    });
    assert.equal(seenFingerprints.has(fp), false, `Duplicate structural fingerprint on ${meta.id}`);
    seenFingerprints.add(fp);

    const v = validateVfxFile(data, registry);
    assert.equal(v.ok, true, `${meta.id} failed validateVfxFile: ${v.errors.join("; ")}`);
    assert.deepEqual(meta.elements, Array.isArray(data.elements) ? data.elements : [], `meta.elements mismatch on ${meta.id}`);

    const compiled = compileVfxFile(data, registry);
    assert.ok(compiled.layers.length >= 1, `${meta.id} compiled 0 layers`);

    if (meta.pipeline === "mc3d") {
      const scene3d = compileMc3dScene(data, registry);
      assert.equal(scene3d.pipeline, "mc3d");
      assert.equal(scene3d.layers.length, compiled.layers.length);
      assert.ok(scene3d.durationSec > 0);
    }
  }

  assert.equal(count, 2600);
  assert.equal(pixelCount, 2200);
  assert.equal(mc3dCount, 400);

  // 4. Deterministic clone isolation & filter query checks
  const sampleMeta = listTemplateMeta({ pipeline: "pixel", curatedOnly: false, offset: 30, limit: 1 }).templates[0];
  assert.ok(sampleMeta && !sampleMeta.curated);
  const a = getTemplateById(sampleMeta.id);
  const b = getTemplateById(sampleMeta.id);
  assert.deepEqual(a, b);
  a.name = "MUTATED_IN_PLACE";
  assert.notEqual(getTemplateById(sampleMeta.id).name, "MUTATED_IN_PLACE", "getTemplateById must return isolated clone");
  assert.equal(getTemplateMeta(sampleMeta.id)?.id, sampleMeta.id);

  // Null-safe listTemplateMeta & case-insensitive resolveTemplateId
  const nullPage = listTemplateMeta(null);
  assert.equal(nullPage.total, 2600);
  assert.equal(nullPage.templates.length, 2600);
  assert.equal(resolveTemplateId("TPL_ATTACK_FLAME"), "attack_flame_slash");
  assert.equal(resolveTemplateId("ATTACK_CRESCENT.VFX.JSON"), "attack_crescent");
});

test("stratified 2,600-template quality gate: >=80 render+audio+inspect and >=12 MC3D pack export cover all dimensions", async () => {
  const { getTemplateById, listTemplateMeta } = await import("../templates/index.js");
  const registry = createRegistry();
  const allMetas = listTemplateMeta().templates;

  // Build deterministic stratified sample (>= 80 templates) covering every category, pipeline, element, palette, trait, and shapeKind
  const pickedIds = new Set();
  const pickFirst = pred => {
    const hit = allMetas.find(m => !pickedIds.has(m.id) && pred(m));
    if (hit) pickedIds.add(hit.id);
    return hit;
  };

  const categories = [...new Set(allMetas.map(m => m.category))].sort();
  for (const cat of categories) {
    pickFirst(m => m.category === cat && !m.curated);
    pickFirst(m => m.category === cat);
  }
  const elements = [...new Set(allMetas.flatMap(m => m.elements || []))].sort();
  for (const el of elements) pickFirst(m => (m.elements || []).includes(el) && !m.curated);
  const palettes = [...new Set(allMetas.map(m => m.paletteId).filter(Boolean))].sort();
  for (const pal of palettes) pickFirst(m => m.paletteId === pal && !m.curated);
  const traits = [...new Set(allMetas.flatMap(m => m.traits || []))].sort();
  for (const tr of traits) pickFirst(m => (m.traits || []).includes(tr) && !m.curated);
  const shapes = [...new Set(allMetas.map(m => m.shapeKind).filter(Boolean))].sort();
  for (const sh of shapes) pickFirst(m => m.shapeKind === sh && !m.curated);

  // Fill deterministically to at least 84 stratified procedural + curated templates
  for (let i = 0; pickedIds.size < 84 && i < allMetas.length; i += 31) {
    pickedIds.add(allMetas[i].id);
  }
  assert.ok(pickedIds.size >= 80, `Expected >= 80 stratified templates, got ${pickedIds.size}`);

  const bannedWarnings = new Set([
    "EMPTY_CLIP",
    "AUDIO_CLIPPING",
    "AUDIO_SILENT",
    "HOT_CORE_OVERBLOWN",
    "LOW_RIM_CONTRAST",
    "LOOP_SEAM_POP"
  ]);
  for (const id of pickedIds) {
    const raw = getTemplateById(id);
    const proj = compileVfxFile(raw, registry);
    const rendered = renderClip(proj, registry);
    const audio = bakeClipAudio(rendered, proj, registry);
    const report = inspectVfxRender(rendered, { audio, project: proj, registry });
    assert.equal(report.ok, true, `Stratified template ${id} failed inspectVfxRender`);
    assert.ok(report.grade === "S" || report.grade === "A", `Stratified template ${id} scored grade ${report.grade} (${report.score})`);
    for (const w of report.warnings) {
      assert.equal(bannedWarnings.has(w.code), false, `Stratified template ${id} triggered banned warning ${w.code}`);
    }
  }

  // Stratified >= 12 MC 3D templates covering all 6 shaders, 6 postfx, and 9 meshModes exported & validated end-to-end
  const mc3dMetas = allMetas.filter(m => m.pipeline === "mc3d");
  const mc3dFiles = [];
  const mc3dSeen = new Set();
  const seenShaders = new Set();
  const seenMeshModes = new Set();
  const seenPostFx = new Set();
  for (const m of mc3dMetas) {
    const raw = getTemplateById(m.id);
    const nodes = raw.graph?.nodes || [];
    const shaders = nodes.filter(n => n.type === "mc_shader").map(n => n.data?.assetId).filter(Boolean);
    const modes = nodes.filter(n => n.type === "mc_shader").map(n => n.data?.params?.meshMode).filter(Boolean);
    const postfx = nodes.filter(n => n.type === "mc_postfx").map(n => n.data?.assetId).filter(Boolean);
    const addsCoverage = shaders.some(s => !seenShaders.has(s))
      || modes.some(md => !seenMeshModes.has(md))
      || postfx.some(p => !seenPostFx.has(p));
    if (addsCoverage && !mc3dSeen.has(m.id)) {
      mc3dSeen.add(m.id);
      mc3dFiles.push(raw);
      shaders.forEach(s => seenShaders.add(s));
      modes.forEach(md => seenMeshModes.add(md));
      postfx.forEach(p => seenPostFx.add(p));
    }
  }
  for (let i = 0; mc3dFiles.length < 12 && i < mc3dMetas.length; i += 29) {
    const m = mc3dMetas[i];
    if (!mc3dSeen.has(m.id)) {
      mc3dSeen.add(m.id);
      mc3dFiles.push(getTemplateById(m.id));
    }
  }
  assert.ok(mc3dFiles.length >= 12, `Expected >= 12 stratified MC3D templates, got ${mc3dFiles.length}`);
  assert.equal(seenShaders.size, 6, `Expected all 6 MC3D shaders covered, got ${[...seenShaders].join(",")}`);
  assert.equal(seenPostFx.size, 6, `Expected all 6 MC3D postfx covered, got ${[...seenPostFx].join(",")}`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-mc3d-strat-"));
  try {
    const outDir = path.join(tmpRoot, "pack_strat");
    const res = exportVfxToMc3d(mc3dFiles, registry, { outDir, namespace: "stratpack", allowedRoot: tmpRoot });
    assert.equal(res.ok, true, `Stratified MC3D pack validation failed: ${res.validation?.errors?.join("; ")}`);
    assert.equal(res.effects.length, mc3dFiles.length);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("declarative stateful trait warms up automatically in renderClipFrame without modifying pipeline.js", () => {
  const customTrait = {
    id: "decl_stateful_probe",
    type: "trait",
    stage: "trail",
    stateful: true,
    name: "声明式有状态探针",
    description: "验证 stateful:true 无需改动内核即可在稀疏预览中回放历史帧",
    apply(surf, ctx) {
      if (!ctx.state.hist) ctx.state.hist = [];
      for (const prev of ctx.state.hist) {
        surf.putBehind(prev.x, prev.y, 2);
      }
      ctx.state.hist.push({ x: Math.round(ctx.tele.headX ?? 64), y: Math.round(ctx.tele.headY ?? 64) });
    }
  };
  const registry = createRegistry();
  registry.register("trait", customTrait);
  const file = createVfxFile("impact", { name: "stateful-probe", playback: { frames: 8, fps: 24 } });
  const proj = compileVfxFile(file, registry);
  proj.layers[0].traits = [{ instanceId: "tr_decl", traitId: "decl_stateful_probe", params: {} }];

  const full = renderClip(proj, registry);
  const single = renderClipFrame(proj, registry, 5);
  assert.deepEqual(single.front, full.frames[5].front);
  assert.deepEqual(single.back, full.frames[5].back);
});

test("100x built-in node library supports O(custom) overlays, fast metadata query, stats, and full runtime pipelines", () => {
  const reg = createRegistry();
  assert.equal(reg.cacheKey, "builtin:0");

  const stats = reg.getStats();
  assert.equal(stats.total, 8200);
  assert.equal(stats.curated, 82);
  assert.equal(stats.procedural, 8118);
  assert.equal(stats.byType.texture.total, 900);
  assert.equal(stats.byType.body.total, 1400);
  assert.equal(stats.byType.trait.total, 1300);
  assert.equal(stats.byType.element.total, 1100);
  assert.equal(stats.byType.palette.total, 2300);
  assert.equal(stats.byType.mc_shader.total, 600);
  assert.equal(stats.byType.mc_postfx.total, 600);

  const tOv0 = performance.now();
  let customReg = null;
  for (let i = 0; i < 20; i++) {
    customReg = createRegistry([{ id: `custom_pal_${i}`, name: `自定义色板 ${i}`, basePaletteId: "azure", derive: { hueShift: 30 + i } }]);
  }
  const ovMs = performance.now() - tOv0;
  assert.ok(ovMs < 50, `Expected fast O(custom) overlay creation, took ${ovMs.toFixed(2)}ms`);
  assert.equal(customReg.listCustom("palette").length, 1);
  assert.equal(customReg.getStats().total, 8201);
  assert.equal(customReg.get("palette", "custom_pal_19")?.colors?.length, 7);

  const qRes = reg.query("palette", { family: "azure", limit: 12, offset: 0 });
  assert.equal(qRes.total, 100);
  assert.equal(qRes.items.length, 12);
  assert.equal(qRes.items[0].id, "azure");
  assert.equal(qRes.items[0].curated, true);
  assert.equal(qRes.facets.families.azure, 100);
  assert.equal(qRes.facets.curatedCount, 1);

  const qSearch = reg.query("texture", { q: "crescent_blade razor", limit: 20 });
  assert.ok(qSearch.total >= 11);
  assert.ok(qSearch.items.every(item => item.family === "crescent_blade"));

  const extTexId = reg.query("texture", { family: "flame_ribbon", curated: false, limit: 1 }).items[0].id;
  const extPalId = reg.query("palette", { family: "solar_flare", curated: false, limit: 1 }).items[0].id;
  const extElId = reg.query("element", { family: "fire", curated: false, limit: 1 }).items[0].id;
  const extTraitId = reg.query("trait", { family: "shock_rings", curated: false, limit: 1 }).items[0].id;
  const extBodyId = reg.query("body", { family: "dimensional_slash", curated: false, limit: 1 }).items[0].id;
  const extShaderId = reg.query("mc_shader", { family: "mc_ink_gold", curated: false, limit: 1 }).items[0].id;
  const extPostId = reg.query("mc_postfx", { family: "mc_space_warp", curated: false, limit: 1 }).items[0].id;

  const file = createVfxFile("curve", { name: "100x-ext-test", playback: { frames: 16, fps: 24, mode: "oneshot" } });
  const rib = file.graph.nodes.find(n => n.type === "ribbon" || n.type === "curve");
  file.graph.nodes.find(n => n.type === "texture").data.assetId = extTexId;
  file.graph.nodes.find(n => n.type === "palette").data.assetId = extPalId;
  file.graph.nodes.push(
    { id: "n_el_100x", type: "element", x: 70, y: 310, data: { assetId: extElId } },
    { id: "n_tr_100x", type: "trait", x: 190, y: 310, data: { assetId: extTraitId, params: {} } },
    { id: "n_bd_100x", type: "body", x: 370, y: 310, data: { assetId: extBodyId, frameStart: 0, seed: 55 } }
  );
  file.graph.wires.push(
    { id: "w_el_100x", from: "n_el_100x", to: rib.id, port: "element" },
    { id: "w_tr_100x", from: "n_tr_100x", to: rib.id, port: "trait" }
  );

  const check = validateVfxFile(file, reg);
  assert.equal(check.ok, true, `Extended 100x graph failed validation: ${check.errors.join("; ")}`);
  const compiled = compileVfxFile(file, reg);
  const clipA = renderClip(compiled, reg);
  const clipB = renderClip(compiled, reg);
  assert.deepEqual(clipA.frames[10].front, clipB.frames[10].front);
  const sparse = renderClipFrame(compiled, reg, 12);
  assert.deepEqual(sparse.front, clipA.frames[12].front);
  assert.deepEqual(sparse.back, clipA.frames[12].back);

  const audio = bakeClipAudio(clipA, compiled, reg);
  assert.ok(audio.wetL.length > 0);
  let maxAmp = 0;
  for (let i = 0; i < audio.wetL.length; i++) {
    assert.ok(Number.isFinite(audio.wetL[i]) && Number.isFinite(audio.wetR[i]));
    const a = Math.max(Math.abs(audio.wetL[i]), Math.abs(audio.wetR[i]));
    if (a > maxAmp) maxAmp = a;
  }
  assert.ok(maxAmp > 0.01, `Expected audible wet DSP output, got peak=${maxAmp}`);

  const mcFile = createVfxFile("mc3d_slash", { name: "100x-mc3d-ext" });
  mcFile.graph.nodes.find(n => n.type === "mc_shader").data.assetId = extShaderId;
  mcFile.graph.nodes.push({ id: "n_pp_ext", type: "mc_postfx", x: 690, y: 400, data: { assetId: extPostId, params: {} } });
  const scene = compileMc3dScene(mcFile, reg);
  assert.equal(scene.layers[0].mcShader.shaderKind, "mc_ink_gold");
  assert.equal(scene.postfx.spaceWarp.enabled, true);
});

test("100x asset registry preserves curated flags on curated-ID overrides and keeps pagination disjoint with custom overlays", () => {
  const customColors = ["#08090f", "#1a2038", "#323d69", "#4f62a3", "#7793d6", "#b2c8f7", "#f2f7ff"];
  const reg = createRegistry([
    { id: "custom_page_check_pal", name: "自定义分页色板", colors: customColors },
    { id: "azure", name: "自定义覆写霁蓝", colors: customColors }
  ]);

  assert.equal(reg.get("palette", "azure").curated, true);
  assert.equal(reg.getMeta("palette", "azure").curated, true);
  assert.equal(reg.listCurated("palette").length, 23);
  assert.equal(reg.query("palette", { curated: true, limit: 100 }).total, 23);
  assert.equal(reg.getStats().byType.palette.curated, 23);
  assert.equal(reg.getStats().byType.palette.total, 2301);

  const p1 = reg.query("palette", { offset: 0, limit: 30 });
  const p2 = reg.query("palette", { offset: 30, limit: 30 });
  const pLast = reg.query("palette", { offset: 2280, limit: 30 });
  assert.equal(p1.total, 2301);
  assert.ok(p1.items.some(it => it.id === "custom_page_check_pal"), "Custom palette must appear on page 1");
  assert.ok(!pLast.items.some(it => it.id === "custom_page_check_pal"), "Custom palette must not duplicate on last page");
  const ids1 = new Set(p1.items.map(it => it.id));
  for (const it of p2.items) {
    assert.ok(!ids1.has(it.id), `Page 1 and Page 2 overlapped on ${it.id}`);
  }
  const full = reg.query("palette", { offset: 0, limit: 2500 });
  assert.equal(full.items.length, 2301);
  assert.equal(new Set(full.items.map(it => it.id)).size, 2301);
  assert.deepEqual(
    [...p1.items, ...p2.items].map(it => it.id),
    full.items.slice(0, 60).map(it => it.id)
  );
});

test("catalog rejects prototype keys and non-string types, clamps +Infinity offset, and matches element Chinese search", () => {
  for (const badType of ["__proto__", "constructor", "toString", null, 123, undefined]) {
    assert.equal(hasCatalogAsset(badType, "azure"), false);
    assert.equal(getCatalogMeta(badType, "azure"), null);
    assert.equal(getCatalogAsset(badType, "azure"), null);
    assert.deepEqual(listCuratedAssets(badType), []);
    assert.deepEqual(listAllCatalogAssets(badType), []);
    assert.deepEqual(queryCatalogType(badType, { q: "a" }).items, []);
  }
  assert.equal(hasCatalogAsset("palette", "__proto__"), false);
  assert.equal(getCatalogAsset("palette", "constructor"), null);

  const reg = createRegistry();
  const fireSearch = reg.query("element", { q: "火粒子", limit: 20 });
  assert.ok(fireSearch.total >= 100, `Expected >=100 matches for 火粒子, got ${fireSearch.total}`);
  assert.equal(fireSearch.items[0].id, "fire");

  const infPage = reg.query("palette", { offset: Number.POSITIVE_INFINITY, limit: 10 });
  assert.equal(infPage.offset, infPage.total);
  assert.deepEqual(infPage.items, []);
});

test("BUILTIN getter returns isolated copies, built-in assets are frozen, and register rejects invalid/prototype IDs", () => {
  const bodiesCopy = BUILTIN.body;
  const origFirst = bodiesCopy[0];
  bodiesCopy[0] = null;
  assert.equal(BUILTIN.body[0], origFirst);

  const regA = createRegistry();
  const pal = regA.get("palette", "azure");
  assert.throws(() => { pal.name = "poisoned"; }, TypeError);
  assert.throws(() => { pal.colors[0] = "#000000"; }, TypeError);
  assert.throws(() => { pal.rgb[0][0] = 0; }, TypeError);
  assert.throws(() => { pal.tags.push("x"); }, TypeError);

  const variantEl = regA.get("element", "fire_razor_fine");
  assert.throws(() => { variantEl.motion.rise = 999; }, TypeError);
  const variantShader = regA.get("mc_shader", "mc_ink_gold_razor_fine");
  assert.throws(() => { variantShader.params.meshMode.value = "bad"; }, TypeError);

  const regB = createRegistry();
  assert.equal(regB.get("palette", "azure").name, pal.name);

  const customReg = createRegistry();
  for (const badId of [null, undefined, 123, "", "   ", "__proto__", "constructor", "prototype"]) {
    customReg.register("palette", { id: badId, colors: pal.colors });
  }
  assert.equal(customReg.listCustom("palette").length, 0);

  customReg.register("palette", { id: "my_pal_tag", name: "测试色板", custom: true, colors: pal.colors });
  customReg.register("element", { id: "my_el_tag", name: "测试元素", palette: pal.palette || pal.colors, decorate() {} });
  assert.ok(customReg.getMeta("palette", "my_pal_tag").tags.includes("自定义"));
  assert.ok(customReg.getMeta("element", "my_el_tag").tags.includes("粒子"));
});

test("audio and MC3D compiler survive prototype-key IDs without crashing", () => {
  const n = 256;
  const dryL = new Float32Array(n).fill(0.25);
  const dryR = new Float32Array(n).fill(0.25);
  const dry = {
    L: dryL, R: dryR, len: n, sr: SR, durationSec: n / SR,
    impacts: [{ t: 0.002, strength: 0.9 }],
    peakSec: 0.002,
    env: extractEnvelope(dryL, dryR, SR, 16)
  };
  const wet = composeAudio(
    dry,
    [
      { instanceId: "p1", traitId: "__proto__", elementId: "constructor", params: {} },
      { instanceId: "p2", traitId: "toString", elementId: "__proto__", params: {} },
      { instanceId: "p3", traitId: "constructor", elementId: "toString", params: {} }
    ],
    ["__proto__", "constructor", "toString"]
  );
  assert.equal(wet.L.length, n);
  assert.equal(wet.L.every(Number.isFinite), true);

  const reg = createRegistry();
  reg.register("body", {
    id: "proto_mat_body",
    type: "body",
    name: "proto material body",
    durationSec: 0.25,
    audio: { material: "constructor" },
    draw(surf) {
      surf.disk(32, 32, 8, 6);
      return { impact: 0.9, energy: 0.8, headX: 32, headY: 32 };
    }
  });
  const proj = {
    stage: { width: 64, height: 64 },
    clip: { frameCount: 6, fps: 24 },
    layers: [{ id: "l1", kind: "body", bodyId: "proto_mat_body", frameStart: 0, seed: 1, traits: [] }]
  };
  const ren = renderClip(proj, reg);
  const baked = bakeClipAudio(ren, proj, reg);
  assert.equal(baked.wetL.every(Number.isFinite), true);

  const mcFile = createVfxFile("mc3d_slash", { name: "proto-mc3d" });
  mcFile.elements = ["constructor"];
  mcFile.graph.nodes.push({ id: "n_pp_proto", type: "mc_postfx", x: 0, y: 0, data: { assetId: "toString", params: {} } });
  const scene = compileMc3dScene(mcFile, reg);
  assert.ok(scene.layers.length >= 1);
  assert.equal(scene.postfx.hasExplicitPostFx, true);
});

test("flagship body variants preserve bespoke audioFx synthesis", () => {
  const reg = createRegistry();
  const flagshipBases = [
    "celestial_sword_array",
    "heavenly_thunder_dragon",
    "dragon_flame_cleave",
    "dragon_flame_cleave_pro",
    "singularity_eclipse"
  ];
  let variantAudioCount = 0;
  for (const baseId of flagshipBases) {
    const q = reg.query("body", { family: baseId, curated: false, limit: 200 });
    assert.equal(q.total, 99);
    for (const m of q.items) {
      const b = reg.get("body", m.id);
      assert.equal(typeof b.audioFx, "function", `Flagship variant ${m.id} lost audioFx`);
      variantAudioCount++;
    }
  }
  assert.equal(variantAudioCount, 495);

  const sampleBody = reg.get("body", "celestial_sword_array_razor_fine");
  const L = new Float32Array(SR);
  const R = new Float32Array(SR);
  sampleBody.audioFx(L, R, { sr: SR, durationSec: 1.0, impacts: [{ t: 0.2, strength: 0.9 }], peakSec: 0.2, seed: 42 });
  let peak = 0;
  for (let i = 0; i < L.length; i++) {
    assert.ok(Number.isFinite(L[i]) && Number.isFinite(R[i]));
    peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
  }
  assert.ok(peak > 0.01, `Expected audible flagship variant audioFx, got peak=${peak}`);
});

test("direct composeAudio resolves parametric traitId and elementId to match base kits", () => {
  const n = Math.floor(SR * 0.25);
  const dryL = new Float32Array(n);
  const dryR = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const env = Math.sin((i / n) * Math.PI);
    const s = Math.sin(i * 0.08) * 0.4 * env;
    dryL[i] = s;
    dryR[i] = s * 0.9;
  }
  const dry = {
    L: dryL, R: dryR, len: n, sr: SR, durationSec: n / SR,
    impacts: [{ t: 0.05, strength: 0.9 }],
    peakSec: 0.05,
    env: extractEnvelope(dryL, dryR, SR, 256)
  };
  const baseWet = composeAudio(dry, [{ instanceId: "t1", traitId: "afterimage", params: {} }], ["fire"]);
  const paramWet = composeAudio(dry, [{ instanceId: "t1", traitId: "afterimage_razor_fine", params: {} }], ["fire_razor_fine"]);
  assert.deepEqual(paramWet.L, baseWet.L);
  assert.deepEqual(paramWet.R, baseWet.R);
});

test("compileMc3dScene supports null registry fallback and derived customPalettes with basePaletteId", () => {
  const file = createVfxFile("mc3d_slash", { name: "null-reg-probe" });
  const shNode = file.graph.nodes.find(n => n.type === "mc_shader");
  shNode.data.assetId = "mc_ink_gold_razor_fine";
  const palNode = file.graph.nodes.find(n => n.type === "palette");
  palNode.data.assetId = "derived_fire_custom";
  file.customPalettes = [{
    id: "derived_fire_custom",
    name: "派生火色板",
    basePaletteId: "elem_fire",
    derive: { hueShift: 120, saturation: 1.2 }
  }];

  const scene = compileMc3dScene(file, null);
  assert.equal(scene.layers[0].mcShader.shaderKind, "mc_ink_gold");
  assert.equal(scene.postfx.bloom.enabled, true);

  const reg = createRegistry();
  const expectedColors = derivePaletteColors(reg.get("palette", "elem_fire").colors, { hueShift: 120, saturation: 1.2 });
  assert.deepEqual(scene.layers[0].palette.colorsHex, expectedColors);
});

test("prepareProject preserves aiGenerated:false on non-AI custom traits and enforces file > opts > registry palette precedence", () => {
  const palReg = ["#010203", "#101820", "#203040", "#304860", "#406080", "#80a0c0", "#e0f0ff"];
  const palOpts = ["#050102", "#201018", "#402030", "#603048", "#804060", "#c080a0", "#ffe0f0"];
  const palFile = ["#020501", "#182010", "#304020", "#486030", "#608040", "#a0c080", "#f0ffe0"];

  const baseReg = createRegistry([{ id: "shared_pal", name: "reg", colors: palReg }]);
  baseReg.register("trait", {
    id: "non_ai_custom_trait",
    type: "trait",
    stage: "overlay",
    name: "手工自定义特性",
    aiGenerated: false,
    params: {},
    apply() {}
  });

  const file = createVfxFile("curve", { name: "precedence-probe" });
  file.graph.nodes.find(n => n.type === "palette").data.assetId = "shared_pal";
  file.customPalettes = [{ id: "shared_pal", name: "file", colors: palFile }];

  const prepAll = prepareProject(file, {
    registry: baseReg,
    customPalettes: [{ id: "shared_pal", name: "opts", colors: palOpts }]
  });
  assert.equal(prepAll.registry.get("trait", "non_ai_custom_trait").aiGenerated, false);
  assert.deepEqual(prepAll.registry.get("palette", "shared_pal").colors, palFile);

  const fileWithoutCustom = createVfxFile("curve", { name: "precedence-opts" });
  fileWithoutCustom.graph.nodes.find(n => n.type === "palette").data.assetId = "shared_pal";
  const prepOpts = prepareProject(fileWithoutCustom, {
    registry: baseReg,
    customPalettes: [{ id: "shared_pal", name: "opts", colors: palOpts }]
  });
  assert.deepEqual(prepOpts.registry.get("palette", "shared_pal").colors, palOpts);
  assert.equal(prepOpts.registry.get("trait", "non_ai_custom_trait").aiGenerated, false);
});

test("scaled custom body omitting headX and headY returns finite telemetry", () => {
  const reg = createRegistry();
  reg.register("body", {
    id: "no_head_body",
    type: "body",
    name: "headless body",
    durationSec: 0.4,
    draw(surf) {
      surf.disk(32, 32, 10, 6);
      return { impact: 0.85, energy: 0.9 };
    }
  });
  const proj = {
    stage: { width: 64, height: 64 },
    clip: { frameCount: 4, fps: 24 },
    layers: [{ id: "b1", kind: "body", bodyId: "no_head_body", frameStart: 0, scale: 1.5, offsetX: 4, offsetY: -3, seed: 1, traits: [] }]
  };
  const res = renderClip(proj, reg);
  assert.ok(res.telemetry.length > 0);
  for (const t of res.telemetry) {
    assert.ok(Number.isFinite(t.headX), `Expected finite headX, got ${t.headX}`);
    assert.ok(Number.isFinite(t.headY), `Expected finite headY, got ${t.headY}`);
  }
});

test("Round 2 Track 1: multi-hop & out-of-order customPalettes, satScale override in mc3d, WeakSet duck-typed registry, flagship audioFx sync, trimmed IDs & composeAudio NaN scrub", () => {
  // 1. Multi-hop & out-of-order customPalettes in resolveCustomPaletteBatch, createRegistry, and compileMc3dScene
  const baseReg = createRegistry();
  const fireColors = baseReg.get("palette", "elem_fire").colors;
  const expectedParent = derivePaletteColors(fireColors, { hueShift: 60 });
  const expectedChild = derivePaletteColors(expectedParent, { hueShift: 60, saturation: 1.25 });

  const outOfOrder = [
    { id: "pal_child", name: "Child", basePaletteId: "pal_parent", derive: { hueShift: 60, satScale: 1.25 } },
    { id: "pal_parent", name: "Parent", basePaletteId: "elem_fire", derive: { hueShift: 60 } },
    { id: "pal_cycle_a", basePaletteId: "pal_cycle_b", derive: { hueShift: 15 } },
    { id: "pal_cycle_b", basePaletteId: "pal_cycle_a", derive: { hueShift: 25 } }
  ];
  const resolvedBatch = resolveCustomPaletteBatch(outOfOrder);
  const childResolved = resolvedBatch.find(p => p.id === "pal_child");
  assert.deepEqual(childResolved.colors, expectedChild);
  assert.equal(childResolved.derive, undefined);
  assert.equal(resolvedBatch.find(p => p.id === "pal_cycle_a").colors.length, 7);

  const regOutOfOrder = createRegistry(outOfOrder);
  assert.deepEqual(regOutOfOrder.get("palette", "pal_child").colors, expectedChild);

  const mcFile = createVfxFile("mc3d_slash", { id: "mc3d_chain_probe", name: "MC3D Chain Probe" });
  mcFile.customPalettes = outOfOrder.slice(0, 2);
  const palNode = mcFile.graph.nodes.find(n => n.type === "palette");
  palNode.data.assetId = "pal_child";
  const mcSceneChain = compileMc3dScene(mcFile, null);
  assert.deepEqual(mcSceneChain.layers[0].palette.colorsHex, expectedChild);

  // satScale on layer paletteTransform must override saturation on palette node derive
  const mcSatFile = createVfxFile("mc3d_slash", { id: "mc3d_sat_probe", name: "MC3D Sat Probe" });
  const satPalNode = mcSatFile.graph.nodes.find(n => n.type === "palette");
  satPalNode.data.assetId = "elem_fire";
  satPalNode.data.derive = { saturation: 1.8, hueShift: 20 };
  const satLayer = mcSatFile.graph.nodes.find(n => n.type === "ribbon" || n.type === "curve");
  satLayer.data.paletteTransform = { satScale: 0.35 };
  const mcSceneSat = compileMc3dScene(mcSatFile, baseReg);
  const expectedSatOverride = derivePaletteColors(fireColors, { hueShift: 20, saturation: 0.35 });
  assert.deepEqual(mcSceneSat.layers[0].palette.colorsHex, expectedSatOverride);

  // 2. WeakSet built-in identity keeps duck-typed registries (without listCustom) free of LRU false-positives
  const duckReg = {
    get: (t, id) => baseReg.get(t, id),
    has: (t, id) => baseReg.has(t, id),
    list: t => baseReg.list(t)
  };
  const allPals = duckReg.list("palette");
  assert.ok(allPals.length > 300);
  assert.equal(isBuiltinAssetRef(allPals[0]), true);
  assert.equal(isBuiltinAssetRef(allPals[allPals.length - 1]), true);
  assert.deepEqual(extractAllBuiltinPalettes(duckReg), []);

  const prepDuck = prepareProject(createVfxFile("curve", { name: "duck-probe" }), {
    registry: duckReg,
    customPalettes: [{ id: "only_custom_pal", colors: fireColors }]
  });
  assert.deepEqual(prepDuck.registry.listCustom("palette").map(p => p.id), ["only_custom_pal"]);
  assert.equal(prepDuck.registry.listCustom("body").length, 0);
  assert.equal(prepDuck.registry.listCustom("texture").length, 0);

  // 3. Flagship body variant audioFx differs from base and aligns audio peak with visual peak
  const baseBody = baseReg.get("body", "celestial_sword_array");
  for (const variantId of ["celestial_sword_array_razor_drift", "celestial_sword_array_astral_veil"]) {
    const vBody = baseReg.get("body", variantId);
    const fps = 24;
    const fc = Math.max(12, Math.round(vBody.durationSec * fps));
    const proj = {
      id: "flagship_sync",
      name: variantId,
      stage: { width: 128, height: 128 },
      clip: { frameCount: fc, fps },
      layers: [{ id: "l1", kind: "body", bodyId: variantId, paletteId: "azure", frameStart: 0, offsetX: 0, offsetY: 0, scale: 1, seed: 101, traits: [] }]
    };
    const rendered = renderClip(proj, baseReg);
    const peakTele = rendered.telemetry.reduce((best, t) => ((t.impact || 0) > (best.impact || 0) ? t : best), { impact: -1, frame: 0 });
    const visPeakSec = peakTele.frame / fps;

    const n = Math.ceil((vBody.durationSec + 0.55) * SR);
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    vBody.audioFx(L, R, { sr: SR, durationSec: vBody.durationSec + 0.55, seed: 9173, rng: mulberry32(9173) });
    const win = Math.round(0.05 * SR);
    const step = Math.round(0.01 * SR);
    let maxE = -1;
    let bestI = 0;
    for (let i = 0; i + win <= n; i += step) {
      let e = 0;
      for (let k = 0; k < win; k++) e += L[i + k] * L[i + k] + R[i + k] * R[i + k];
      if (e > maxE) { maxE = e; bestI = i + (win >> 1); }
    }
    const audioPeakSec = bestI / SR;
    assert.ok(Math.abs(visPeakSec - audioPeakSec) < 0.08, `${variantId}: visPeak=${visPeakSec}s vs audioPeak=${audioPeakSec}s`);
  }
  const razorBody = baseReg.get("body", "celestial_sword_array_razor_drift");
  const cmpN = Math.round(baseBody.durationSec * SR);
  const bL = new Float32Array(cmpN), bR = new Float32Array(cmpN);
  const vL = new Float32Array(cmpN), vR = new Float32Array(cmpN);
  baseBody.audioFx(bL, bR, { sr: SR, seed: 1234, rng: mulberry32(1234) });
  razorBody.audioFx(vL, vR, { sr: SR, seed: 1234, rng: mulberry32(1234) });
  let maxAudioDiff = 0;
  for (let i = 0; i < cmpN; i++) maxAudioDiff = Math.max(maxAudioDiff, Math.abs(bL[i] - vL[i]));
  assert.ok(maxAudioDiff > 0.05, `Expected variant audioFx to differ from base, got maxDiff=${maxAudioDiff}`);

  // 4. Trimmed ID lookup in registry.get/has/getMeta and finite scrubbing in composeAudio(badDry, [], [])
  const trimReg = createRegistry([{ id: "  padded_pal  ", name: "Padded", colors: fireColors }]);
  assert.equal(trimReg.has("palette", "  padded_pal  "), true);
  assert.equal(trimReg.get("palette", "  padded_pal  ")?.id, "padded_pal");
  assert.equal(trimReg.getMeta("palette", "  padded_pal  ")?.id, "padded_pal");
  assert.equal(trimReg.has("palette", " azure "), true);
  assert.equal(trimReg.get("palette", "   "), null);

  const badDry = {
    len: 8,
    L: new Float32Array([0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2.5, -2.5, 0, -0.25]),
    R: new Float32Array([-0.5, Number.POSITIVE_INFINITY, Number.NaN, 0.25, -3.0, 3.0, Number.NEGATIVE_INFINITY, 0.1])
  };
  const clean = composeAudio(badDry, [], []);
  for (let i = 0; i < badDry.len; i++) {
    assert.ok(Number.isFinite(clean.L[i]) && clean.L[i] >= -1 && clean.L[i] <= 1, `bad L[${i}]=${clean.L[i]}`);
    assert.ok(Number.isFinite(clean.R[i]) && clean.R[i] >= -1 && clean.R[i] <= 1, `bad R[${i}]=${clean.R[i]}`);
  }
  assert.equal(clean.L[1], 0);
  assert.equal(clean.L[2], 0);
  assert.equal(clean.L[3], 0);
  assert.equal(clean.L[4], 1);
  assert.equal(clean.L[5], -1);

  const padPal = { id: "inline_jade_pal", colors: ["#061410", "#00aa00", "#00cc00", "#00dd00", "#00ee00", "#66ff66", "#ffffff"] };
  const padFile = createVfxFile("curve", { playback: { mode: "oneshot", frames: 20, fps: 24 } });
  padFile.customPalettes = [padPal];
  padFile.graph.nodes.find(n => n.type === "palette").data.assetId = "  inline_jade_pal  ";
  padFile.graph.nodes.push({ id: "n_tr_pad", type: "trait", x: 50, y: 50, data: { assetId: "  afterimage  ", params: {} } });
  padFile.graph.wires.push({ id: "w_tr_pad", from: "n_tr_pad", to: padFile.graph.nodes.find(n => n.type === "ribbon").id, port: "trait" });
  const padReg = createRegistry([padPal]);
  assert.equal(validateVfxFile(padFile, padReg).ok, true);
  const compiledPad = compileVfxFile(padFile, padReg);
  assert.equal(compiledPad.layers[0].paletteId, "inline_jade_pal");
  assert.equal(compiledPad.layers[0].traits[0].traitId, "afterimage");
  const mcPad = compileMc3dScene(padFile, padReg);
  assert.deepEqual(Object.keys(mcPad.layers[0].traits), ["afterimage"]);
});
