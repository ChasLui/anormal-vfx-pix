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
import { createRegistry } from "../assets/registry.js";
import { compileVfxFile } from "../core/vfx-file.js";
import { renderClip } from "../core/pipeline.js";
import { bakeClipAudio } from "../audio/clip-audio.js";
import { bakeSeamlessNoiseRgba, bakeSeamlessCurlFlowmapRgba } from "../core/noise-baker.js";
import { encodePngRgba, encodeWavPcm16 } from "../node/media-encode.mjs";
import { compileMc3dScene } from "./compiler.js";
import { buildBedrockPolyMeshGeo } from "./mesh-builder.js";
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

// @section sanitize_id | 清洗为安全的小写下划线标识符并避开保留名
function sanitizeId(raw, fallback = "vfx") {
  const s = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const clean = s || fallback;
  return WIN_RESERVED_RE.test(clean) ? `vfx_${clean}` : clean;
}

// @section validate_namespace | 校验命名空间禁止空字节路径分隔符与穿越片段
function validateNamespace(rawNs) {
  if (rawNs === undefined || rawNs === null || rawNs === "") return "pixvfx";
  if (typeof rawNs !== "string") {
    throw new TypeError("Invalid namespace: expected string");
  }
  if (rawNs.includes("\0") || rawNs.includes("/") || rawNs.includes("\\") || rawNs.includes("..")) {
    throw new Error(`Invalid namespace "${rawNs}": path separators, traversal, and null bytes are forbidden`);
  }
  const clean = rawNs
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!clean || WIN_RESERVED_RE.test(clean)) {
    throw new Error(`Invalid namespace "${rawNs}": must contain alphanumeric characters and not be a reserved name`);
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

// @section assert_contained_path | 确保所有导出子路径严格位于输出根目录内
function assertContainedPath(realRoot, targetPath) {
  const resolved = path.resolve(targetPath);
  const lexRel = path.relative(realRoot, resolved);
  if (lexRel.startsWith("..") || path.isAbsolute(lexRel)) {
    throw new Error(`Export target escapes output root: ${targetPath}`);
  }
  const parent = path.dirname(resolved);
  if (fs.existsSync(parent)) {
    const realParent = fs.realpathSync(parent);
    const parentRel = path.relative(realRoot, realParent);
    if (parentRel.startsWith("..") || path.isAbsolute(parentRel)) {
      throw new Error(`Symlink parent escapes output root: ${targetPath}`);
    }
  }
  if (fs.existsSync(resolved)) {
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
function ensureDir(realRoot, dirPath) {
  assertContainedPath(realRoot, dirPath);
  fs.mkdirSync(dirPath, { recursive: true });
}

// @section write_safe_file | 校验目录边界后写入导出文件
function writeSafeFile(realRoot, filePath, data, encoding) {
  const safePath = assertContainedPath(realRoot, filePath);
  if (encoding) {
    fs.writeFileSync(safePath, data, encoding);
  } else {
    fs.writeFileSync(safePath, data);
  }
}

// @section load_json_incremental | 增量读取 JSON 并在损坏时自动备份后重建
function loadJsonIncremental(realRoot, filePath, defaultObj) {
  const safePath = assertContainedPath(realRoot, filePath);
  if (!fs.existsSync(safePath)) return structuredClone(defaultObj);
  const raw = fs.readFileSync(safePath, "utf8");
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // Back up corrupt existing file before recreating
    writeSafeFile(realRoot, `${safePath}.bak`, raw, "utf8");
  }
  return structuredClone(defaultObj);
}

// @section build_clip_registry | 合并基础注册表与工程自定义色板而不丢失扩展资产
function buildClipRegistry(baseReg, customPalettes) {
  if (!Array.isArray(customPalettes) || customPalettes.length === 0) return baseReg;
  const extra = [];
  for (const type of ["texture", "body", "trait", "element", "mc_shader", "mc_postfx"]) {
    for (const a of baseReg.list(type)) {
      if (a.aiGenerated || a.custom) extra.push(a);
    }
  }
  const existingCustomPals = baseReg.list("palette").filter(p => p.custom);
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
      frameCount: Math.min(96, Math.max(1, compiled.clip.frameCount))
    },
    customPalettes: Array.isArray(fileObj.customPalettes) ? fileObj.customPalettes : []
  };
}

// @section stitch_frames_horizontal | 将前后景序列帧水平拼接为单张条带 RGBA 缓冲
function stitchFramesHorizontal(frames, W, H) {
  const N = frames.length;
  const out = new Uint8Array(W * N * H * 4);
  for (let f = 0; f < N; f++) {
    const front = frames[f].front;
    const back = frames[f].back;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const si = (y * W + x) * 4;
        const di = (y * W * N + f * W + x) * 4;
        const fa = front[si + 3] / 255;
        const ba = back[si + 3] / 255;
        const a = fa + ba * (1 - fa);
        out[di + 3] = Math.round(a * 255);
        if (a > 0) {
          out[di] = Math.round((front[si] * fa + back[si] * ba * (1 - fa)) / a);
          out[di + 1] = Math.round((front[si + 1] * fa + back[si + 1] * ba * (1 - fa)) / a);
          out[di + 2] = Math.round((front[si + 2] * fa + back[si + 2] * ba * (1 - fa)) / a);
        }
      }
    }
  }
  return out;
}

// @section write_manifests_if_needed | 按需生成基岩版资源包与行为包 manifest.json
function writeManifestsIfNeeded(realRoot, rpDir, bpDir, ns) {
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
      "utf8"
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
      "utf8"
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
  const reg = registry || createRegistry();

  fs.mkdirSync(outDir, { recursive: true });
  const realOutDir = fs.realpathSync(outDir);
  if (opts.allowedRoot !== undefined && opts.allowedRoot !== null) {
    const realAllowed = fs.existsSync(opts.allowedRoot)
      ? fs.realpathSync(opts.allowedRoot)
      : path.resolve(opts.allowedRoot);
    const rel = path.relative(realAllowed, realOutDir);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Resolved output directory "${realOutDir}" escapes allowedRoot "${realAllowed}"`);
    }
  }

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
  for (const d of dirs) ensureDir(realOutDir, d);

  // Shared GLSL header & fullscreen post quad vertex
  const commonHPath = path.join(rpDir, "shaders", "glsl", `${ns}_vfx_common.h`);
  const ppQuadPath = path.join(rpDir, "shaders", "glsl", `${ns}_pp_quad.vertex`);
  writeSafeFile(realOutDir, commonHPath, generateCommonHeader(ns), "utf8");
  writeSafeFile(realOutDir, ppQuadPath, generatePostQuadVertex(ns), "utf8");

  // Incremental material & sound definition files
  const entityMatPath = path.join(rpDir, "materials", "entity.material");
  const postMatPath = path.join(rpDir, "materials", "postprocess.material");
  const soundDefsPath = path.join(rpDir, "sounds", "sound_definitions.json");

  const entityMatJson = loadJsonIncremental(realOutDir, entityMatPath, { materials: { version: "1.0.0" } });
  if (!entityMatJson.materials || typeof entityMatJson.materials !== "object") entityMatJson.materials = { version: "1.0.0" };

  const postMatJson = loadJsonIncremental(realOutDir, postMatPath, { materials: { version: "1.0.0" } });
  if (!postMatJson.materials || typeof postMatJson.materials !== "object") postMatJson.materials = { version: "1.0.0" };

  const soundDefsJson = loadJsonIncremental(realOutDir, soundDefsPath, { format_version: "1.14.0", sound_definitions: {} });
  if (!soundDefsJson.sound_definitions || typeof soundDefsJson.sound_definitions !== "object") soundDefsJson.sound_definitions = {};

  const usedSlugs = new Set();
  const effects = [];
  const pyEntries = [];

  for (let idx = 0; idx < fileObjs.length; idx++) {
    const fileObj = fileObjs[idx];
    const baseSlug = sanitizeId(fileObj.id || fileObj.name || `effect_${idx + 1}`, `effect_${idx + 1}`);
    let slug = baseSlug;
    let dup = 2;
    while (usedSlugs.has(slug)) {
      slug = `${baseSlug}_${dup++}`;
    }
    usedSlugs.add(slug);

    const clipReg = buildClipRegistry(reg, fileObj.customPalettes);
    const clipProj = compileClipForAudioAndRelief(fileObj, clipReg);
    const renderRes = clipProj.layers.length ? renderClip(clipProj, clipReg) : null;
    const scene = compileMc3dScene(fileObj, clipReg, renderRes);

    const primaryLayer = scene.layers[0];
    const primaryShaderKind = primaryLayer?.mcShader?.shaderKind || "mc_energy_mesh";
    const isDualInk = primaryShaderKind === "mc_ink_gold";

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

    // 1. Bedrock parametric curved 3D voxel-volume poly_mesh .geo.json
    const geoPath = path.join(rpDir, "models", "entity", `${ns}_${slug}.geo.json`);
    const geoJson = buildBedrockPolyMeshGeo(geometryId, scene.boundsBlocks);
    writeSafeFile(realOutDir, geoPath, JSON.stringify(geoJson, null, 2), "utf8");

    // 2. Seamless 3-channel noise PNG (A=255, slot 1) + 2D Curl Flowmap PNG (A=255, slot 2) + Crisp pixel-art flipbook strip PNG (slot 0)
    const noisePath = path.join(rpDir, "textures", ns, `${slug}_noise.png`);
    const noiseSeed = (primaryLayer?.seed || 1337) + idx * 31;
    const noiseRgba = bakeSeamlessNoiseRgba(256, noiseSeed);
    writeSafeFile(realOutDir, noisePath, encodePngRgba(256, 256, noiseRgba));

    const flowPath = path.join(rpDir, "textures", ns, `${slug}_flow.png`);
    const flowRgba = bakeSeamlessCurlFlowmapRgba(256, noiseSeed + 77);
    writeSafeFile(realOutDir, flowPath, encodePngRgba(256, 256, flowRgba));

    const framesPath = path.join(rpDir, "textures", ns, `${slug}_frames.png`);
    if (renderRes?.frames?.length) {
      const strip = stitchFramesHorizontal(renderRes.frames, renderRes.width, renderRes.height);
      writeSafeFile(realOutDir, framesPath, encodePngRgba(renderRes.width * renderRes.frames.length, renderRes.height, strip));
    } else {
      writeSafeFile(realOutDir, framesPath, encodePngRgba(256, 256, noiseRgba));
    }
    const entityFramesRel = `textures/${ns}/${slug}_frames`;
    const entityNoiseRel = `textures/${ns}/${slug}_noise`;
    const entityFlowRel = `textures/${ns}/${slug}_flow`;

    // 3. GLSL Shaders (entity vertex/fragment + 5 post-process fragment passes)
    const vertPath = path.join(rpDir, "shaders", "glsl", `${ns}_${slug}.vertex`);
    const fragPath = path.join(rpDir, "shaders", "glsl", `${ns}_${slug}.fragment`);
    writeSafeFile(realOutDir, vertPath, generateEntityVertex(ns, slug, scene), "utf8");
    writeSafeFile(realOutDir, fragPath, generateEntityFragment(ns, slug, scene), "utf8");

    const ppShaders = generatePostProcessShaders(ns, slug, scene);
    const ppMainPath = path.join(rpDir, "shaders", "glsl", `${ns}_${slug}_pp_main.fragment`);
    const ppExtractPath = path.join(rpDir, "shaders", "glsl", `${ns}_${slug}_pp_extract.fragment`);
    const ppBlurHPath = path.join(rpDir, "shaders", "glsl", `${ns}_${slug}_pp_blur_h.fragment`);
    const ppBlurVPath = path.join(rpDir, "shaders", "glsl", `${ns}_${slug}_pp_blur_v.fragment`);
    const ppComposePath = path.join(rpDir, "shaders", "glsl", `${ns}_${slug}_pp_compose.fragment`);
    writeSafeFile(realOutDir, ppMainPath, ppShaders.ppMain, "utf8");
    writeSafeFile(realOutDir, ppExtractPath, ppShaders.ppExtract, "utf8");
    writeSafeFile(realOutDir, ppBlurHPath, ppShaders.ppBlurH, "utf8");
    writeSafeFile(realOutDir, ppBlurVPath, ppShaders.ppBlurV, "utf8");
    writeSafeFile(realOutDir, ppComposePath, ppShaders.ppCompose, "utf8");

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
      samplerStates: [
        { samplerIndex: 0, textureFilter: "Point", textureWrap: "Clamp" },
        { samplerIndex: 1, textureFilter: "Bilinear", textureWrap: "Repeat" },
        { samplerIndex: 2, textureFilter: "Bilinear", textureWrap: "Repeat" }
      ]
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
      samplerStates: [
        { samplerIndex: 0, textureFilter: "Point", textureWrap: "Clamp" },
        { samplerIndex: 1, textureFilter: "Bilinear", textureWrap: "Repeat" },
        { samplerIndex: 2, textureFilter: "Bilinear", textureWrap: "Repeat" }
      ]
    };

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

    // 6. Render controllers & client entity JSON (Dual-Pass: Body first, Additive Glow second)
    const rcObj = {
      format_version: "1.8.0",
      render_controllers: {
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
      }
    };
    const rcPath = path.join(rpDir, "render_controllers", `${ns}_${slug}.render_controllers.json`);
    writeSafeFile(realOutDir, rcPath, JSON.stringify(rcObj, null, 2), "utf8");

    const entityDesc = {
      identifier: entityId,
      materials: { body: bodyMatName, default: matName },
      textures: { default: entityFramesRel, noise: entityNoiseRel, flow: entityFlowRel },
      geometry: { default: geometryId },
      render_controllers: [rcBodyId, rcDefaultId]
    };
    const entityPath = path.join(rpDir, "entity", `${ns}_${slug}.entity.json`);
    writeSafeFile(
      realOutDir,
      entityPath,
      JSON.stringify({ format_version: "1.10.0", "minecraft:client_entity": { description: entityDesc } }, null, 2),
      "utf8"
    );

    // 7. DSP WAV audio + incremental sound_definitions.json
    const wavPath = path.join(rpDir, "sounds", ns, `${slug}.wav`);
    const audio = renderRes ? bakeClipAudio(renderRes, clipProj, clipReg) : { wetL: new Float32Array(4410), wetR: new Float32Array(4410) };
    writeSafeFile(realOutDir, wavPath, encodeWavPcm16(audio.wetL, audio.wetR));
    soundDefsJson.sound_definitions[soundName] = {
      category: "neutral",
      sounds: [{ name: `sounds/${ns}/${slug}`, volume: 1.0, pitch: 1.0 }]
    };

    const pf = scene.postfx || {};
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
      name: scene.name,
      entityId,
      geometryId,
      materialKey,
      bodyMaterialKey,
      isDualInk,
      shaderKind: primaryShaderKind,
      meshMode: primaryLayer?.meshMode || "ribbon3d",
      postName,
      postPassMaterials: passNames,
      hasPostFx,
      soundName,
      durationSec: scene.durationSec,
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
      durationSec: scene.durationSec,
      scaleBlocks: primaryLayer?.mcShader?.params?.scaleBlocks ?? 3.2,
      shaderModeId: SHADER_MODE_IDS[primaryShaderKind] ?? 0,
      meshModeId: MESH_MODE_IDS[primaryLayer?.meshMode || "ribbon3d"] ?? 0,
      glowWeight: primaryLayer?.mcShader?.params?.glowWeight ?? 0.85,
      elevation: primaryLayer?.mcShader?.params?.elevation ?? 1.0,
      peakTimes: scene.peakTimes || []
    });
  }

  // Write merged materials & sound definitions
  writeSafeFile(realOutDir, entityMatPath, JSON.stringify(entityMatJson, null, 2), "utf8");
  writeSafeFile(realOutDir, postMatPath, JSON.stringify(postMatJson, null, 2), "utf8");
  writeSafeFile(realOutDir, soundDefsPath, JSON.stringify(soundDefsJson, null, 2), "utf8");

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
    writeSafeFile(realOutDir, fp, content, "utf8");
    pyFiles.push(fp);
  }

  if (includeManifests) {
    writeManifestsIfNeeded(realOutDir, rpDir, bpDir, ns);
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
