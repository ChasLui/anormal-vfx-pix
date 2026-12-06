/**
 * Static, ES100 GLSL, Material State, Reference Closure, and Python 2.7 Validator
 * for exported NetEase Minecraft 3D VFX Resource + Behavior Packs.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const IDAT_TAG = 0x49444154;
const IEND_TAG = 0x49454e44;
const RE_PATH_SPLIT = /[\\/]+/;
const RE_BLOCK_COMMENT = /\/\*[\s\S]*?\*\//g;
const RE_LINE_COMMENT = /\/\/[^\n]*/g;
const RE_VER300 = /#if\s+__VERSION__\s*>=\s*300[\s\S]*?#else/g;
const RE_UINT = /\buint\b/;
const RE_TEXEL_FETCH = /\btexelFetch\b/;
const RE_VERTEX_ID = /\bgl_VertexID\b/;
const RE_TEXTURE_CALL = /\btexture\s*\(/;
const RE_SAFE_POW = /float\s+vfxSafePow\s*\([^)]*\)\s*\{[^}]*\}/g;
const RE_POW_CALL = /\bpow\s*\(/;
const RE_WORLDVIEW = /\bWORLDVIEW\b/;
const RE_PY_FSTRING = /(^|[^A-Za-z0-9_])f["']/;
const RE_PY_ASYNC = /\basync\s+def\b/;
const RE_PY_BARE_EXCEPT = /^\s*except\s*:/m;
const RE_PY_EXTRA_VEC4 = /SetParameter\s*\([^)]*["']EXTRA_VECTOR4["']/;

// @section has_unsafe_path_tokens | 检测路径中的空字节与父目录穿越片段
function hasUnsafePathTokens(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return true;
  if (rawPath.includes("\0")) return true;
  return rawPath.split(RE_PATH_SPLIT).includes("..");
}

// @section validate_export_path | 校验导出文件路径安全性与目录边界约束
function validateExportPath(filePath, baseRoot, realBaseRoot, label) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    return { ok: false, error: `Invalid or missing path (${label})` };
  }
  if (filePath.includes("\0")) {
    return { ok: false, error: `Null byte rejected in path (${label})` };
  }
  if (filePath.split(RE_PATH_SPLIT).includes("..")) {
    return { ok: false, error: `Path traversal segment '..' rejected (${label}): ${filePath}` };
  }
  const resolved = path.resolve(filePath);
  if (baseRoot) {
    const lexicalRel = path.relative(baseRoot, resolved);
    if (lexicalRel.startsWith("..") || path.isAbsolute(lexicalRel)) {
      return { ok: false, error: `Path escapes export root (${label}): ${filePath}` };
    }
  }
  let realPath;
  let stat;
  try {
    realPath = fs.realpathSync(resolved);
    stat = fs.statSync(realPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { ok: false, missing: true, resolved, error: `Missing ${label} file: ${filePath}` };
    }
    return { ok: false, error: `Unreadable ${label} file: ${err.message}` };
  }
  if (realBaseRoot) {
    const realRel = path.relative(realBaseRoot, realPath);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      return { ok: false, error: `Symlink escapes export root (${label}): ${filePath}` };
    }
  }
  if (!stat.isFile()) {
    return { ok: false, error: `Expected regular file (${label}): ${filePath}` };
  }
  return { ok: true, resolved: realPath };
}

// @section strip_comments_and_version300 | 剥离注释与 GLSL ES300 分支以校验 ES100 兼容
function stripCommentsAndVersion300(src) {
  // Remove // and /* */ comments and `#if __VERSION__ >= 300 ... #else` branches
  let s = src.replace(RE_BLOCK_COMMENT, "");
  s = s.replace(RE_LINE_COMMENT, "");
  s = s.replace(RE_VER300, "");
  return s;
}

// @section check_png_file_and_alpha | 校验导出 PNG 格式及无缝贴图全不透明 Alpha 约束
function checkPngFileAndAlpha(filePath, expectedOpaqueAlpha, baseRoot, realBaseRoot, label) {
  const pathCheck = validateExportPath(filePath, baseRoot, realBaseRoot, label);
  if (!pathCheck.ok) return [pathCheck.error];

  const issues = [];
  const buf = fs.readFileSync(pathCheck.resolved);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    return [`Invalid PNG signature: ${filePath}`];
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  if (width <= 0 || height <= 0 || bitDepth !== 8 || colorType !== 6) {
    return [`Unexpected PNG format (${width}x${height}, depth=${bitDepth}, colorType=${colorType}) in ${filePath}`];
  }

  // Collect IDAT chunks using integer tag comparison (zero string alloc)
  let firstIdat = null;
  let idats = null;
  let off = 8;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    if (off + 12 + len > buf.length) {
      return [`Corrupt PNG chunk length (${len}) in ${filePath}`];
    }
    const tag = buf.readUInt32BE(off + 4);
    if (tag === IDAT_TAG) {
      const slice = buf.subarray(off + 8, off + 8 + len);
      if (!firstIdat) firstIdat = slice;
      else if (!idats) idats = [firstIdat, slice];
      else idats.push(slice);
    }
    off += 12 + len;
    if (tag === IEND_TAG) break;
  }
  let raw;
  try {
    const payload = idats ? Buffer.concat(idats) : (firstIdat || Buffer.alloc(0));
    raw = zlib.inflateSync(payload);
  } catch (err) {
    return [`Corrupt PNG IDAT stream in ${filePath}: ${err.message}`];
  }
  const stride = width * 4;
  const rowBytes = stride + 1;
  if (raw.length !== rowBytes * height) {
    return [`Invalid PNG IDAT payload length (${raw.length} !== ${rowBytes * height}) in ${filePath}`];
  }

  if (!expectedOpaqueAlpha) {
    for (let y = 0; y < height; y++) {
      const filter = raw[y * rowBytes];
      if (filter > 4) {
        return [`Invalid PNG filter type (${filter}) at row ${y} in ${filePath}`];
      }
    }
    return issues;
  }

  let badAlpha = 0;
  const w4 = width & ~3;
  let reconA = null;
  let reconB = null;
  let prevWasFilter0 = false;
  let prevRowRawOff = 0;
  let prevReconBuf = null;

  for (let y = 0; y < height; y++) {
    const base = y * rowBytes;
    const filter = raw[base];
    if (filter === 0) {
      let p = base + 4; // first pixel's alpha byte
      let x = 0;
      for (; x < w4; x += 4, p += 16) {
        if ((raw[p] & raw[p + 4] & raw[p + 8] & raw[p + 12]) !== 255) {
          badAlpha++;
          break;
        }
      }
      if (!badAlpha) {
        for (; x < width; x++, p += 4) {
          if (raw[p] !== 255) {
            badAlpha++;
            break;
          }
        }
      }
      if (badAlpha) break;
      prevWasFilter0 = true;
      prevRowRawOff = base + 1;
      continue;
    }
    if (filter > 4) {
      return [`Invalid PNG filter type (${filter}) at row ${y} in ${filePath}`];
    }

    if (!reconA) {
      reconA = new Uint8Array(stride);
      reconB = new Uint8Array(stride);
    }
    const prev = y === 0
      ? null
      : (prevWasFilter0 ? raw.subarray(prevRowRawOff, prevRowRawOff + stride) : prevReconBuf);
    const curr = (!prevWasFilter0 && prevReconBuf === reconA) ? reconB : reconA;
    const srcOff = base + 1;

    if (filter === 1) {
      // Sub (bpp = 4)
      for (let i = 0; i < 4 && i < stride; i++) curr[i] = raw[srcOff + i];
      for (let i = 4; i < stride; i++) curr[i] = (raw[srcOff + i] + curr[i - 4]) & 0xff;
    } else if (filter === 2) {
      // Up
      if (prev) {
        for (let i = 0; i < stride; i++) curr[i] = (raw[srcOff + i] + prev[i]) & 0xff;
      } else {
        for (let i = 0; i < stride; i++) curr[i] = raw[srcOff + i];
      }
    } else if (filter === 3) {
      // Average (bpp = 4)
      for (let i = 0; i < stride; i++) {
        const left = i >= 4 ? curr[i - 4] : 0;
        const up = prev ? prev[i] : 0;
        curr[i] = (raw[srcOff + i] + ((left + up) >>> 1)) & 0xff;
      }
    } else {
      // Paeth (filter === 4, bpp = 4)
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? curr[i - 4] : 0;
        const b = prev ? prev[i] : 0;
        const c = (i >= 4 && prev) ? prev[i - 4] : 0;
        const p = a + b - c;
        const pa = p >= a ? p - a : a - p;
        const pb = p >= b ? p - b : b - p;
        const pc = p >= c ? p - c : c - p;
        const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
        curr[i] = (raw[srcOff + i] + pr) & 0xff;
      }
    }

    for (let i = 3; i < stride; i += 4) {
      if (curr[i] !== 255) {
        badAlpha++;
        break;
      }
    }
    if (badAlpha) break;
    prevWasFilter0 = false;
    prevReconBuf = curr;
  }
  if (badAlpha > 0) {
    issues.push(`Seamless noise PNG must have constant A=255 everywhere: ${filePath}`);
  }
  return issues;
}

// @section check_glsl_file | 静态校验导出 GLSL 着色器的 ES100 兼容与协议约束
function checkGlslFile(filePath, role, baseRoot, realBaseRoot) {
  const pathCheck = validateExportPath(filePath, baseRoot, realBaseRoot, `GLSL (${role})`);
  if (!pathCheck.ok) return [pathCheck.error];

  const errs = [];
  const src = fs.readFileSync(pathCheck.resolved, "utf8");
  const nl = src.indexOf("\n");
  const firstLine = nl >= 0 ? src.slice(0, nl) : src;
  if (!firstLine.includes("// __multiversion__")) {
    errs.push(`GLSL (${role}) missing '// __multiversion__' header: ${filePath}`);
  }
  if (role === "common_h" && !src.includes("GL_FRAGMENT_PRECISION_HIGH")) {
    errs.push(`GLSL common header missing GL_FRAGMENT_PRECISION_HIGH precision guard: ${filePath}`);
  }
  if (role === "common_h" && !src.includes("vfxSafeNorm3")) {
    errs.push(`GLSL common header missing NaN-safe vfxSafeNorm3 guard: ${filePath}`);
  }

  const es100Body = stripCommentsAndVersion300(src);
  if (RE_UINT.test(es100Body)) errs.push(`ES100 forbidden token 'uint' in ${filePath}`);
  if (RE_TEXEL_FETCH.test(es100Body)) errs.push(`ES100 forbidden token 'texelFetch' in ${filePath}`);
  if (RE_VERTEX_ID.test(es100Body)) errs.push(`ES100 forbidden token 'gl_VertexID' in ${filePath}`);
  if (RE_TEXTURE_CALL.test(es100Body)) errs.push(`ES100 forbidden bare 'texture(' in ${filePath}`);

  // Forbid raw pow( outside vfxSafePow definition
  const withoutSafePow = es100Body.replace(RE_SAFE_POW, "");
  if (RE_POW_CALL.test(withoutSafePow)) {
    errs.push(`Unguarded pow() found outside vfxSafePow in ${filePath} (K-17)`);
  }

  if (role === "entity_vertex") {
    if (!src.includes("EXTRA_ACTOR_UNIFORM4.z") || !src.includes("VFX_TAG")) {
      errs.push(`Entity vertex shader missing VFX_TAG / EXTRA_ACTOR_UNIFORM4.z visibility gate (R16): ${filePath}`);
    }
    if (!src.includes("WORLDVIEWPROJ")) {
      errs.push(`Entity vertex shader missing WORLDVIEWPROJ projection (K-12): ${filePath}`);
    }
    if (RE_WORLDVIEW.test(es100Body)) {
      errs.push(`Entity vertex shader must not use unavailable WORLDVIEW matrix (K-12): ${filePath}`);
    }
  }

  if (role === "pp_main") {
    if (!src.includes("0.22")) {
      errs.push(`Post-process Pass 0 missing first-person exemption (viewZ < 0.22, K-99): ${filePath}`);
    }
    if (!src.includes("TEXTURE_2")) {
      errs.push(`Post-process Pass 0 missing TEXTURE_2 depth sampler: ${filePath}`);
    }
  }

  if (role === "pp_compose") {
    if (!src.includes("TEXTURE_3") || !src.includes("TEXTURE_0")) {
      errs.push(`Post-process Pass 4 must sample both TEXTURE_3 (Pass 0) and TEXTURE_0 (Pass 3): ${filePath}`);
    }
  }

  return errs;
}

// @section check_python_files | 校验 Python 2.7 运行时语法与 ModSDK 契约
function checkPythonFiles(pyFiles, baseRoot, realBaseRoot) {
  const errs = [];
  if (!Array.isArray(pyFiles) || pyFiles.length === 0) {
    return ["Missing exported Python runtime scripts"];
  }
  let combined = "";
  for (const fp of pyFiles) {
    const pathCheck = validateExportPath(fp, baseRoot, realBaseRoot, "Python script");
    if (!pathCheck.ok) {
      errs.push(pathCheck.error);
      continue;
    }
    const src = fs.readFileSync(pathCheck.resolved, "utf8");
    combined += "\n" + src;
    // Reject Python 3 f-strings, async def, bare except:
    if (RE_PY_FSTRING.test(src)) {
      errs.push(`Python 3 f-string detected in ${fp}`);
    }
    if (RE_PY_ASYNC.test(src)) {
      errs.push(`Python 3 async def detected in ${fp}`);
    }
    if (RE_PY_BARE_EXCEPT.test(src)) {
      errs.push(`Bare 'except:' detected in ${fp}`);
    }
    if (RE_PY_EXTRA_VEC4.test(src)) {
      errs.push(`Python must NEVER write engine-owned EXTRA_VECTOR4 in ${fp}`);
    }
  }
  const requiredTokens = [
    "SetEntityExtraUniforms(1",
    "SetEntityExtraUniforms(2",
    "SetEntityExtraUniforms(3",
    "SetEntityExtraUniforms(4",
    "VFX_TAG = 7.0",
    "PostPassResultToOtherPass",
    "DimensionChangeFinishClientEvent",
    "UnLoadClientAddonScriptsBefore",
    "def Destroy("
  ];
  for (const tok of requiredTokens) {
    if (!combined.includes(tok)) {
      errs.push(`Python runtime missing required lifecycle/uniform contract token: ${tok}`);
    }
  }
  return errs;
}

// @section validate_mc3d_export | 全面校验导出的 MC 3D 资源包与行为包完整性
export function validateMc3dExport(exportResult) {
  const errors = [];
  const warnings = [];
  const checks = {
    effectsChecked: 0,
    glslFilesChecked: 0,
    pyFilesChecked: 0,
    noisePngsChecked: 0
  };

  if (!exportResult || typeof exportResult !== "object" || Array.isArray(exportResult)) {
    return { ok: false, errors: ["Invalid exportResult: expected object"], warnings, checks };
  }
  if (!Array.isArray(exportResult.effects) || exportResult.effects.length === 0) {
    return { ok: false, errors: ["No exported effects to validate"], warnings, checks };
  }

  let baseRoot = null;
  let realBaseRoot = null;
  if (exportResult.outDir !== undefined) {
    if (hasUnsafePathTokens(exportResult.outDir)) {
      return { ok: false, errors: [`Unsafe outDir rejected: ${String(exportResult.outDir)}`], warnings, checks };
    }
    baseRoot = path.resolve(exportResult.outDir);
    if (fs.existsSync(baseRoot)) {
      try {
        realBaseRoot = fs.realpathSync(baseRoot);
      } catch (err) {
        return { ok: false, errors: [`Unable to resolve outDir: ${err.message}`], warnings, checks };
      }
    } else {
      realBaseRoot = baseRoot;
    }
  }

  const shared = (exportResult.sharedFiles && typeof exportResult.sharedFiles === "object") ? exportResult.sharedFiles : {};

  // Check shared GLSL files
  errors.push(...checkGlslFile(shared.commonH, "common_h", baseRoot, realBaseRoot));
  errors.push(...checkGlslFile(shared.ppQuadVertex, "pp_quad_vertex", baseRoot, realBaseRoot));
  checks.glslFilesChecked += 2;

  // Load material and sound definition JSONs
  let entityMat = null;
  let postMat = null;
  let soundDefs = null;

  const entMatCheck = validateExportPath(shared.entityMaterial, baseRoot, realBaseRoot, "entity.material");
  if (!entMatCheck.ok) {
    errors.push(entMatCheck.error);
  } else {
    try {
      entityMat = JSON.parse(fs.readFileSync(entMatCheck.resolved, "utf8"));
    } catch (e) {
      errors.push(`Invalid JSON in entity.material: ${e.message}`);
    }
  }

  const postMatCheck = validateExportPath(shared.postMaterial, baseRoot, realBaseRoot, "postprocess.material");
  if (!postMatCheck.ok) {
    errors.push(postMatCheck.error);
  } else {
    try {
      postMat = JSON.parse(fs.readFileSync(postMatCheck.resolved, "utf8"));
    } catch (e) {
      errors.push(`Invalid JSON in postprocess.material: ${e.message}`);
    }
  }

  const soundDefsCheck = validateExportPath(shared.soundDefs, baseRoot, realBaseRoot, "sound_definitions.json");
  if (!soundDefsCheck.ok) {
    errors.push(soundDefsCheck.error);
  } else {
    try {
      soundDefs = JSON.parse(fs.readFileSync(soundDefsCheck.resolved, "utf8"));
    } catch (e) {
      errors.push(`Invalid JSON in sound_definitions.json: ${e.message}`);
    }
  }

  const entMatsObj = entityMat?.materials || {};
  const postMatsObj = postMat?.materials || {};
  const soundsObj = soundDefs?.sound_definitions || {};

  for (const eff of exportResult.effects) {
    if (!eff || typeof eff !== "object") {
      errors.push("Invalid effect entry in exportResult.effects");
      continue;
    }
    checks.effectsChecked++;
    const slug = typeof eff.slug === "string" && eff.slug ? eff.slug : "unknown";
    const f = (eff.files && typeof eff.files === "object") ? eff.files : {};

    // Check JSON files exist and parse cleanly
    for (const key of ["geo", "entity", "renderController"]) {
      const check = validateExportPath(f[key], baseRoot, realBaseRoot, `[${slug}] ${key}`);
      if (!check.ok) {
        errors.push(check.error);
      } else {
        try {
          const parsed = JSON.parse(fs.readFileSync(check.resolved, "utf8"));
          if (key === "geo") {
            const gId = parsed?.["minecraft:geometry"]?.[0]?.description?.identifier;
            if (gId !== eff.geometryId) {
              errors.push(`[${slug}] Geometry identifier mismatch: expected ${eff.geometryId}, got ${gId}`);
            }
          } else if (key === "entity") {
            const eId = parsed?.["minecraft:client_entity"]?.description?.identifier;
            if (eId !== eff.entityId) {
              errors.push(`[${slug}] Entity identifier mismatch: expected ${eff.entityId}, got ${eId}`);
            }
          }
        } catch (err) {
          errors.push(`[${slug}] Invalid JSON in ${key}: ${err.message}`);
        }
      }
    }

    // Check noise PNG & curl flowmap PNG (both must have constant A === 255) + pixel flipbook PNG
    errors.push(...checkPngFileAndAlpha(f.noisePng, true, baseRoot, realBaseRoot, `[${slug}] noisePng`));
    checks.noisePngsChecked++;
    errors.push(...checkPngFileAndAlpha(f.flowPng, true, baseRoot, realBaseRoot, `[${slug}] flowPng`));
    checks.noisePngsChecked++;

    if (f.framesPng) {
      errors.push(...checkPngFileAndAlpha(f.framesPng, false, baseRoot, realBaseRoot, `[${slug}] framesPng`));
    } else {
      errors.push(`[${slug}] Missing pixel-art flipbook frames PNG`);
    }

    // Check WAV audio
    const wavCheck = validateExportPath(f.wav, baseRoot, realBaseRoot, `[${slug}] wav`);
    if (!wavCheck.ok) {
      errors.push(wavCheck.error);
    } else if (!soundsObj[eff.soundName]) {
      errors.push(`[${slug}] sound_definitions.json missing key: ${eff.soundName}`);
    }

    // Check GLSL files
    errors.push(...checkGlslFile(f.vertex, "entity_vertex", baseRoot, realBaseRoot));
    errors.push(...checkGlslFile(f.fragment, "entity_fragment", baseRoot, realBaseRoot));
    errors.push(...checkGlslFile(f.ppMain, "pp_main", baseRoot, realBaseRoot));
    errors.push(...checkGlslFile(f.ppExtract, "pp_extract", baseRoot, realBaseRoot));
    errors.push(...checkGlslFile(f.ppBlurH, "pp_blur_h", baseRoot, realBaseRoot));
    errors.push(...checkGlslFile(f.ppBlurV, "pp_blur_v", baseRoot, realBaseRoot));
    errors.push(...checkGlslFile(f.ppCompose, "pp_compose", baseRoot, realBaseRoot));
    checks.glslFilesChecked += 7;

    // Check entity.material contract
    const matDef = entMatsObj[eff.materialKey];
    if (!matDef) {
      errors.push(`[${slug}] entity.material missing key: ${eff.materialKey}`);
    } else {
      if (matDef.alphaSrc !== "One" || matDef.alphaDst !== "Zero") {
        errors.push(`[${slug}] Additive entity material must set alphaSrc=One, alphaDst=Zero (K-85)`);
      }
      if (!Array.isArray(matDef.states) || !matDef.states.includes("DisableDepthWrite")) {
        errors.push(`[${slug}] Additive entity material must include DisableDepthWrite`);
      }
    }

    const bodyDef = entMatsObj[eff.bodyMaterialKey];
    if (!bodyDef) {
      errors.push(`[${slug}] entity.material missing dual-pass body key: ${eff.bodyMaterialKey}`);
    } else {
      if (!Array.isArray(bodyDef.defines) || !bodyDef.defines.includes("VFX_PASS_BODY")) {
        errors.push(`[${slug}] Body material must define VFX_PASS_BODY`);
      }
      if (bodyDef.alphaSrc !== "Zero" || bodyDef.alphaDst !== "One") {
        errors.push(`[${slug}] Body material must preserve framebuffer alpha (alphaSrc=Zero, alphaDst=One)`);
      }
      if (eff.isDualInk && !bodyDef.defines.includes("VFX_PASS_INK")) {
        errors.push(`[${slug}] Ink-gold body material must also define VFX_PASS_INK`);
      }
    }

    // Check 5-pass postprocess.material contract
    const passes = eff.postPassMaterials || [];
    if (passes.length !== 5) {
      errors.push(`[${slug}] Expected 5 post-process passes, got ${passes.length}`);
    } else {
      passes.forEach((pName, idx) => {
        const key = `${pName}:pass_common`;
        const pDef = postMatsObj[key] || postMatsObj[pName];
        if (!pDef) {
          errors.push(`[${slug}] postprocess.material missing pass: ${pName}`);
          return;
        }
        if (idx === 0 && pDef.depth_enable !== true) {
          errors.push(`[${slug}] Post-process Pass 0 (${pName}) must set depth_enable: true`);
        }
        if (idx > 0 && pDef.depth_enable === true) {
          errors.push(`[${slug}] Post-process Pass ${idx} (${pName}) must NOT enable depth_enable`);
        }
        if (idx >= 1 && idx <= 3 && pDef.scale !== 0.25) {
          errors.push(`[${slug}] Post-process Pass ${idx} (${pName}) must set scale: 0.25`);
        }
      });
    }
  }

  // Check Python 2.7 scripts
  const pyFiles = Array.isArray(shared.pyFiles) ? shared.pyFiles : [];
  checks.pyFilesChecked = pyFiles.length;
  errors.push(...checkPythonFiles(pyFiles, baseRoot, realBaseRoot));

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    checks
  };
}
