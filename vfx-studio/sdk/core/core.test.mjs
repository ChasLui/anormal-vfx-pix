import test from "node:test";
import assert from "node:assert/strict";
import { createRegistry } from "../assets/registry.js";
import { renderClip, renderClipFrame } from "./pipeline.js";
import { compileVfxFile, createVfxFile, validateVfxFile } from "./vfx-file.js";
import { EMITTER_DEFAULTS, renderEmitterFrame } from "./emitter.js";
import { IndexSurface } from "./index-surface.js";
import { prepareProject } from "../node/render.mjs";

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

test("render preparation validates structure without requiring catalog palettes", () => {
  const file = createVfxFile("curve");
  file.graph.nodes.find(node => node.type === "palette").data.assetId = "missing_custom_palette";
  assert.doesNotThrow(() => prepareProject(file));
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
