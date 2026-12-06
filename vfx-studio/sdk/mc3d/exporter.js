/**
 * NetEase Minecraft 3D VFX Exporter (RP + BP).
 * Converts any `vfx-file/1` (both legacy 2D pixel graphs and mc3d graphs) into a complete
 * NetEase Bedrock Resource Pack + Behavior Pack with:
 *   - Parametric `poly_mesh` `.geo.json` + `.entity.json` + `render_controllers`
 *   - Incremental `entity.material` & `postprocess.material` (with corrupt-JSON backup)
 *   - ES100/ES300 `// __multiversion__` GLSL shaders (entity + 5-pass depth post-process)
 *   - Baked 256x256 seamless 3-channel noise PNG (A=255) + curl flowmap PNG + pixel flipbook strip PNG
 *   - DSP stereo `.wav` + incremental `sound_definitions.json`
 *   - Python 2.7 native `mod.client.extraClientApi` runtime with ref-counted post-process leases
 *   - Automated static/ES100/material/Python validation + `mc3d-manifest.json`
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRegistry, isBuiltinAssetRef } from "../assets/registry.js";
import { compileVfxFile } from "../core/vfx-file.js";
import { renderClip } from "../core/pipeline.js";
import { bakeClipAudio } from "../audio/clip-audio.js";
import { bakeSeamlessNoiseRgba, bakeSeamlessCurlFlowmapRgba } from "../core/noise-baker.js";
import { encodePngRgba, encodePngRgbaCompositeSheet, encodeWavPcm16 } from "../node/media-encode.mjs";
import {
  BATCH_KIND,
  dispatchBatchSync,
  extractAllBuiltinPalettes,
  resolveWorkerCount
} from "../node/worker-pool.mjs";
import { compileMc3dScene } from "./compiler.js";
import { serializeBedrockPolyMeshGeo } from "./mesh-builder.js";
import {
  SHADER_MODE_IDS,
  MESH_MODE_IDS,
  generateCommonHeader,
  generateEntityVertex,
  generateEntityFragment,
  generatePostQuadVertex,
  generatePostProcessShaders
} from "./glsl-templates.js";
import {
  generateInitPy,
  generateModMainPy,
  generateCameraViewPy,
  generatePostLeasePy,
  generateEffectProfilesPy,
  generateVfxClientSystemPy
} from "./python-templates.js";
import { validateMc3dExport } from "./validator.js";

const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const PNG_CACHE_LIMIT = 16;
const _noisePngCache = new Map();
const _flowPngCache = new Map();
let _defaultRegistry = null;

// @section get_default_registry | 惰性获取内置资产默认注册表单例
function getDefaultRegistry() {
  if (!_defaultRegistry) _defaultRegistry = createRegistry();
  return _defaultRegistry;
}

// @section cache_noise_png_entry | 写入并按上限维护无缝噪声缓存条目
function putCachedNoisePng(seed, png) {
  const safeSeed = Number.isFinite(seed) ? (seed | 0) : 1337;
  if (_noisePngCache.has(safeSeed)) _noisePngCache.delete(safeSeed);
  else if (_noisePngCache.size >= PNG_CACHE_LIMIT) _noisePngCache.delete(_noisePngCache.keys().next().value);
  _noisePngCache.set(safeSeed, png);
}

// @section cache_flow_png_entry | 写入并按上限维护旋度流场缓存条目
function putCachedFlowPng(seed, png) {
  const safeSeed = Number.isFinite(seed) ? (seed | 0) : 2048;
  if (_flowPngCache.has(safeSeed)) _flowPngCache.delete(safeSeed);
  else if (_flowPngCache.size >= PNG_CACHE_LIMIT) _flowPngCache.delete(_flowPngCache.keys().next().value);
  _flowPngCache.set(safeSeed, png);
}

// @section get_cached_noise_png | 读取或烘焙并缓存 256x256 无缝噪声 32 位 PNG
function getCachedNoisePng(seed) {
  const safeSeed = Number.isFinite(seed) ? (seed | 0) : 1337;
  const hit = _noisePngCache.get(safeSeed);
  if (hit) {
    _noisePngCache.delete(safeSeed);
    _noisePngCache.set(safeSeed, hit);
    return hit;
  }
  const rgba = bakeSeamlessNoiseRgba(256, safeSeed);
  const png = encodePngRgba(256, 256, rgba, { level: 0 });
  if (_noisePngCache.size >= PNG_CACHE_LIMIT) _noisePngCache.delete(_noisePngCache.keys().next().value);
  _noisePngCache.set(safeSeed, png);
  return png;
}

// @section get_cached_flow_png | 读取或烘焙并缓存 256x256 旋度流场 32 位 PNG
function getCachedFlowPng(seed) {
  const safeSeed = Number.isFinite(seed) ? (seed | 0) : 2048;
  const hit = _flowPngCache.get(safeSeed);
  if (hit) {
    _flowPngCache.delete(safeSeed);
    _flowPngCache.set(safeSeed, hit);
    return hit;
  }
  const rgba = bakeSeamlessCurlFlowmapRgba(256, safeSeed);
  const png = encodePngRgba(256, 256, rgba, { level: 0 });
  if (_flowPngCache.size >= PNG_CACHE_LIMIT) _flowPngCache.delete(_flowPngCache.keys().next().value);
  _flowPngCache.set(safeSeed, png);
  return png;
}

// @section sanitize_id | 清洗为安全的小写下划线标识符并避开保留名
function sanitizeId(raw, fallback = "vfx") {
  const s = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const clean = s || fallback;
  return WIN_RESERVED_RE.test(clean) ? `vfx_${clean}` : clean;
}

// @section validate_namespace | 校验命名空间格式禁止非法字符与非字母开头
function validateNamespace(rawNs) {
  if (rawNs === undefined || rawNs === null || rawNs === "") return "pixvfx";
  if (typeof rawNs !== "string") {
    throw new TypeError("Invalid namespace: expected string");
  }
  if (rawNs.includes("\0") || rawNs.includes("/") || rawNs.includes("\\") || rawNs.includes("..")) {
    throw new Error(`Invalid namespace "${rawNs}": path separators, traversal, and null bytes are forbidden`);
  }
  let clean = rawNs
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_");
  let end = clean.length;
  while (end > 0 && clean.charCodeAt(end - 1) === 95) end -= 1;
  clean = clean.slice(0, end);
  if (!clean || !/^[a-z][a-z0-9_]*$/.test(clean) || WIN_RESERVED_RE.test(clean)) {
    throw new Error(`Invalid namespace "${rawNs}": must start with a lowercase letter (a-z), match /^[a-z][a-z0-9_]*$/, and not be a reserved name`);
  }
  return clean;
}

// @section validate_out_dir | 校验输出目录路径禁止空字节与穿越并受限边界
function validateOutDir(rawOutDir, allowedRoot) {
  const targetRaw = rawOutDir === undefined ? path.join(process.cwd(), "out_mc3d") : rawOutDir;
  if (typeof targetRaw !== "string" || !targetRaw.trim()) {
    throw new TypeError("Invalid outDir: expected non-empty string");
  }
  if (targetRaw.includes("\0")) {
    throw new Error("Invalid outDir: null byte rejected");
  }
  if (targetRaw.split(/[\\/]+/).includes("..")) {
    throw new Error(`Invalid outDir "${targetRaw}": path traversal segment '..' rejected`);
  }
  const resolved = path.resolve(targetRaw);
  if (allowedRoot !== undefined && allowedRoot !== null) {
    if (typeof allowedRoot !== "string" || !allowedRoot.trim() || allowedRoot.includes("\0") || allowedRoot.split(/[\\/]+/).includes("..")) {
      throw new Error("Invalid allowedRoot option");
    }
    const resolvedRoot = path.resolve(allowedRoot);
    const rel = path.relative(resolvedRoot, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Output directory "${resolved}" escapes allowedRoot "${resolvedRoot}"`);
    }
  }
  return resolved;
}

// @section resolve_canonical_root | 解析根目录规范路径并拒绝悬空符号链接
function resolveCanonicalRoot(rootPath) {
  const resolved = path.resolve(rootPath);
  let cur = resolved;
  while (true) {
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
    if (st) {
      let realAnc;
      try {
        realAnc = fs.realpathSync(cur);
      } catch (err) {
        throw new Error(`Invalid root path (dangling symlink): ${rootPath}`);
      }
      const tail = path.relative(cur, resolved);
      return tail ? path.resolve(realAnc, tail) : realAnc;
    }
    const next = path.dirname(cur);
    if (next === cur) return resolved;
    cur = next;
  }
}

// @section assert_contained_path | 确保所有导出子路径严格位于输出根目录内
function assertContainedPath(realRoot, targetPath, verifiedDirs = null) {
  const resolved = path.resolve(targetPath);
  const lexRel = path.relative(realRoot, resolved);
  if (lexRel.startsWith("..") || path.isAbsolute(lexRel)) {
    throw new Error(`Export target escapes output root: ${targetPath}`);
  }
  if (lexRel === "") {
    return resolved;
  }

  let targetStat = null;
  try {
    targetStat = fs.lstatSync(resolved);
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  if (targetStat && targetStat.isSymbolicLink()) {
    throw new Error(`Symlink target escapes output root: ${targetPath}`);
  }

  const parent = path.dirname(resolved);
  let deepestExisting = targetStat ? resolved : null;
  if (!verifiedDirs || !verifiedDirs.has(parent)) {
    let cur = parent;
    const newlyChecked = [];
    while (cur !== realRoot) {
      if (verifiedDirs && verifiedDirs.has(cur)) break;
      let st = null;
      try {
        st = fs.lstatSync(cur);
      } catch (err) {
        if (!err || err.code !== "ENOENT") throw err;
      }
      if (st) {
        if (st.isSymbolicLink()) {
          throw new Error(`Symlink parent escapes output root: ${targetPath}`);
        }
        if (!deepestExisting) deepestExisting = cur;
        if (st.isDirectory()) newlyChecked.push(cur);
      }
      const next = path.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
    if (deepestExisting) {
      const realAnc = fs.realpathSync(deepestExisting);
      const ancRel = path.relative(realRoot, realAnc);
      if (ancRel.startsWith("..") || path.isAbsolute(ancRel)) {
        throw new Error(`Symlink parent escapes output root: ${targetPath}`);
      }
      if (verifiedDirs) {
        for (const d of newlyChecked) verifiedDirs.add(d);
      }
    }
  } else if (targetStat) {
    const realTarget = fs.realpathSync(resolved);
    const realRel = path.relative(realRoot, realTarget);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      throw new Error(`Symlink target escapes output root: ${targetPath}`);
    }
  }
  return resolved;
}

// @section deterministic_uuid | 基于 SHA-256 生成确定性 UUID v4 格式标识
function deterministicUuid(seedStr) {
  const h = crypto.createHash("sha256").update(seedStr).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// @section ensure_dir | 递归创建受根目录约束的导出目录
function ensureDir(realRoot, dirPath, verifiedDirs = null) {
  const resolved = assertContainedPath(realRoot, dirPath, verifiedDirs);
  fs.mkdirSync(resolved, { recursive: true });
  const realDir = fs.realpathSync(resolved);
  const rel = path.relative(realRoot, realDir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Symlink directory escapes output root: ${dirPath}`);
  }
  if (verifiedDirs) {
    let cur = resolved;
    while (cur !== realRoot) {
      if (verifiedDirs.has(cur)) break;
      verifiedDirs.add(cur);
      const next = path.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }
}

// @section write_safe_file | 校验目录边界后写入导出文件
function writeSafeFile(realRoot, filePath, data, encoding, verifiedDirs = null) {
  const safePath = assertContainedPath(realRoot, filePath, verifiedDirs);
  if (encoding) {
    fs.writeFileSync(safePath, data, encoding);
  } else {
    fs.writeFileSync(safePath, data);
  }
}

// @section is_plain_object | 判断输入值是否为非数组普通对象
function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

// @section load_json_incremental | 增量读取 JSON 并在损坏时自动备份后重建
function loadJsonIncremental(realRoot, filePath, defaultObj, verifiedDirs = null) {
  const safePath = assertContainedPath(realRoot, filePath, verifiedDirs);
  if (!fs.existsSync(safePath)) return structuredClone(defaultObj);
  const raw = fs.readFileSync(safePath, "utf8");
  try {
    const parsed = JSON.parse(raw);
    if (isPlainObject(parsed)) return parsed;
  } catch {
    // Fall through to back up corrupt JSON
  }
  // Back up corrupt or non-object existing file before recreating
  writeSafeFile(realRoot, `${safePath}.bak`, raw, "utf8", verifiedDirs);
  return structuredClone(defaultObj);
}

// @section ensure_incremental_section | 校验增量嵌套对象并在异常时备份重置
function ensureIncrementalSection(realRoot, filePath, rootObj, fieldKey, defaultSection, verifiedDirs = null) {
  if (!isPlainObject(rootObj[fieldKey])) {
    const safePath = assertContainedPath(realRoot, filePath, verifiedDirs);
    if (fs.existsSync(safePath)) {
      const raw = fs.readFileSync(safePath, "utf8");
      writeSafeFile(realRoot, `${safePath}.bak`, raw, "utf8", verifiedDirs);
    }
    rootObj[fieldKey] = structuredClone(defaultSection);
  }
}

// @section build_clip_registry | 合并基础注册表与工程自定义色板
function buildClipRegistry(baseReg, customPalettes) {
  if (!Array.isArray(customPalettes) || customPalettes.length === 0) return baseReg;
  const preserveAi = a => ({ ...a, aiGenerated: Boolean(a.aiGenerated) });
  const extra = [];
  if (typeof baseReg.listCustom === "function") {
    for (const type of ["texture", "body", "trait", "element", "mc_shader", "mc_postfx"]) {
      const customList = baseReg.listCustom(type);
      for (let i = 0; i < customList.length; i++) {
        if (customList[i]) extra.push(preserveAi(customList[i]));
      }
    }
    const existingCustomPals = baseReg.listCustom("palette").filter(Boolean);
    return createRegistry([...existingCustomPals, ...customPalettes], extra);
  }
  for (const type of ["texture", "body", "trait", "element", "mc_shader", "mc_postfx"]) {
    for (const a of baseReg.list(type)) {
      if (a && !(isBuiltinAssetRef(a) && a.type === type)) extra.push(preserveAi(a));
    }
  }
  const existingCustomPals = baseReg.list("palette").filter(p => p && !(isBuiltinAssetRef(p) && p.type === "palette"));
  return createRegistry([...existingCustomPals, ...customPalettes], extra);
}

// @section compile_clip_for_audio_and_relief | 复用统一编译器生成用于音频与像素帧的扁平工程
function compileClipForAudioAndRelief(fileObj, registry) {
  const compiled = compileVfxFile(fileObj, registry);
  return {
    ...compiled,
    pipeline: "pixel",
    clip: {
      fps: compiled.clip.fps,
      frameCount: Math.min(240, Math.max(1, compiled.clip.frameCount))
    },
    customPalettes: Array.isArray(fileObj.customPalettes) ? fileObj.customPalettes : []
  };
}

// @section build_export_layers_meta | 提取全图层着色器网格与时间重映射导出元数据
function buildExportLayersMetadata(scene, ns, slug) {
  const rawLayers = Array.isArray(scene?.layers) ? scene.layers : [];
  return rawLayers.map((l, idx) => {
    const shaderKind = l?.mcShader?.shaderKind || "mc_energy_mesh";
    const meshMode = l?.meshMode || "ribbon3d";
    const params = l?.mcShader?.params || {};
    const suffix = idx === 0 ? "" : `_l${idx}`;
    const matName = `${ns}_${slug}${suffix}`;
    const bodyMatName = `${ns}_${slug}${suffix}_body`;
    return {
      index: idx,
      id: l?.id || `layer_${idx}`,
      kind: l?.kind || "ribbon",
      name: l?.name || `layer_${idx}`,
      shaderKind,
      shaderModeId: SHADER_MODE_IDS[shaderKind] ?? 0,
      meshMode,
      meshModeId: MESH_MODE_IDS[meshMode] ?? 0,
      isDualInk: shaderKind === "mc_ink_gold",
      scaleBlocks: Number.isFinite(params.scaleBlocks) ? params.scaleBlocks : 3.2,
      elevation: Number.isFinite(params.elevation) ? params.elevation : 1.0,
      glowWeight: Number.isFinite(params.glowWeight) ? params.glowWeight : 0.85,
      tiltPitch: Number.isFinite(params.tiltPitch) ? params.tiltPitch : 0,
      tiltRoll: Number.isFinite(params.tiltRoll) ? params.tiltRoll : 0,
      curvature: Number.isFinite(params.curvature) ? params.curvature : 0.55,
      extrudeDepth: Number.isFinite(params.extrudeDepth) ? params.extrudeDepth : 0.18,
      frameStart: Number.isFinite(l?.frameStart) ? l.frameStart : 0,
      frameEnd: Number.isFinite(l?.frameEnd) ? l.frameEnd : Math.max(0, (scene?.frameCount || 1) - 1),
      peakFrame: Number.isFinite(l?.peakFrame) ? l.peakFrame : 0,
      timeOffset: Number.isFinite(l?.timeOffset) ? l.timeOffset : 0,
      timeScale: Number.isFinite(l?.timeScale) ? l.timeScale : 1,
      seamlessLoop: Boolean(l?.seamlessLoop),
      matName,
      bodyMatName,
      materialKey: `${matName}:entity_static`,
      bodyMaterialKey: `${bodyMatName}:entity_static`,
      rcDefaultId: `controller.render.${matName}`,
      rcBodyId: `controller.render.${bodyMatName}`
    };
  });
}

// @section write_manifests_if_needed | 按需生成基岩版资源包与行为包 manifest.json
function writeManifestsIfNeeded(realRoot, rpDir, bpDir, ns, verifiedDirs = null) {
  const rpManifestPath = path.join(rpDir, "manifest.json");
  const bpManifestPath = path.join(bpDir, "manifest.json");
  const rpUuid = deterministicUuid(`${ns}:rp:header`);
  const rpModUuid = deterministicUuid(`${ns}:rp:module`);
  const bpUuid = deterministicUuid(`${ns}:bp:header`);
  const bpModUuid = deterministicUuid(`${ns}:bp:module`);

  if (!fs.existsSync(rpManifestPath)) {
    writeSafeFile(
      realRoot,
      rpManifestPath,
      JSON.stringify({
        format_version: 2,
        header: {
          name: `${ns} 3D VFX Resource Pack`,
          description: "Exported by Anormal VFX Studio (3D Mesh + ES100 GLSL + 5-Pass PostProcess)",
          uuid: rpUuid,
          version: [1, 0, 0],
          min_engine_version: [1, 18, 0]
        },
        modules: [
          {
            type: "resources",
            uuid: rpModUuid,
            version: [1, 0, 0]
          }
        ]
      }, null, 2),
      "utf8",
      verifiedDirs
    );
  }

  if (!fs.existsSync(bpManifestPath)) {
    writeSafeFile(
      realRoot,
      bpManifestPath,
      JSON.stringify({
        format_version: 2,
        header: {
          name: `${ns} 3D VFX Behavior Pack`,
          description: "NetEase ModSDK Python 2.7 3D VFX Client Runtime",
          uuid: bpUuid,
          version: [1, 0, 0],
          min_engine_version: [1, 18, 0]
        },
        modules: [
          {
            type: "data",
            uuid: bpModUuid,
            version: [1, 0, 0]
          }
        ],
        dependencies: [
          {
            uuid: rpUuid,
            version: [1, 0, 0]
          }
        ]
      }, null, 2),
      "utf8",
      verifiedDirs
    );
  }
}

// @section export_vfx_to_mc3d | 导出 vfx-file/1 工程列表为完整 MC 3D 资源包与行为包
export function exportVfxToMc3d(fileObjs, registry, options = {}) {
  if (!Array.isArray(fileObjs) || fileObjs.length === 0) {
    throw new TypeError("exportVfxToMc3d requires a non-empty array of vfx-file/1 objects");
  }
  for (let i = 0; i < fileObjs.length; i++) {
    const f = fileObjs[i];
    if (!f || typeof f !== "object" || Array.isArray(f)) {
      throw new TypeError(`Invalid VFX file object at index ${i}`);
    }
  }
  if (options !== null && options !== undefined && (typeof options !== "object" || Array.isArray(options))) {
    throw new TypeError("Invalid options: expected object");
  }
  const opts = options || {};
  const ns = validateNamespace(opts.namespace);
  const outDir = validateOutDir(opts.outDir, opts.allowedRoot);
  const includeManifests = opts.includeManifests !== false;
  const reg = registry || getDefaultRegistry();

  let realAllowed = null;
  if (opts.allowedRoot !== undefined && opts.allowedRoot !== null) {
    const resolvedAllowed = path.resolve(opts.allowedRoot);
    realAllowed = resolveCanonicalRoot(resolvedAllowed);
    const relFromAllowed = path.relative(resolvedAllowed, outDir);
    const candidateOutDir = relFromAllowed ? path.resolve(realAllowed, relFromAllowed) : realAllowed;
    assertContainedPath(realAllowed, candidateOutDir);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const realOutDir = fs.realpathSync(outDir);
  if (realAllowed !== null) {
    const rel = path.relative(realAllowed, realOutDir);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Resolved output directory "${realOutDir}" escapes allowedRoot "${realAllowed}"`);
    }
  }

  const verifiedDirs = new Set([realOutDir]);
  const rpDir = path.join(realOutDir, "RP");
  const bpDir = path.join(realOutDir, "BP");
  const pkgName = `${ns}_vfx`;

  const dirs = [
    path.join(rpDir, "models", "entity"),
    path.join(rpDir, "entity"),
    path.join(rpDir, "render_controllers"),
    path.join(rpDir, "materials"),
    path.join(rpDir, "shaders", "glsl"),
    path.join(rpDir, "textures", ns),
    path.join(rpDir, "sounds", ns),
    path.join(bpDir, "scripts", pkgName)
  ];
  for (const d of dirs) ensureDir(realOutDir, d, verifiedDirs);

  // Shared GLSL header & fullscreen post quad vertex
  const commonHPath = path.join(rpDir, "shaders", "glsl", `${ns}_vfx_common.h`);
  const ppQuadPath = path.join(rpDir, "shaders", "glsl", `${ns}_pp_quad.vertex`);
  writeSafeFile(realOutDir, commonHPath, generateCommonHeader(ns), "utf8", verifiedDirs);
  writeSafeFile(realOutDir, ppQuadPath, generatePostQuadVertex(ns), "utf8", verifiedDirs);

  // Incremental material & sound definition files
  const entityMatPath = path.join(rpDir, "materials", "entity.material");
  const postMatPath = path.join(rpDir, "materials", "postprocess.material");
  const soundDefsPath = path.join(rpDir, "sounds", "sound_definitions.json");

  const entityMatJson = loadJsonIncremental(realOutDir, entityMatPath, { materials: { version: "1.0.0" } }, verifiedDirs);
  ensureIncrementalSection(realOutDir, entityMatPath, entityMatJson, "materials", { version: "1.0.0" }, verifiedDirs);

  const postMatJson = loadJsonIncremental(realOutDir, postMatPath, { materials: { version: "1.0.0" } }, verifiedDirs);
  ensureIncrementalSection(realOutDir, postMatPath, postMatJson, "materials", { version: "1.0.0" }, verifiedDirs);

  const soundDefsJson = loadJsonIncremental(realOutDir, soundDefsPath, { format_version: "1.14.0", sound_definitions: {} }, verifiedDirs);
  ensureIncrementalSection(realOutDir, soundDefsPath, soundDefsJson, "sound_definitions", {}, verifiedDirs);

  const usedSlugs = new Set();
  const slugs = new Array(fileObjs.length);
  for (let idx = 0; idx < fileObjs.length; idx++) {
    const fileObj = fileObjs[idx];
    const baseSlug = sanitizeId(fileObj.id || fileObj.name || `effect_${idx + 1}`, `effect_${idx + 1}`);
    let slug = baseSlug;
    let dup = 2;
    while (usedSlugs.has(slug)) {
      slug = `${baseSlug}_${dup++}`;
    }
    usedSlugs.add(slug);
    slugs[idx] = slug;
  }

  // @section export_vfx_to_mc3d:parallel_guard | 超过 96 帧时走顺序路径避免并行工作器截断
  let parallelPrepared = null;
  let canUseParallel = fileObjs.length > 1 && resolveWorkerCount() > 0;
  if (canUseParallel) {
    for (let idx = 0; idx < fileObjs.length; idx++) {
      const f = fileObjs[idx];
      const clipReg = buildClipRegistry(reg, f.customPalettes);
      if (compileVfxFile(f, clipReg).clip.frameCount > 96) {
        canUseParallel = false;
        break;
      }
    }
  }
  if (canUseParallel) {
    const basePals = extractAllBuiltinPalettes(reg);
    if (basePals !== null) {
      const batchItems = new Array(fileObjs.length);
      for (let idx = 0; idx < fileObjs.length; idx++) {
        const fileObj = fileObjs[idx];
        const filePals = Array.isArray(fileObj.customPalettes) ? fileObj.customPalettes : [];
        batchItems[idx] = {
          fileObj,
          slug: slugs[idx],
          ns,
          idx,
          customPalettes: basePals.length && filePals.length
            ? [...basePals, ...filePals]
            : (filePals.length ? filePals : basePals)
        };
      }
      parallelPrepared = dispatchBatchSync(BATCH_KIND.MC3D_TEMPLATE, batchItems, {
        cachedNoiseSeeds: [..._noisePngCache.keys()],
        cachedFlowSeeds: [..._flowPngCache.keys()]
      });
    }
  }

  const effects = [];
  const pyEntries = [];

  for (let idx = 0; idx < fileObjs.length; idx++) {
    const fileObj = fileObjs[idx];
    const slug = slugs[idx];

    const geometryId = `geometry.${ns}_${slug}`;
    const entityId = `${ns}:${slug}`;
    const matName = `${ns}_${slug}`;
    const materialKey = `${matName}:entity_static`;
    const bodyMatName = `${ns}_${slug}_body`;
    const bodyMaterialKey = `${bodyMatName}:entity_static`;
    const rcDefaultId = `controller.render.${ns}_${slug}`;
    const rcBodyId = `controller.render.${ns}_${slug}_body`;
    const postName = `${ns}_${slug}_pp`;
    const soundName = `${ns}.${slug}`;

    let primaryShaderKind;
    let meshMode;
    let scaleBlocks;
    let glowWeight;
    let elevation;
    let sceneName;
    let sceneFps;
    let sceneFrameCount;
    let durationSec;
    let peakTimes;
    let pf;
    let layersMeta;
    let geoJson;
    let noisePng;
    let flowPng;
    let framesPng;
    let hasFrames;
    let vertCode;
    let fragCode;
    let ppShaders;
    let wavBuf;

    if (parallelPrepared) {
      const { meta, bin } = parallelPrepared[idx];
      let off = 0;
      const workerNoise = meta.noiseLen > 0 ? Buffer.from(bin.subarray(off, off + meta.noiseLen)) : null;
      off += meta.noiseLen;
      const workerFlow = meta.flowLen > 0 ? Buffer.from(bin.subarray(off, off + meta.flowLen)) : null;
      off += meta.flowLen;
      const workerFrames = meta.framesLen > 0 ? Buffer.from(bin.subarray(off, off + meta.framesLen)) : null;
      off += meta.framesLen;
      wavBuf = Buffer.from(bin.subarray(off, off + meta.wavLen));

      if (workerNoise) {
        putCachedNoisePng(meta.noiseSeed, workerNoise);
        noisePng = workerNoise;
      } else {
        noisePng = getCachedNoisePng(meta.noiseSeed);
      }
      if (workerFlow) {
        putCachedFlowPng(meta.noiseSeed + 77, workerFlow);
        flowPng = workerFlow;
      } else {
        flowPng = getCachedFlowPng(meta.noiseSeed + 77);
      }
      hasFrames = meta.hasFrames;
      framesPng = workerFrames;
      primaryShaderKind = meta.primaryShaderKind;
      meshMode = meta.meshMode;
      scaleBlocks = meta.scaleBlocks;
      glowWeight = meta.glowWeight;
      elevation = meta.elevation;
      sceneName = meta.sceneName;
      durationSec = meta.durationSec;
      peakTimes = meta.peakTimes;
      pf = meta.postfx || {};
      geoJson = meta.geoJson;
      vertCode = meta.vertex;
      fragCode = meta.fragment;
      ppShaders = meta.ppShaders;

      const clipReg = buildClipRegistry(reg, fileObj.customPalettes);
      const sceneMeta = compileMc3dScene(fileObj, clipReg);
      const fragFcMatch = typeof fragCode === "string"
        ? fragCode.match(/const\s+float\s+VFX_FRAME_COUNT\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*;/)
        : null;
      sceneFps = sceneMeta.fps;
      sceneFrameCount = fragFcMatch ? Math.round(Number(fragFcMatch[1])) : (hasFrames ? sceneMeta.frameCount : 1);
      layersMeta = buildExportLayersMetadata(sceneMeta, ns, slug);
    } else {
      const clipReg = buildClipRegistry(reg, fileObj.customPalettes);
      const clipProj = compileClipForAudioAndRelief(fileObj, clipReg);
      const renderRes = clipProj.layers.length ? renderClip(clipProj, clipReg) : null;
      const scene = compileMc3dScene(fileObj, clipReg, renderRes);

      hasFrames = Boolean(renderRes?.frames?.length);
      scene.frameCount = hasFrames ? renderRes.frames.length : 1;

      const primaryLayer = scene.layers[0];
      primaryShaderKind = primaryLayer?.mcShader?.shaderKind || "mc_energy_mesh";
      meshMode = primaryLayer?.meshMode || "ribbon3d";
      scaleBlocks = primaryLayer?.mcShader?.params?.scaleBlocks ?? 3.2;
      glowWeight = primaryLayer?.mcShader?.params?.glowWeight ?? 0.85;
      elevation = primaryLayer?.mcShader?.params?.elevation ?? 1.0;
      sceneName = scene.name;
      sceneFps = scene.fps;
      sceneFrameCount = scene.frameCount;
      durationSec = scene.durationSec;
      peakTimes = scene.peakTimes || [];
      pf = scene.postfx || {};
      layersMeta = buildExportLayersMetadata(scene, ns, slug);
      geoJson = serializeBedrockPolyMeshGeo(geometryId, scene.boundsBlocks);

      const noiseSeed = (primaryLayer?.seed || 1337) + idx * 31;
      noisePng = getCachedNoisePng(noiseSeed);
      flowPng = getCachedFlowPng(noiseSeed + 77);
      framesPng = hasFrames
        ? encodePngRgbaCompositeSheet(renderRes.frames, renderRes.width, renderRes.height)
        : null;

      vertCode = generateEntityVertex(ns, slug, scene);
      fragCode = generateEntityFragment(ns, slug, scene);
      ppShaders = generatePostProcessShaders(ns, slug, scene);

      const audio = renderRes
        ? bakeClipAudio(renderRes, clipProj, clipReg)
        : { wetL: new Float32Array(4410), wetR: new Float32Array(4410) };
      wavBuf = encodeWavPcm16(audio.wetL, audio.wetR);
    }

    const isDualInk = primaryShaderKind === "mc_ink_gold";

    // 1. Bedrock parametric curved 3D voxel-volume poly_mesh .geo.json (pre-serialized static poly_mesh)
    const geoPath = path.join(rpDir, "models", "entity", `${ns}_${slug}.geo.json`);
    writeSafeFile(realOutDir, geoPath, geoJson, "utf8", verifiedDirs);

    // 2. Seamless 3-channel noise PNG (A=255, slot 1) + 2D Curl Flowmap PNG (A=255, slot 2) + Crisp pixel-art flipbook strip PNG (slot 0)
    const noisePath = path.join(rpDir, "textures", ns, `${slug}_noise.png`);
    writeSafeFile(realOutDir, noisePath, noisePng, undefined, verifiedDirs);

    const flowPath = path.join(rpDir, "textures", ns, `${slug}_flow.png`);
    writeSafeFile(realOutDir, flowPath, flowPng, undefined, verifiedDirs);

    const framesPath = path.join(rpDir, "textures", ns, `${slug}_frames.png`);
    if (hasFrames && framesPng) {
      writeSafeFile(realOutDir, framesPath, framesPng, undefined, verifiedDirs);
    } else {
      writeSafeFile(realOutDir, framesPath, noisePng, undefined, verifiedDirs);
    }
    const entityFramesRel = `textures/${ns}/${slug}_frames`;
    const entityNoiseRel = `textures/${ns}/${slug}_noise`;
    const entityFlowRel = `textures/${ns}/${slug}_flow`;

    // 3. GLSL Shaders (entity vertex/fragment + 5 post-process fragment passes)
    const vertPath = path.join(rpDir, "shaders", "glsl", `${ns}_${slug}.vertex`);
    const fragPath = path.join(rpDir, "shaders", "glsl", `${ns}_${slug}.fragment`);
    writeSafeFile(realOutDir, vertPath, vertCode, "utf8", verifiedDirs);
    writeSafeFile(realOutDir, fragPath, fragCode, "utf8", verifiedDirs);

    const ppMainPath = path.join(rpDir, "shaders", "glsl", `${ns}_${slug}_pp_main.fragment`);
    const ppExtractPath = path.join(rpDir, "shaders", "glsl", `${ns}_${slug}_pp_extract.fragment`);
    const ppBlurHPath = path.join(rpDir, "shaders", "glsl", `${ns}_${slug}_pp_blur_h.fragment`);
    const ppBlurVPath = path.join(rpDir, "shaders", "glsl", `${ns}_${slug}_pp_blur_v.fragment`);
    const ppComposePath = path.join(rpDir, "shaders", "glsl", `${ns}_${slug}_pp_compose.fragment`);
    writeSafeFile(realOutDir, ppMainPath, ppShaders.ppMain, "utf8", verifiedDirs);
    writeSafeFile(realOutDir, ppExtractPath, ppShaders.ppExtract, "utf8", verifiedDirs);
    writeSafeFile(realOutDir, ppBlurHPath, ppShaders.ppBlurH, "utf8", verifiedDirs);
    writeSafeFile(realOutDir, ppBlurVPath, ppShaders.ppBlurV, "utf8", verifiedDirs);
    writeSafeFile(realOutDir, ppComposePath, ppShaders.ppCompose, "utf8", verifiedDirs);

    // @section export_vfx_to_mc3d:entity_materials | 注册主层与次级图层双遍实体材质及渲染控制器
    const makeSamplerStates = () => [
      { samplerIndex: 0, textureFilter: "Point", textureWrap: "Clamp" },
      { samplerIndex: 1, textureFilter: "Bilinear", textureWrap: "Repeat" },
      { samplerIndex: 2, textureFilter: "Bilinear", textureWrap: "Repeat" }
    ];

    // 4. Incremental entity.material entries (Dual-Pass: Solid Pixel-Art Body + Selective Hot-Core Glow)
    entityMatJson.materials[bodyMaterialKey] = {
      vertexShader: `shaders/${ns}_${slug}.vertex`,
      fragmentShader: `shaders/${ns}_${slug}.fragment`,
      defines: isDualInk ? ["VFX_PASS_BODY", "VFX_PASS_INK"] : ["VFX_PASS_BODY"],
      vertexFields: [{ field: "Position" }, { field: "Normal" }, { field: "UV0" }],
      states: ["Blending", "DisableCulling", "DisableDepthWrite"],
      blendSrc: "SourceAlpha",
      blendDst: "InvSourceAlpha",
      alphaSrc: "Zero",
      alphaDst: "One",
      samplerStates: makeSamplerStates()
    };

    entityMatJson.materials[materialKey] = {
      vertexShader: `shaders/${ns}_${slug}.vertex`,
      fragmentShader: `shaders/${ns}_${slug}.fragment`,
      vertexFields: [{ field: "Position" }, { field: "Normal" }, { field: "UV0" }],
      states: ["Blending", "DisableCulling", "DisableDepthWrite"],
      blendSrc: "One",
      blendDst: "One",
      alphaSrc: "One",
      alphaDst: "Zero",
      samplerStates: makeSamplerStates()
    };

    const secondaryLayerCount = Math.min(layersMeta.length, 16);
    for (let li = 1; li < secondaryLayerCount; li++) {
      const lm = layersMeta[li];
      const layerDefine = `VFX_LAYER_${li}`;
      entityMatJson.materials[lm.bodyMaterialKey] = {
        vertexShader: `shaders/${ns}_${slug}.vertex`,
        fragmentShader: `shaders/${ns}_${slug}.fragment`,
        defines: lm.isDualInk ? ["VFX_PASS_BODY", "VFX_PASS_INK", layerDefine] : ["VFX_PASS_BODY", layerDefine],
        vertexFields: [{ field: "Position" }, { field: "Normal" }, { field: "UV0" }],
        states: ["Blending", "DisableCulling", "DisableDepthWrite"],
        blendSrc: "SourceAlpha",
        blendDst: "InvSourceAlpha",
        alphaSrc: "Zero",
        alphaDst: "One",
        samplerStates: makeSamplerStates()
      };
      entityMatJson.materials[lm.materialKey] = {
        vertexShader: `shaders/${ns}_${slug}.vertex`,
        fragmentShader: `shaders/${ns}_${slug}.fragment`,
        defines: [layerDefine],
        vertexFields: [{ field: "Position" }, { field: "Normal" }, { field: "UV0" }],
        states: ["Blending", "DisableCulling", "DisableDepthWrite"],
        blendSrc: "One",
        blendDst: "One",
        alphaSrc: "One",
        alphaDst: "Zero",
        samplerStates: makeSamplerStates()
      };
    }

    // 5. Incremental postprocess.material (5-pass chain; depth_enable ONLY on Pass 0)
    const passNames = [
      `${ns}_${slug}_pp_main`,
      `${ns}_${slug}_pp_extract`,
      `${ns}_${slug}_pp_blur_h`,
      `${ns}_${slug}_pp_blur_v`,
      `${ns}_${slug}_pp_compose`
    ];
    postMatJson.materials[`${passNames[0]}:pass_common`] = {
      vertexShader: `shaders/${ns}_pp_quad.vertex`,
      fragmentShader: `shaders/${ns}_${slug}_pp_main.fragment`,
      depth_enable: true,
      samplerStates: [
        { samplerIndex: 0, textureFilter: "Bilinear", textureWrap: "Clamp" },
        { samplerIndex: 2, textureFilter: "Point", textureWrap: "Clamp" }
      ]
    };
    postMatJson.materials[`${passNames[1]}:pass_common`] = {
      vertexShader: `shaders/${ns}_pp_quad.vertex`,
      fragmentShader: `shaders/${ns}_${slug}_pp_extract.fragment`,
      scale: 0.25,
      samplerStates: [{ samplerIndex: 0, textureFilter: "Bilinear", textureWrap: "Clamp" }]
    };
    postMatJson.materials[`${passNames[2]}:pass_common`] = {
      vertexShader: `shaders/${ns}_pp_quad.vertex`,
      fragmentShader: `shaders/${ns}_${slug}_pp_blur_h.fragment`,
      scale: 0.25,
      samplerStates: [{ samplerIndex: 0, textureFilter: "Bilinear", textureWrap: "Clamp" }]
    };
    postMatJson.materials[`${passNames[3]}:pass_common`] = {
      vertexShader: `shaders/${ns}_pp_quad.vertex`,
      fragmentShader: `shaders/${ns}_${slug}_pp_blur_v.fragment`,
      scale: 0.25,
      samplerStates: [{ samplerIndex: 0, textureFilter: "Bilinear", textureWrap: "Clamp" }]
    };
    postMatJson.materials[`${passNames[4]}:pass_common`] = {
      vertexShader: `shaders/${ns}_pp_quad.vertex`,
      fragmentShader: `shaders/${ns}_${slug}_pp_compose.fragment`,
      samplerStates: [
        { samplerIndex: 0, textureFilter: "Bilinear", textureWrap: "Clamp" },
        { samplerIndex: 3, textureFilter: "Bilinear", textureWrap: "Clamp" }
      ]
    };

    // 6. Render controllers & client entity JSON (Dual-Pass: Body first, Additive Glow second, per layer)
    const rcDefs = {
      [rcBodyId]: {
        geometry: "Geometry.default",
        materials: [{ "*": "Material.body" }],
        textures: ["Texture.default", "Texture.noise", "Texture.flow"]
      },
      [rcDefaultId]: {
        geometry: "Geometry.default",
        materials: [{ "*": "Material.default" }],
        textures: ["Texture.default", "Texture.noise", "Texture.flow"]
      }
    };
    const entityMaterials = { body: bodyMatName, default: matName };
    const entityRenderControllers = [rcBodyId, rcDefaultId];
    for (let li = 1; li < secondaryLayerCount; li++) {
      const lm = layersMeta[li];
      const bodySlot = `body_l${li}`;
      const defSlot = `default_l${li}`;
      entityMaterials[bodySlot] = lm.bodyMatName;
      entityMaterials[defSlot] = lm.matName;
      rcDefs[lm.rcBodyId] = {
        geometry: "Geometry.default",
        materials: [{ "*": `Material.${bodySlot}` }],
        textures: ["Texture.default", "Texture.noise", "Texture.flow"]
      };
      rcDefs[lm.rcDefaultId] = {
        geometry: "Geometry.default",
        materials: [{ "*": `Material.${defSlot}` }],
        textures: ["Texture.default", "Texture.noise", "Texture.flow"]
      };
      entityRenderControllers.push(lm.rcBodyId, lm.rcDefaultId);
    }
    const rcObj = {
      format_version: "1.8.0",
      render_controllers: rcDefs
    };
    const rcPath = path.join(rpDir, "render_controllers", `${ns}_${slug}.render_controllers.json`);
    writeSafeFile(realOutDir, rcPath, JSON.stringify(rcObj, null, 2), "utf8", verifiedDirs);

    const entityDesc = {
      identifier: entityId,
      materials: entityMaterials,
      textures: { default: entityFramesRel, noise: entityNoiseRel, flow: entityFlowRel },
      geometry: { default: geometryId },
      render_controllers: entityRenderControllers
    };
    const entityPath = path.join(rpDir, "entity", `${ns}_${slug}.entity.json`);
    writeSafeFile(
      realOutDir,
      entityPath,
      JSON.stringify({ format_version: "1.10.0", "minecraft:client_entity": { description: entityDesc } }, null, 2),
      "utf8",
      verifiedDirs
    );

    // 7. DSP WAV audio + incremental sound_definitions.json
    const wavPath = path.join(rpDir, "sounds", ns, `${slug}.wav`);
    writeSafeFile(realOutDir, wavPath, wavBuf, undefined, verifiedDirs);
    soundDefsJson.sound_definitions[soundName] = {
      category: "neutral",
      sounds: [{ name: `sounds/${ns}/${slug}`, volume: 1.0, pitch: 1.0 }]
    };

    const hasPostFx = Boolean(
      pf.bloom?.enabled ||
      pf.depthLight?.enabled ||
      pf.depthOutline?.enabled ||
      pf.envDarken?.enabled ||
      pf.spaceWarp?.enabled ||
      pf.impactFrame?.enabled
    );

    const effectRecord = {
      slug,
      name: sceneName,
      entityId,
      geometryId,
      materialKey,
      bodyMaterialKey,
      isDualInk,
      shaderKind: primaryShaderKind,
      meshMode,
      fps: sceneFps,
      frameCount: sceneFrameCount,
      layerCount: layersMeta.length,
      layers: layersMeta,
      postName,
      postPassMaterials: passNames,
      hasPostFx,
      soundName,
      durationSec,
      files: {
        geo: geoPath,
        entity: entityPath,
        renderController: rcPath,
        noisePng: noisePath,
        flowPng: flowPath,
        framesPng: framesPath,
        vertex: vertPath,
        fragment: fragPath,
        ppMain: ppMainPath,
        ppExtract: ppExtractPath,
        ppBlurH: ppBlurHPath,
        ppBlurV: ppBlurVPath,
        ppCompose: ppComposePath,
        wav: wavPath
      }
    };
    effects.push(effectRecord);

    pyEntries.push({
      slug,
      entityId,
      postName,
      postPassMaterials: passNames,
      hasPostFx,
      soundName,
      durationSec,
      scaleBlocks,
      shaderModeId: SHADER_MODE_IDS[primaryShaderKind] ?? 0,
      meshModeId: MESH_MODE_IDS[meshMode] ?? 0,
      glowWeight,
      elevation,
      peakTimes
    });
  }

  // Write merged materials & sound definitions
  writeSafeFile(realOutDir, entityMatPath, JSON.stringify(entityMatJson, null, 2), "utf8", verifiedDirs);
  writeSafeFile(realOutDir, postMatPath, JSON.stringify(postMatJson, null, 2), "utf8", verifiedDirs);
  writeSafeFile(realOutDir, soundDefsPath, JSON.stringify(soundDefsJson, null, 2), "utf8", verifiedDirs);

  // Write BP Python 2.7 runtime scripts
  const pyDir = path.join(bpDir, "scripts", pkgName);
  const pyFilesMap = {
    "__init__.py": generateInitPy(),
    "modMain.py": generateModMainPy(ns, pkgName),
    "camera_view.py": generateCameraViewPy(),
    "post_lease.py": generatePostLeasePy(),
    "effect_profiles.py": generateEffectProfilesPy(pyEntries),
    "vfx_client_system.py": generateVfxClientSystemPy(ns, pkgName)
  };
  const pyFiles = [];
  for (const [fname, content] of Object.entries(pyFilesMap)) {
    const fp = path.join(pyDir, fname);
    writeSafeFile(realOutDir, fp, content, "utf8", verifiedDirs);
    pyFiles.push(fp);
  }

  if (includeManifests) {
    writeManifestsIfNeeded(realOutDir, rpDir, bpDir, ns, verifiedDirs);
  }

  const exportResult = {
    outDir: realOutDir,
    rpDir,
    bpDir,
    namespace: ns,
    pkgName,
    effects,
    sharedFiles: {
      commonH: commonHPath,
      ppQuadVertex: ppQuadPath,
      entityMaterial: entityMatPath,
      postMaterial: postMatPath,
      soundDefs: soundDefsPath,
      pyFiles
    }
  };

  const validation = validateMc3dExport(exportResult);
  const manifestPath = path.join(realOutDir, "mc3d-manifest.json");
  writeSafeFile(
    realOutDir,
    manifestPath,
    JSON.stringify({
      ok: validation.ok,
      exportedAt: new Date().toISOString(),
      namespace: ns,
      pkgName,
      outDir: realOutDir,
      effectCount: effects.length,
      effects: effects.map(e => ({
        slug: e.slug,
        name: e.name,
        entityId: e.entityId,
        shaderKind: e.shaderKind,
        meshMode: e.meshMode,
        fps: e.fps,
        frameCount: e.frameCount,
        layerCount: e.layerCount,
        layers: e.layers,
        postName: e.postName,
        soundName: e.soundName,
        durationSec: e.durationSec
      })),
      validation
    }, null, 2),
    "utf8"
  );

  return {
    ok: validation.ok,
    outDir: realOutDir,
    namespace: ns,
    pkgName,
    effects,
    validation,
    manifestPath
  };
}
